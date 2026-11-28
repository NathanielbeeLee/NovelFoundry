import { prisma } from "../../../../db/prisma";
import { buildContentHash, currentChapterSummary } from "../domain/ChapterSourceIdentity";

/** Only established prose from earlier chapters is evidence for this chapter. */
export async function readRecentChapterSummaries(novelId: string, beforeOrder: number, limit: number) {
  const rows = await prisma.chapterSummary.findMany({
    where: { novelId, chapter: { order: { lt: beforeOrder } }, sourceContentHash: { not: buildContentHash("") } },
    orderBy: { chapter: { order: "desc" } },
    take: limit,
    select: { summary: true, sourceContentHash: true, chapter: { select: { order: true, title: true, content: true } } },
  });
  return rows.filter((row) => currentChapterSummary(row.chapter.content, row));
}
