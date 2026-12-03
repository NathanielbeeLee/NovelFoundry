import type { Prisma } from "@prisma/client";
import { polishPrisma as prisma } from "../../../../modules/novel/quality/polishPersistence";
import { withSqliteRetry } from "../../../../db/sqliteRetry";
import {
  mergeChapterPatchForGenerationStateBump,
  type OperationalChapterStatus,
  type PipelineGenerationState,
} from "../../chapterLifecycleState";
import { assertChapterContentNotEmpty } from "../chapterEmptyContentError";
import { ChapterProseLockedError } from "../../coreCrud/ChapterProseLock";

async function updateWritableChapter(chapterId: string, data: Prisma.ChapterUpdateInput, novelId?: string) {
  try {
    return await prisma.chapter.update({ where: { id: chapterId, ...(novelId && { novelId }), proseLocked: false }, data });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2025") {
      const chapter = await prisma.chapter.findFirst({ where: { id: chapterId, novelId }, select: { proseLocked: true } });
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
  }): Promise<string> {
    const content = assertChapterContentNotEmpty(input.content, {
      novelId: input.novelId,
      chapterId: input.chapterId,
      source: "chapter_lifecycle_save",
    });
    try {
      await withSqliteRetry(
        () => updateWritableChapter(input.chapterId, {
          content,
          generationState: input.generationState,
          chapterStatus: "generating",
        }, input.novelId),
        { label: "chapterLifecycle.saveWorkingContent" },
      );
    } catch (error) {
      if (error instanceof ChapterProseLockedError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new ChapterContentPersistenceError(input.chapterId, `正文保存失败：${detail}`);
    }
    return content;
  }

  async markChapterStatus(chapterId: string, chapterStatus: OperationalChapterStatus): Promise<void> {
    await withSqliteRetry(
      () => updateWritableChapter(chapterId, { chapterStatus }),
      { label: "chapterLifecycle.markChapterStatus" },
    );
  }

  async markGenerationState(chapterId: string, generationState: PipelineGenerationState): Promise<void> {
    await withSqliteRetry(
      () => updateWritableChapter(chapterId, mergeChapterPatchForGenerationStateBump({}, generationState)),
      { label: "chapterLifecycle.markGenerationState" },
    );
  }

  async applyQualityAssessmentState(input: {
    chapterId: string;
    data: Pick<Prisma.ChapterUpdateInput, "riskFlags" | "repairHistory" | "chapterStatus" | "generationState">;
  }): Promise<void> {
    await withSqliteRetry(
      () => updateWritableChapter(input.chapterId, input.data),
      { label: "chapterLifecycle.applyQualityAssessmentState" },
    );
  }
}

export const chapterLifecycleService = new ChapterLifecycleService();
