import type { PrismaClient } from "@prisma/client";
import type { ChapterSaveConflict } from "@novelfoundry/shared/types/novel";
import { AppError } from "../../../../middleware/errorHandler";
import type { ChapterUpdateInput } from "../../novelCoreShared";
import { lockProjectionSourceRow } from "../../../../modules/novel/quality/sourceRowLock";
import {
  captureChapterEvidenceInTransaction,
  recordHistoricalBoundaryInTransaction,
} from "../../../state/history";
import {
  buildContentHash,
  createChapterSaveEventId,
  enqueueChapterProjectionSyncInTransaction,
  invalidateManualChapterProjections,
  notifyChapterProjectionOutbox,
} from "../../artifacts/manualPersistence";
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
  const saveEventId = createChapterSaveEventId();
  let enqueuedOutbox = false;
  const chapter = await db.$transaction(async (tx) => {
    await beforeChapterUpdate?.(tx);
    const tracksHistory = Boolean((tx as unknown as Record<string, unknown>).novelHistoryBoundary);
    if (tracksHistory && (writesContent || typeof data.order === "number")) {
      await lockProjectionSourceRow(tx, "novel", novelId, novelId);
    }
    const previousSnapshot = tracksHistory && (writesContent || typeof data.order === "number")
      ? await tx.chapter.findFirst({ where: { id: chapterId, novelId }, select: { id: true, order: true, content: true } })
      : null;
    const beforeEvidence = previousSnapshot && writesContent
      ? await captureChapterEvidenceInTransaction(tx as unknown as Record<string, any>, novelId, chapterId, {
        chapterOrder: previousSnapshot.order,
        content: previousSnapshot.content,
      })
      : null;
    // The conditional UPDATE acquires the write lock; no read/check/write gap.
    const result = await tx.chapter.updateMany({
      where: { id: chapterId, novelId, ...(writesContent || changesLock ? { content: expectedContent } : {}), ...(writesContent ? { proseLocked: false } : {}) },
      data,
    });
    let updatedChapter = await tx.chapter.findFirst({ where: { id: chapterId, novelId } });
    if (!updatedChapter) throw new AppError("章节不存在。", 404);
    if (result.count !== 1) {
      if (writesContent && updatedChapter.proseLocked) throw new ChapterProseLockedError(chapterId);
      throw new ChapterSaveConflictError({
        code: "CHAPTER_CONTENT_CONFLICT",
        chapterId,
        currentContent: updatedChapter.content,
        updatedAt: updatedChapter.updatedAt.toISOString(),
      });
    }
    if (
      ((changesLock && input.proseLocked) || (writesContent && data.chapterStatus === undefined))
      && updatedChapter.chapterStatus === "generating"
    ) {
      updatedChapter = await tx.chapter.update({
        where: { id: chapterId, novelId },
        data: { chapterStatus: updatedChapter.content?.trim() ? "pending_review" : "pending_generation" },
      });
    }
    const proseChangedOrCleared = writesContent
      && (buildContentHash(data.content ?? "") !== buildContentHash(expectedContent ?? "") || !data.content?.trim());
    const orderChanged = previousSnapshot !== null && previousSnapshot.order !== updatedChapter.order;
    const statusDowngradedToDebt = data.chapterStatus === "needs_repair" && Boolean(updatedChapter.content?.trim());
    if (proseChangedOrCleared) {
      await invalidateManualChapterProjections(tx, novelId, chapterId);
      const queued = await enqueueChapterProjectionSyncInTransaction(tx, {
        novelId,
        chapterId,
        saveEventId,
        content: updatedChapter.content ?? "",
        artifactSyncMode: "adaptive",
        contentProvenance: updatedChapter.chapterStatus === "needs_repair" ? "debt" : "confirmed",
      });
      enqueuedOutbox = Boolean(queued);
      if (tracksHistory) {
        const cleared = !updatedChapter.content?.trim();
        const previousWasBlank = !previousSnapshot?.content?.trim();
        await recordHistoricalBoundaryInTransaction(tx as unknown as Record<string, any>, {
          novelId,
          editedChapterId: chapterId,
          editedChapterOrder: Math.min(previousSnapshot?.order ?? updatedChapter.order, updatedChapter.order),
          editReason: cleared ? "chapter_cleared" : "prose_edit",
          saveEventId,
          beforeEvidence,
          ...(cleared
            ? { immediateVerdict: "changed" as const, immediateReason: "历史章节正文已清空，下游状态已隔离。" }
            : previousWasBlank
              ? { immediateVerdict: "changed" as const, immediateReason: "此前空白的历史章节新增了正文，下游状态已隔离。" }
              : {}),
        });
      }
    } else if (orderChanged && tracksHistory && previousSnapshot) {
      await recordHistoricalBoundaryInTransaction(tx as unknown as Record<string, any>, {
        novelId,
        editedChapterId: chapterId,
        editedChapterOrder: Math.min(previousSnapshot.order, updatedChapter.order),
        editReason: "chapter_reordered",
        saveEventId,
        beforeEvidence,
        immediateVerdict: "changed",
        immediateReason: "章节顺序发生调整，下游状态已隔离。",
      });
    } else if (statusDowngradedToDebt) {
      // Transitioning a chapter to needs_repair without rewriting prose must supersede any
      // pending/running confirmed job and re-queue projection explicitly as debt.
      const queued = await enqueueChapterProjectionSyncInTransaction(tx, {
        novelId,
        chapterId,
        saveEventId,
        content: updatedChapter.content ?? "",
        artifactSyncMode: "adaptive",
        contentProvenance: "debt",
      });
      enqueuedOutbox = Boolean(queued);
    }
    return updatedChapter;
  }, beforeChapterUpdate ? { isolationLevel: "Serializable" } : undefined);
  if (enqueuedOutbox) {
    notifyChapterProjectionOutbox();
  }
  return chapter;
}
