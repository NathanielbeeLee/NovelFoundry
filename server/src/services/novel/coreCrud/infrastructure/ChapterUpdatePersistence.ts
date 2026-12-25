import type { PrismaClient } from "@prisma/client";
import type { ChapterSaveConflict } from "@novelfoundry/shared/types/novel";
import { AppError } from "../../../../middleware/errorHandler";
import type { ChapterUpdateInput } from "../../novelCoreShared";
import { buildContentHash, invalidateManualChapterProjections } from "../../artifacts/manualPersistence";
import { ChapterProseLockedError } from "../ChapterProseLock";

export class ChapterSaveConflictError extends AppError {
  constructor(
    readonly conflict: ChapterSaveConflict,
    message = "章节正文有其他修改。你的草稿已保留，请对照后再保存。",
  ) {
    super(message, 409, conflict);
  }
}

/** Missing preconditions fail closed for prose; metadata-only legacy writes remain valid. */
export async function persistChapterUpdate(
  db: Pick<PrismaClient, "$transaction">,
  novelId: string,
  chapterId: string,
  input: ChapterUpdateInput | { proseLocked: boolean; expectedContent: string | null },
) {
  const { expectedContent, beforeChapterUpdate, ...data }: ChapterUpdateInput & { proseLocked?: boolean } = input;
  const changesLock = "proseLocked" in input;
  const writesContent = typeof data.content === "string";
  if (writesContent && expectedContent === undefined) {
    throw new AppError("保存正文需要原文版本。请保留草稿并刷新应用后重试。", 428);
  }
  return db.$transaction(async (tx) => {
    await beforeChapterUpdate?.(tx);
    // The conditional UPDATE acquires the write lock; no read/check/write gap.
    const result = await tx.chapter.updateMany({
      where: { id: chapterId, novelId, ...(writesContent || changesLock ? { content: expectedContent } : {}), ...(writesContent ? { proseLocked: false } : {}) },
      data,
    });
    let chapter = await tx.chapter.findFirst({ where: { id: chapterId, novelId } });
    if (!chapter) throw new AppError("章节不存在。", 404);
    if (result.count !== 1) {
      if (writesContent && chapter.proseLocked) throw new ChapterProseLockedError(chapterId);
      throw new ChapterSaveConflictError({
        code: "CHAPTER_CONTENT_CONFLICT",
        chapterId,
        currentContent: chapter.content,
        updatedAt: chapter.updatedAt.toISOString(),
      });
    }
    if (
      ((changesLock && input.proseLocked) || (writesContent && data.chapterStatus === undefined))
      && chapter.chapterStatus === "generating"
    ) {
      chapter = await tx.chapter.update({
        where: { id: chapterId, novelId },
        data: { chapterStatus: chapter.content?.trim() ? "pending_review" : "pending_generation" },
      });
    }
    if (writesContent && (buildContentHash(data.content ?? "") !== buildContentHash(expectedContent ?? "") || !data.content?.trim())) {
      await invalidateManualChapterProjections(tx, novelId, chapterId);
    }
    return chapter;
  }, beforeChapterUpdate ? { isolationLevel: "Serializable" } : undefined);
}
