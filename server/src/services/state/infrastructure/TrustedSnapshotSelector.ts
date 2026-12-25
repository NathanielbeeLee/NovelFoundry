import type { Prisma } from "@prisma/client";
import { artifactPrisma as prisma, buildContentHash, currentChapterSource } from "../../novel/artifacts/persistence";
import {
  isOrderBlockedByAnyHistoryBoundary,
  listActiveHistoryBoundaries,
} from "../history";

const DEFAULT_SNAPSHOT_PAGE_SIZE = 50;
const MAX_SNAPSHOT_SCAN_PAGES = 200;

export type TrustedSnapshotIncludeMode = "full" | "foreshadow_only";

const FULL_SNAPSHOT_INCLUDE = {
  sourceChapter: {
    select: {
      id: true,
      order: true,
      title: true,
      content: true,
    },
  },
  characterStates: true,
  relationStates: true,
  informationStates: true,
  foreshadowStates: true,
} as const;

const FORESHADOW_SNAPSHOT_INCLUDE = {
  sourceChapter: {
    select: {
      id: true,
      order: true,
      title: true,
      content: true,
    },
  },
  foreshadowStates: true,
} as const;

export type FullTrustedStoryStateSnapshot = Prisma.StoryStateSnapshotGetPayload<{
  include: typeof FULL_SNAPSHOT_INCLUDE;
}>;

export type ForeshadowTrustedStoryStateSnapshot = Prisma.StoryStateSnapshotGetPayload<{
  include: typeof FORESHADOW_SNAPSHOT_INCLUDE;
}>;

type SnapshotCandidateRow = {
  id: string;
  novelId: string;
  sourceChapterId: string | null;
  sourceContentHash: string | null;
  createdAt: Date;
  updatedAt?: Date;
  sourceChapter: {
    id?: string;
    order: number;
    content: string | null;
  } | null;
};

type SnapshotDbLike = {
  $transaction?: (callback: (tx: any) => Promise<any>, options?: any) => Promise<any>;
  storyStateSnapshot: {
    findMany: (args: any) => Promise<any[]>;
    findUnique?: (args: any) => Promise<any>;
  };
};

type ChapterDbLike = {
  chapter: {
    findMany: (args: any) => Promise<Array<{ id?: string; order?: number; content: string | null }>>;
  };
};

export interface FindTrustedSnapshotBaseInput {
  novelId: string;
  beforeChapterOrder?: number;
  includeCurrentChapter?: boolean;
  pageSize?: number;
  db?: SnapshotDbLike;
}

export type FindTrustedSnapshotInput =
  | (FindTrustedSnapshotBaseInput & { includeMode?: "full" })
  | (FindTrustedSnapshotBaseInput & { includeMode: "foreshadow_only" });

function isOrderEligible(
  order: number | null | undefined,
  beforeChapterOrder: number | undefined,
  includeCurrentChapter: boolean,
): boolean {
  if (typeof order !== "number" || !Number.isFinite(order)) {
    return false;
  }
  if (typeof beforeChapterOrder !== "number") {
    return true;
  }
  return includeCurrentChapter ? order <= beforeChapterOrder : order < beforeChapterOrder;
}

function isSnapshotSourceTrusted(
  row: {
    sourceContentHash: string | null;
    sourceChapter: { order: number; content: string | null } | null;
  } | null | undefined,
  beforeChapterOrder: number | undefined,
  includeCurrentChapter: boolean,
): boolean {
  if (!row?.sourceChapter || !row.sourceContentHash) {
    return false;
  }
  if (!isOrderEligible(row.sourceChapter.order, beforeChapterOrder, includeCurrentChapter)) {
    return false;
  }
  const content = row.sourceChapter.content ?? "";
  if (!content.trim()) {
    return false;
  }
  return row.sourceContentHash === buildContentHash(content);
}

