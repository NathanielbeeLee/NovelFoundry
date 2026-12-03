import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { prisma } from "../../../../db/prisma";
import { AppError } from "../../../../middleware/errorHandler";

const chapterSelect = { id: true, order: true, title: true, updatedAt: true } as const;
type Chapter = { id: string; order: number; title: string; updatedAt: Date };
export type ImpactPassage = {
  chapter: Chapter;
  text: string;
  from: number;
  coveredUntil: number;
  emittedKeys: Set<string>;
};
export type ImpactCursorBuilder = (emittedOverlapKeys?: string[]) => string | null;

const pageSize = 4;
const sliceLength = 4000;
// Enough overlap for the longest evidence quote, including a quote spanning two slices.
const overlap = 220;
const positionSchema = z.object({
  chapterId: z.string().min(1),
  order: z.number().int(),
  updatedAt: z.string(),
  points: z.number().int().nonnegative(),
  units: z.number().int().nonnegative(),
  coveredUntil: z.number().int().nonnegative(),
  emitted: z.array(z.string().min(1).max(160)).max(64).optional(),
});
type Position = z.infer<typeof positionSchema>;

function resolveCursorKey(): Buffer {
  const seed = process.env.IMPACT_PREVIEW_CURSOR_SECRET?.trim()
    || process.env.APP_SECRET?.trim()
    || process.env.DATABASE_URL?.trim()
    || "novelfoundry-local-impact-cursor";
  return createHash("sha256")
    .update("novelfoundry:character-profile-impact-cursor:v1:")
    .update(seed)
    .digest();
}

export function stalePreview(): AppError {
  return new AppError("预览依据已变化，请用当前角色资料重新检查。", 409);
}

function signature(token: string, revision: string): string {
  return createHmac("sha256", resolveCursorKey()).update(revision).update(token).digest("base64url");
}

function decodeCursor(cursor: string, revision: string): Position {
  const [token, mac] = cursor.split(".");
  if (!token || cursor !== `${token}.${signature(token, revision)}` || !mac) throw stalePreview();
  return positionSchema.parse(JSON.parse(Buffer.from(token, "base64url").toString("utf8")));
}

function encodeCursor(
  chapter: Chapter,
  revision: string,
  points = 0,
  units = 0,
  coveredUntil = 0,
  emitted?: string[],
): string {
  const position: Position = {
    chapterId: chapter.id,
    order: chapter.order,
    updatedAt: chapter.updatedAt.toISOString(),
    points,
    units,
    coveredUntil,
    ...(emitted && emitted.length > 0 ? { emitted: emitted.slice(0, 64) } : {}),
  };
  const token = Buffer.from(JSON.stringify(position)).toString("base64url");
  return `${token}.${signature(token, revision)}`;
}

export async function readImpactPage(novelId: string, characterId: string, names: string[], revision: string, cursor?: string) {
  const start = cursor ? decodeCursor(cursor, revision) : undefined;
  const chapters = await prisma.chapter.findMany({
    where: {
      novelId, content: { not: "" },
      AND: [
        { OR: [{ characterTimelines: { some: { characterId } } }, ...names.map((name) => ({ content: { contains: name } }))] },
        ...(start ? [{ OR: [{ order: { gt: start.order } }, { order: start.order, id: { gte: start.chapterId } }] }] : []),
      ],
    },
    select: chapterSelect,
    orderBy: [{ order: "asc" }, { id: "asc" }],
    take: pageSize + 1,
  });
  if (start && (chapters[0]?.id !== start.chapterId || chapters[0].updatedAt.toISOString() !== start.updatedAt)) throw stalePreview();
  const hasWildcardName = names.some((name) => name.includes("%") || name.includes("_"));
  const passages: ImpactPassage[] = [];
  const inspected: Chapter[] = [];
  for (const chapter of chapters.slice(0, pageSize)) {
    const continuation = chapter.id === start?.chapterId ? start : undefined;
    const points = continuation?.points ?? 0;
    const from = continuation?.units ?? 0;
    // SQLite and PostgreSQL substr count Unicode code points. Only the current slice crosses the DB boundary.
    const [row] = await prisma.$queryRaw<Array<{ text: string | null }>>`
      SELECT substr("content", CAST(${points + 1} AS INTEGER), CAST(${sliceLength + 1} AS INTEGER)) AS "text"
      FROM "Chapter" WHERE "novelId" = ${novelId} AND "id" = ${chapter.id}
    `;
    if (!row) throw stalePreview();
    inspected.push(chapter);
    const characters = Array.from(row.text ?? "");
    const text = characters.slice(0, sliceLength).join("");
    const emittedKeys = new Set(continuation?.emitted ?? []);
    if (text.trim()) {
      const literalMatch = !hasWildcardName || names.some((name) => text.includes(name));
      if (literalMatch) {
        passages.push({ chapter, from, text, coveredUntil: continuation?.coveredUntil ?? 0, emittedKeys });
      } else if (characters.length <= sliceLength) {
        const hasTimeline = await prisma.characterTimeline?.findFirst?.({
          where: { novelId, chapterId: chapter.id, characterId },
          select: { id: true },
        }).catch(() => null);
        if (hasTimeline) {
          passages.push({ chapter, from, text, coveredUntil: continuation?.coveredUntil ?? 0, emittedKeys });
        }
      }
    }
    if (characters.length > sliceLength) {
      const advance = sliceLength - overlap;
      const nextPoints = points + advance;
      const nextUnits = from + characters.slice(0, advance).join("").length;
      const nextCoveredUntil = from + text.length;
      return {
        passages,
        inspected,
        splitChapterId: chapter.id,
        overlapStartUnit: nextUnits,
        buildNextCursor: ((emittedOverlapKeys?: string[]) => encodeCursor(
          chapter,
          revision,
          nextPoints,
          nextUnits,
          nextCoveredUntil,
          emittedOverlapKeys,
        )) as ImpactCursorBuilder,
      };
    }
  }
  return {
    passages,
    inspected,
    splitChapterId: null as string | null,
    overlapStartUnit: 0,
    buildNextCursor: (() => (chapters[pageSize] ? encodeCursor(chapters[pageSize], revision) : null)) as ImpactCursorBuilder,
  };
}
