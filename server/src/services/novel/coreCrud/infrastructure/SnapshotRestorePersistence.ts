import { prisma } from "../../../../db/prisma";
import { ChapterProseLockedError } from "../ChapterProseLock";

export async function restoreSnapshotContent(novelId: string, snapshot: {
  outline?: string | null;
  structuredOutline?: string | null;
  chapters?: Array<{ id: string; title?: string; order?: number; content?: string | null }>;
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const novelData: { outline?: string | null; structuredOutline?: string | null } = {};
    if (snapshot.outline !== undefined) {
      novelData.outline = snapshot.outline;
    }
    if (snapshot.structuredOutline !== undefined) {
      novelData.structuredOutline = snapshot.structuredOutline;
    }
    if (Object.keys(novelData).length > 0) {
      await tx.novel.update({
        where: { id: novelId },
        data: novelData,
      });
    }
    for (const chapter of Array.isArray(snapshot.chapters) ? snapshot.chapters : []) {
      if (!chapter.id) continue;
      const hasContentUpdate = chapter.content !== undefined;
      const result = await tx.chapter.updateMany({
        where: {
          id: chapter.id,
          novelId,
          ...(hasContentUpdate ? { OR: [{ proseLocked: false }, { content: chapter.content }] } : {}),
        },
        data: {
          ...(chapter.title !== undefined ? { title: chapter.title } : {}),
          ...(chapter.order !== undefined ? { order: chapter.order } : {}),
          ...(hasContentUpdate ? { content: chapter.content } : {}),
        },
      });
      if (!result.count) {
        const exists = await tx.chapter.findFirst({ where: { id: chapter.id, novelId }, select: { id: true } });
        if (exists) {
          throw new ChapterProseLockedError(chapter.id);
        }
      }
    }
  });
}