function buildCursorWhere(cursor: { order: number; createdAt: Date; id: string }): Prisma.StoryStateSnapshotWhereInput {
  return {
    OR: [
      { sourceChapter: { is: { order: { lt: cursor.order } } } },
      {
        AND: [
          { sourceChapter: { is: { order: cursor.order } } },
          { createdAt: { lt: cursor.createdAt } },
        ],
      },
      {
        AND: [
          { sourceChapter: { is: { order: cursor.order } } },
          { createdAt: cursor.createdAt },
          { id: { lt: cursor.id } },
        ],
      },
    ],
  };
}

/**
 * Checks whether any chapter strictly after `chapterOrder` contains non-whitespace prose,
 * paginating by chapter order so arbitrary runs of whitespace-only chapters cannot fool the check.
 */
export async function hasNonBlankChapterAfter(
  db: ChapterDbLike,
  novelId: string,
  chapterOrder: number,
  pageSize = 50,
): Promise<boolean> {
  let cursor: { order: number; id: string } | null = null;
  for (let page = 0; page < MAX_SNAPSHOT_SCAN_PAGES; page += 1) {
    const rows = await db.chapter.findMany({
      where: {
        novelId,
        order: { gt: chapterOrder },
        NOT: [{ content: null }, { content: "" }],
        ...(cursor
          ? {
              OR: [
                { order: { gt: cursor.order } },
                { AND: [{ order: cursor.order }, { id: { gt: cursor.id } }] },
              ],
            }
          : {}),
      },
      orderBy: [{ order: "asc" }, { id: "asc" }],
      select: { id: true, order: true, content: true },
      take: pageSize,
    });
    if (rows.some((row) => Boolean(row.content?.trim()))) {
      return true;
    }
    if (rows.length < pageSize) {
      return false;
    }
    const last = rows[rows.length - 1];
    if (typeof last?.order !== "number" || typeof last?.id !== "string") {
      return false;
    }
    if (cursor && last.order === cursor.order && last.id === cursor.id) {
      return false;
    }
    cursor = { order: last.order, id: last.id };
  }
  return false;
}

