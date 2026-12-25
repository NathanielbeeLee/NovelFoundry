import type { Prisma } from "@prisma/client";
import { currentPolishScope, polishPrisma as prisma } from "../../../../modules/novel/quality/polishPersistence";
import { withSqliteRetry } from "../../../../db/sqliteRetry";
import {
  mergeChapterPatchForGenerationStateBump,
  type OperationalChapterStatus,
  type PipelineGenerationState,
} from "../../chapterLifecycleState";
import { lockProjectionSourceRow } from "../../../../modules/novel/quality/sourceRowLock";
import {
  captureChapterEvidenceInTransaction,
  recordHistoricalBoundaryInTransaction,
} from "../../../state/history";
import {
  buildContentHash,
  enqueueChapterProjectionSyncInTransaction,
  notifyChapterProjectionOutbox,
  supersedePendingChapterProjectionJobs,
  type ChapterProjectionOutboxInput,
} from "../../artifacts/manualPersistence";
import { assertChapterContentNotEmpty } from "../chapterEmptyContentError";
import { ChapterProseLockedError } from "../../coreCrud/ChapterProseLock";
import { ChapterSaveConflictError } from "../../coreCrud/infrastructure/ChapterUpdatePersistence";

type ChapterWriteClient = Pick<typeof prisma, "chapter">;

async function updateWritableChapter(
  chapterId: string,
  data: Prisma.ChapterUpdateInput,
  novelId?: string,
  expectedContent?: string | null,
  client: ChapterWriteClient = prisma,
) {
  if (expectedContent !== undefined) {
    const updated = await client.chapter.updateMany({
      where: {
        id: chapterId,
        ...(novelId && { novelId }),
        proseLocked: false,
        content: expectedContent,
      },
      data,
    });
    if (updated.count === 1) {
      return updated;
    }
    const chapter = await client.chapter.findFirst({
      where: { id: chapterId, ...(novelId && { novelId }) },
      select: { proseLocked: true, content: true, updatedAt: true },
    });
    if (!chapter) {
      throw new ChapterContentPersistenceError(chapterId, "正文保存失败：章节不存在。");
    }
    if (chapter.proseLocked) {
      throw new ChapterProseLockedError(chapterId);
    }
    throw new ChapterSaveConflictError(
      {
        code: "CHAPTER_CONTENT_CONFLICT",
        chapterId,
        currentContent: chapter.content,
        updatedAt: chapter.updatedAt.toISOString(),
      },
      "章节正文在 AI 处理期间已被修改，已阻止覆盖并保留你的最新内容。",
    );
  }
  try {
    return await client.chapter.update({ where: { id: chapterId, ...(novelId && { novelId }), proseLocked: false }, data });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2025") {
      const chapter = await client.chapter.findFirst({ where: { id: chapterId, novelId }, select: { proseLocked: true } });
      if (chapter?.proseLocked) throw new ChapterProseLockedError(chapterId);
    }
    throw error;
  }
}

export class ChapterContentPersistenceError extends Error {
  constructor(
    readonly chapterId: string,
    message: string,
  ) {
    super(message);
    this.name = "ChapterContentPersistenceError";
  }
}

