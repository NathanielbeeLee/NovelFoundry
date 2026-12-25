import type { ChapterRuntimePackage } from "@novelfoundry/shared/types/chapterRuntime";
import type { ContentProvenance } from "@novelfoundry/shared/types/canonicalState";
import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import type { ReviewIssue } from "@novelfoundry/shared/types/novel";
import { ChapterPatchRepairFailedError } from "../../../chapterPatchRepairService";
import {
  assertChapterContentNotEmpty,
  isChapterEmptyContentError,
} from "../../chapterEmptyContentError";
import type { ChapterRuntimeRequestInput } from "../../chapterRuntimeSchema";
import { ChapterRepairInvocationFailedError } from "../../repair/ChapterRepairFailurePolicy";
import { runChapterRepairText } from "../../repair/chapterRepairRuntime";
import { shouldDeferNonPatchableReviewRisk } from "../domain/chapterPipelineAssessment";
import type {
  AssembledRuntimeChapter,
  PipelineRecoverableRepairFailure,
  PipelineRuntimeHooks,
  PipelineRuntimeInput,
  RunPipelineChapterDeps,
} from "../domain/chapterPipelineTypes";

// Pipeline execution owns the single automatic retry budget. Keeping the
// writer attempt at zero avoids stacking a hidden empty-content retry on top.
const EMPTY_CONTENT_GENERATION_RETRY_LIMIT = 0;

export async function generateNonEmptyDraftFromWriter(input: {
  deps: RunPipelineChapterDeps;
  novelId: string;
  chapterId: string;
  request: ChapterRuntimeRequestInput;
  assembled: AssembledRuntimeChapter;
  hooks: PipelineRuntimeHooks;
}): Promise<{
  content: string;
  lengthControl?: ChapterRuntimePackage["lengthControl"];
  artifactsAlreadySynced?: boolean;
}> {
  let emptyAttempt = 0;
  while (true) {
    await input.hooks.onCheckCancelled?.();
    await input.hooks.onStageChange?.("generating_chapters");
    try {
      const generatedDraft = await input.deps.generateDraftFromWriter({
        novelId: input.novelId,
        chapterId: input.chapterId,
        request: input.request,
        assembled: input.assembled,
      });
      const content = assertChapterContentNotEmpty(generatedDraft.content, {
        novelId: input.novelId,
        chapterId: input.chapterId,
        chapterOrder: input.assembled.chapter.order,
        source: "pipeline_chapter_writer",
        attempt: emptyAttempt + 1,
        maxEmptyRetries: EMPTY_CONTENT_GENERATION_RETRY_LIMIT,
      });
      return {
        ...generatedDraft,
        content,
      };
    } catch (error) {
      if (!isChapterEmptyContentError(error)) {
        throw error;
      }
      emptyAttempt += 1;
      const willRetry = emptyAttempt <= EMPTY_CONTENT_GENERATION_RETRY_LIMIT;
      await input.hooks.onEmptyContent?.({
        attempt: emptyAttempt,
        willRetry,
        error,
        contentLength: error.details.trimmedLength,
        rawContentLength: error.details.rawLength,
      });
      if (willRetry) {
        continue;
      }
      throw error;
    }
  }
}

export async function syncFinalRetainedChapterArtifacts(
  deps: RunPipelineChapterDeps,
  novelId: string,
  chapterId: string,
  content: string,
  artifactSyncMode: PipelineRuntimeInput["artifactSyncMode"],
  contentProvenance: ContentProvenance,
): Promise<void> {
  if (!content.trim()) {
    return;
  }
  await deps.syncFinalChapterArtifacts(novelId, chapterId, content, {
    artifactSyncMode,
    contentProvenance,
  });
}

export async function repairDraftContent(input: {
  novelTitle: string;
  chapterTitle: string;
  content: string;
  issues: ReviewIssue[];
  authorRevisionInstruction?: string;
  runtimePackage: ChapterRuntimePackage;
  options: {
    provider?: LLMProvider;
    model?: string;
    temperature?: number;
    repairMode?: "detect_only" | "light_repair" | "heavy_repair" | "continuity_only" | "character_only" | "ending_only";
  };
}): Promise<{
  content: string;
  recoverableFailure?: PipelineRecoverableRepairFailure | null;
}> {
  if (!input.authorRevisionInstruction?.trim() && shouldDeferNonPatchableReviewRisk(input.runtimePackage, input.issues)) {
    return {
      content: input.content,
      recoverableFailure: {
        chapterId: input.runtimePackage.chapterId,
        message: "章节接收判断暂时不可用，正文已保留，后续需要重新审校或人工复查。",
        repairMode: input.options.repairMode ?? "light_repair",
        failureTypes: ["review_gate_unavailable"],
        occurredAt: new Date().toISOString(),
      },
    };
  }
  let repaired: Awaited<ReturnType<typeof runChapterRepairText>>;
  try {
    repaired = await runChapterRepairText({
      novelId: input.runtimePackage.novelId,
      chapterId: input.runtimePackage.chapterId,
      novelTitle: input.novelTitle,
      chapterTitle: input.chapterTitle,
      content: input.content,
      issues: input.issues,
      authorRevisionInstruction: input.authorRevisionInstruction,
      runtimePackage: input.runtimePackage,
      options: {
        provider: input.options.provider,
        model: input.options.model,
        temperature: input.options.temperature,
        repairMode: input.options.repairMode,
      },
    });
  } catch (error) {
    if (!(error instanceof ChapterPatchRepairFailedError) && !(error instanceof ChapterRepairInvocationFailedError)) {
      throw error;
    }
    return {
      content: input.content,
      recoverableFailure: {
        chapterId: input.runtimePackage.chapterId,
        message: error.message,
        repairMode: input.options.repairMode ?? "light_repair",
        failureTypes: error instanceof ChapterRepairInvocationFailedError
          ? ["repair_invocation_unavailable"]
          : error.applyResult?.failures.map((failure) => failure.failureType)
            ?? [error.plan?.requiresFullRewrite ? "full_rewrite_requested" : "patch_plan_invalid"],
        occurredAt: new Date().toISOString(),
      },
    };
  }
  return {
    content: repaired.content.trim() || input.content,
    recoverableFailure: null,
  };
}
