import type { Prisma } from "@prisma/client";
import { artifactPrisma as prisma, buildContentHash, currentChapterSource } from "../../../novel/artifacts/persistence";
import {
  isOrderBlockedByAnyHistoryBoundary,
  listActiveHistoryBoundaries,
} from "../../history";
import type { FullTrustedStoryStateSnapshot } from "../../infrastructure/TrustedSnapshotSelector";
import {
  foldHistoricalSnapshots,
  type FoldedHistoricalStoryState,
} from "../domain/HistoricalStateFoldPolicy";

const DEFAULT_FOLD_PAGE_SIZE = 50;
const MAX_FOLD_SCAN_PAGES = 200;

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

type FoldDbLike = {
  $transaction?: (callback: (tx: any) => Promise<any>, options?: any) => Promise<any>;
  storyStateSnapshot: {
    findMany: (args: any) => Promise<any[]>;
  };
};

export interface LoadFoldedHistoricalStateInput {
  novelId: string;
  beforeChapterOrder?: number;
  includeCurrentChapter?: boolean;
  pageSize?: number;
  db?: FoldDbLike;
}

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

function buildAscendingCursorWhere(cursor: {
  order: number;
  createdAt: Date;
  id: string;
}): Prisma.StoryStateSnapshotWhereInput {
  return {
    OR: [
      { sourceChapter: { is: { order: { gt: cursor.order } } } },
      {
        AND: [
          { sourceChapter: { is: { order: cursor.order } } },
          { createdAt: { gt: cursor.createdAt } },
        ],
      },
      {
        AND: [
          { sourceChapter: { is: { order: cursor.order } } },
          { createdAt: cursor.createdAt },
          { id: { gt: cursor.id } },
        ],
      },
    ],
  };
}

async function scanAndFoldTrustedSnapshots(
  db: FoldDbLike,
  input: LoadFoldedHistoricalStateInput,
): Promise<FoldedHistoricalStoryState | null> {
  const includeCurrentChapter = input.includeCurrentChapter === true;
  const pageSize = Math.max(1, Math.min(200, input.pageSize ?? DEFAULT_FOLD_PAGE_SIZE));
  const baseChapterWhere: Prisma.ChapterWhereInput = typeof input.beforeChapterOrder === "number"
    ? { order: includeCurrentChapter ? { lte: input.beforeChapterOrder } : { lt: input.beforeChapterOrder } }
    : {};
  const activeBoundaries = await listActiveHistoryBoundaries(input.novelId, db);

  const trustedSnapshots: FullTrustedStoryStateSnapshot[] = [];
  let cursor: { order: number; createdAt: Date; id: string } | null = null;

  for (let page = 0; page < MAX_FOLD_SCAN_PAGES; page += 1) {
    const where: Prisma.StoryStateSnapshotWhereInput = {
      novelId: input.novelId,
      sourceChapter: { is: baseChapterWhere },
      ...(cursor ? buildAscendingCursorWhere(cursor) : {}),
    };

    const candidates = (await db.storyStateSnapshot.findMany({
      where,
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
      orderBy: [
        { sourceChapter: { order: "asc" } },
        { createdAt: "asc" },
        { id: "asc" },
      ],
      take: pageSize,
    })) as SnapshotCandidateRow[];

    if (candidates.length === 0) {
      break;
    }

    const eligibleById = new Map<string, SnapshotCandidateRow>();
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
      eligibleById.set(candidate.id, candidate);
    }

    if (eligibleById.size > 0) {
      const hydratedRows = (await db.storyStateSnapshot.findMany({
        where: {
          novelId: input.novelId,
          id: { in: Array.from(eligibleById.keys()) },
        },
        include: FULL_SNAPSHOT_INCLUDE,
      })) as FullTrustedStoryStateSnapshot[];
      const hydratedById = new Map(hydratedRows.map((row) => [row.id, row]));

      for (const candidate of eligibleById.values()) {
        const hydrated = hydratedById.get(candidate.id);
        const versionUnchanged = !candidate.updatedAt || !hydrated?.updatedAt
          || new Date(hydrated.updatedAt).getTime() === new Date(candidate.updatedAt).getTime();
        if (
          hydrated
          && hydrated.novelId === input.novelId
          && versionUnchanged
          && isSnapshotSourceTrusted(hydrated, input.beforeChapterOrder, includeCurrentChapter)
          && !(hydrated.sourceChapter && isOrderBlockedByAnyHistoryBoundary(hydrated.sourceChapter.order, activeBoundaries))
        ) {
          trustedSnapshots.push(hydrated);
        }
      }
    }

    if (candidates.length < pageSize) {
      break;
    }
    const last = candidates[candidates.length - 1];
    if (!last?.sourceChapter || typeof last.sourceChapter.order !== "number") {
      break;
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
      break;
    }
    cursor = nextCursor;
  }

  return foldHistoricalSnapshots(trustedSnapshots);
}

/**
 * Loads and folds all trusted StoryStateSnapshots up to the target chapter boundary
 * in ascending narrative order inside a consistent read transaction, respecting
 * prose-hash freshness, temporal upper bounds, and P1.4 NovelHistoryBoundary isolation.
 */
export async function loadFoldedHistoricalState(
  input: LoadFoldedHistoricalStateInput,
): Promise<FoldedHistoricalStoryState | null> {
  const db = input.db ?? prisma;
  if (typeof db.$transaction === "function") {
    const txOptions = currentChapterSource() ? undefined : { isolationLevel: "Serializable" as const };
    return db.$transaction((tx) => scanAndFoldTrustedSnapshots(tx, input), txOptions);
  }
  return scanAndFoldTrustedSnapshots(db, input);
}