export class ChapterLifecycleService {
  async saveWorkingContent(input: {
    novelId: string;
    chapterId: string;
    content: string;
    generationState: "drafted" | "repaired";
    expectedContent?: string | null;
    outboxProjection?: "supersede_only" | Omit<ChapterProjectionOutboxInput, "novelId" | "chapterId" | "content">;
  }): Promise<string> {
    const content = assertChapterContentNotEmpty(input.content, {
      novelId: input.novelId,
      chapterId: input.chapterId,
      source: "chapter_lifecycle_save",
    });
    let enqueuedOutbox = false;
    try {
      await withSqliteRetry(
        () => prisma.$transaction(async (tx) => {
          const tracksHistory = Boolean((tx as unknown as Record<string, unknown>).novelHistoryBoundary);
          if (tracksHistory) {
            await lockProjectionSourceRow(tx, "novel", input.novelId, input.novelId);
          }
          const previousChapter = tracksHistory && typeof tx.chapter?.findFirst === "function"
            ? await tx.chapter.findFirst({
              where: { id: input.chapterId, novelId: input.novelId },
              select: { id: true, order: true, content: true },
            })
            : null;
          const beforeEvidence = previousChapter
            ? await captureChapterEvidenceInTransaction(tx as unknown as Record<string, any>, input.novelId, input.chapterId, {
              chapterOrder: previousChapter.order,
              content: previousChapter.content,
            })
            : null;
          await updateWritableChapter(input.chapterId, {
            content,
            generationState: input.generationState,
            chapterStatus: "generating",
          }, input.novelId, input.expectedContent, tx);
          let saveEventId: string | null = null;
          if (input.outboxProjection && input.outboxProjection !== "supersede_only") {
            saveEventId = input.outboxProjection.saveEventId ?? null;
            const queued = await enqueueChapterProjectionSyncInTransaction(tx, {
              ...input.outboxProjection,
              novelId: input.novelId,
              chapterId: input.chapterId,
              content,
            });
            enqueuedOutbox = Boolean(queued);
          } else {
            const polishScope = currentPolishScope();
            await supersedePendingChapterProjectionJobs(
              tx,
              input.novelId,
              input.chapterId,
              polishScope ? `superseded_by_polish_revision:${polishScope.revisionId}` : "superseded_by_working_draft",
            );
          }
          if (
            tracksHistory
            && previousChapter
            && buildContentHash(content) !== buildContentHash(previousChapter.content ?? "")
          ) {
            const previousWasBlank = !previousChapter.content?.trim();
            await recordHistoricalBoundaryInTransaction(tx as unknown as Record<string, any>, {
              novelId: input.novelId,
              editedChapterId: input.chapterId,
              editedChapterOrder: previousChapter.order,
              editReason: "prose_edit",
              saveEventId,
              beforeEvidence,
              ...(previousWasBlank
                ? { immediateVerdict: "changed" as const, immediateReason: "此前空白的历史章节新增了正文，下游状态已隔离。" }
                : {}),
            });
          }
        }),
        { label: "chapterLifecycle.saveWorkingContent" },
      );
    } catch (error) {
      if (
        error instanceof ChapterProseLockedError
        || error instanceof ChapterSaveConflictError
        || error instanceof ChapterContentPersistenceError
      ) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new ChapterContentPersistenceError(input.chapterId, `正文保存失败：${detail}`);
    }
    if (enqueuedOutbox) {
      notifyChapterProjectionOutbox();
    }
    return content;
  }

  async markChapterStatus(
    chapterId: string,
    chapterStatus: OperationalChapterStatus,
    options?: { novelId?: string; expectedContent?: string | null },
  ): Promise<void> {
    await withSqliteRetry(
      () => updateWritableChapter(chapterId, { chapterStatus }, options?.novelId, options?.expectedContent),
      { label: "chapterLifecycle.markChapterStatus" },
    );
  }

  async markGenerationState(
    chapterId: string,
    generationState: PipelineGenerationState,
    options?: { novelId?: string; expectedContent?: string | null },
  ): Promise<void> {
    await withSqliteRetry(
      () => updateWritableChapter(
        chapterId,
        mergeChapterPatchForGenerationStateBump({}, generationState),
        options?.novelId,
        options?.expectedContent,
      ),
      { label: "chapterLifecycle.markGenerationState" },
    );
  }

  async applyQualityAssessmentState(input: {
    novelId?: string;
    chapterId: string;
    expectedContent?: string | null;
    data: Pick<Prisma.ChapterUpdateInput, "riskFlags" | "repairHistory" | "chapterStatus" | "generationState">;
  }): Promise<void> {
    await withSqliteRetry(
      () => updateWritableChapter(input.chapterId, input.data, input.novelId, input.expectedContent),
      { label: "chapterLifecycle.applyQualityAssessmentState" },
    );
  }
}

export const chapterLifecycleService = new ChapterLifecycleService();
