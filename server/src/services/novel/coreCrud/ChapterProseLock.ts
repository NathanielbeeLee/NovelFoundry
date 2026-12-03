import { prisma } from "../../../db/prisma";
import { AppError } from "../../../middleware/errorHandler";

export class ChapterProseLockedError extends AppError {
  readonly code = "CHAPTER_PROSE_LOCKED";
  constructor(readonly chapterId: string) {
    super("本章正文已锁定。请先解锁，再修改正文。", 409, { code: "CHAPTER_PROSE_LOCKED", chapterId });
  }
}

export async function assertChapterProseUnlocked(novelId: string, chapterId: string): Promise<void> {
  const chapter = await prisma.chapter.findFirst({
    where: { id: chapterId, novelId }, select: { proseLocked: true },
  });
  if (!chapter) throw new AppError("章节不存在。", 404);
  if (chapter.proseLocked) throw new ChapterProseLockedError(chapterId);
}