async function scanAndHydrateTrustedSnapshot(
  db: SnapshotDbLike,
  input: FindTrustedSnapshotInput,
): Promise<FullTrustedStoryStateSnapshot | ForeshadowTrustedStoryStateSnapshot | null> {
  const includeCurrentChapter = input.includeCurrentChapter === true;
  const includeMode = input.includeMode ?? "full";
  const hydrationInclude = includeMode === "foreshadow_only"
    ? FORESHADOW_SNAPSHOT_INCLUDE
    : FULL_SNAPSHOT_INCLUDE;
  const pageSize = Math.max(1, Math.min(200, input.pageSize ?? DEFAULT_SNAPSHOT_PAGE_SIZE));
  const canTwoPhaseHydrate = typeof db.storyStateSnapshot.findUnique === "function";

  const baseChapterWhere: Prisma.ChapterWhereInput = typeof input.beforeChapterOrder === "number"
    ? { order: includeCurrentChapter ? { lte: input.beforeChapterOrder } : { lt: input.beforeChapterOrder } }
    : {};
  const activeBoundaries = await listActiveHistoryBoundaries(input.novelId, db);

  let cursor: { order: number; createdAt: Date; id: string } | null = null;

  for (let page = 0; page < MAX_SNAPSHOT_SCAN_PAGES; page += 1) {
    const where: Prisma.StoryStateSnapshotWhereInput = {
      novelId: input.novelId,
      sourceChapter: { is: baseChapterWhere },
      ...(cursor ? buildCursorWhere(cursor) : {}),
    };

    const candidates = (await db.storyStateSnapshot.findMany({
      where,
      ...(canTwoPhaseHydrate
        ? {
            select: {
              id: true,
              novelId: true,
              sourceChapterId: true,
              sourceContentHash: true,
              createdAt: true,
              updatedAt: true,
              sourceChapter: {
                select: {
                  id: true,
                  order: true,
                  content: true,
                },
              },
            },
          }
        : {
            include: hydrationInclude,
          }),
      orderBy: [
        { sourceChapter: { order: "desc" } },
        { createdAt: "desc" },
        { id: "desc" },
      ],
      take: pageSize,
    })) as SnapshotCandidateRow[];

    if (candidates.length === 0) {
      return null;
    }

    for (const candidate of candidates) {
      if (!isSnapshotSourceTrusted(candidate, input.beforeChapterOrder, includeCurrentChapter)) {
        continue;
      }
      if (
        candidate.sourceChapter
        && isOrderBlockedByAnyHistoryBoundary(candidate.sourceChapter.order, activeBoundaries)
      ) {
        continue;
      }
      if (!canTwoPhaseHydrate) {
        return candidate as unknown as FullTrustedStoryStateSnapshot | ForeshadowTrustedStoryStateSnapshot;
      }
      // Re-verify prose hash, snapshot updatedAt version, chapter boundary, and history boundaries.
      const hydrated = await db.storyStateSnapshot.findUnique!({
        where: { id: candidate.id },
        include: hydrationInclude,
      });
      const versionUnchanged = !candidate.updatedAt || !hydrated?.updatedAt
        || new Date(hydrated.updatedAt).getTime() === new Date(candidate.updatedAt).getTime();
      if (
        hydrated
        && hydrated.novelId === input.novelId
        && versionUnchanged
        && isSnapshotSourceTrusted(hydrated, input.beforeChapterOrder, includeCurrentChapter)
        && !(hydrated.sourceChapter && isOrderBlockedByAnyHistoryBoundary(hydrated.sourceChapter.order, activeBoundaries))
      ) {
        return hydrated as FullTrustedStoryStateSnapshot | ForeshadowTrustedStoryStateSnapshot;
      }
    }

    if (candidates.length < pageSize) {
      return null;
    }

    const last = candidates[candidates.length - 1];
    if (!last?.sourceChapter || typeof last.sourceChapter.order !== "number") {
      return null;
    }
    const nextCursor = {
      order: last.sourceChapter.order,
      createdAt: last.createdAt instanceof Date ? last.createdAt : new Date(last.createdAt),
      id: last.id,
    };
    if (
      cursor
      && cursor.order === nextCursor.order
      && cursor.createdAt.getTime() === nextCursor.createdAt.getTime()
      && cursor.id === nextCursor.id
    ) {
      return null;
    }
    cursor = nextCursor;
  }

  return null;
}

/**
 * Selects the nearest trusted StoryStateSnapshot by narrative chapter order
 * (`sourceChapter.order DESC, createdAt DESC, id DESC`), paginating lightweight
 * metadata first inside a consistent read transaction so concurrent edits,
 * child-table replacements, or chapter reorders cannot produce mixed or skipped state.
 */
export async function findLatestTrustedSnapshot(
  input: FindTrustedSnapshotBaseInput & { includeMode: "foreshadow_only" },
): Promise<ForeshadowTrustedStoryStateSnapshot | null>;
export async function findLatestTrustedSnapshot(
  input: FindTrustedSnapshotBaseInput & { includeMode?: "full" },
): Promise<FullTrustedStoryStateSnapshot | null>;
export async function findLatestTrustedSnapshot(
  input: FindTrustedSnapshotInput,
): Promise<FullTrustedStoryStateSnapshot | ForeshadowTrustedStoryStateSnapshot | null> {
  const db = input.db ?? prisma;
  if (typeof db.$transaction === "function") {
    const txOptions = currentChapterSource() ? undefined : { isolationLevel: "Serializable" as const };
    return db.$transaction((tx) => scanAndHydrateTrustedSnapshot(tx, input), txOptions);
  }
  return scanAndHydrateTrustedSnapshot(db, input);
}
