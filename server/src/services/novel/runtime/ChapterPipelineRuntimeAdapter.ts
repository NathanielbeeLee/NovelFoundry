import { ChapterArtifactSyncService } from "./ChapterArtifactSyncService";
import {
  runPipelineChapterWithRuntime,
  type PipelineRuntimeHooks,
  type PipelineRuntimeInput,
  type PipelineRuntimeResult,
} from "./chapterRuntimePipeline";
import {
  isChapterEmptyContentError,
} from "./chapterEmptyContentError";
import type { ChapterContentFinalizationService } from "./ChapterContentFinalizationService";
import type { ChapterStreamGenerationOrchestrator } from "./ChapterStreamGenerationOrchestrator";
import type { ChapterTimelineFinalizationService } from "./ChapterTimelineFinalizationService";
import type { ChapterLifecycleService } from "./lifecycle";

export interface ChapterPipelineRuntimeAdapterDeps {
  streamOrchestrator: Pick<
    ChapterStreamGenerationOrchestrator,
    "prepareRuntimeChapter" | "generateDraftFromWriter" | "markChapterStatus"
  >;
  artifactSyncService: Pick<ChapterArtifactSyncService, "saveDraftAndArtifacts" | "syncChapterArtifacts">;
  contentFinalizationService: Pick<ChapterContentFinalizationService, "finalizeChapterContent">;
  timelineFinalizer: Pick<ChapterTimelineFinalizationService, "finalizeCurrentContent">;
  lifecycleService: Pick<ChapterLifecycleService, "markGenerationState">;
  ensureNovelCharacters: (novelId: string, actionName: string, minCount?: number) => Promise<void>;
}

export class ChapterPipelineRuntimeAdapter {
  private readonly deps: ChapterPipelineRuntimeAdapterDeps;

  constructor(deps: ChapterPipelineRuntimeAdapterDeps) {
    this.deps = deps;
  }

  async runPipelineChapter(
    novelId: string,
    chapterId: string,
    options: PipelineRuntimeInput = {},
    hooks: PipelineRuntimeHooks = {},
  ): Promise<PipelineRuntimeResult> {
    const { request, assembled } = await this.deps.streamOrchestrator.prepareRuntimeChapter(novelId, chapterId, options);
    await this.deps.streamOrchestrator.markChapterStatus(
      chapterId,
      "generating",
      assembled.chapter.content !== undefined ? { novelId, expectedContent: assembled.chapter.content } : undefined,
    );
    try {
      return await runPipelineChapterWithRuntime(
        {
          validateRequest: () => request,
          ensureNovelCharacters: this.deps.ensureNovelCharacters,
          assemble: async () => assembled,
          generateDraftFromWriter: (input) => this.deps.streamOrchestrator.generateDraftFromWriter(input),
          saveDraftAndArtifacts: (targetNovelId, targetChapterId, content, generationState, saveOptions) =>
            this.deps.artifactSyncService.saveDraftAndArtifacts(
              targetNovelId,
              targetChapterId,
              content,
              generationState,
              saveOptions,
            ),
          syncFinalChapterArtifacts: (targetNovelId, targetChapterId, content, syncOptions) =>
            this.deps.artifactSyncService.syncChapterArtifacts(
              targetNovelId,
              targetChapterId,
              content,
              {
                scheduleBackgroundSync: true,
                artifactSyncMode: syncOptions?.artifactSyncMode ?? options.artifactSyncMode,
                contentProvenance: syncOptions?.contentProvenance,
                awaitArtifactDelta: true,
                skipLegacySummaryAndFacts: true,
                provider: request.provider,
                model: request.model,
              },
            ),
          finalizeChapterContent: async (input) => {
            const finalized = await this.deps.contentFinalizationService.finalizeChapterContent({
              ...input,
              deferArtifactBackgroundSync: true,
              scheduleDeferredArtifactBackgroundSync: false,
            });
            return {
              finalContent: finalized.finalContent,
              runtimePackage: finalized.runtimePackage,
            };
          },
          finalizeChapterTimeline: async (input) => {
            const timelineFinalization = await this.deps.timelineFinalizer.finalizeCurrentContent({
              novelId: input.novelId,
              chapterId: input.chapterId,
              content: input.content,
              contextPackage: input.contextPackage,
              request: input.request,
              mode: "stable",
              sourceStage: "chapter_pipeline_without_review",
              qualityDebt: false,
            });
            if (!timelineFinalization.checkpointWritten) {
              throw new Error("Chapter timeline finalization is still running");
            }
          },
          markChapterGenerationState: (targetChapterId, generationState, stateOptions) =>
            this.markChapterGenerationState(targetChapterId, generationState, stateOptions),
          markChapterNeedsRepair: (targetChapterId) =>
            this.deps.streamOrchestrator.markChapterStatus(targetChapterId, "needs_repair"),
        },
        novelId,
        chapterId,
        options,
        hooks,
      );
    } catch (error) {
      if (isChapterEmptyContentError(error)) {
        await this.deps.streamOrchestrator.markChapterStatus(chapterId, "pending_generation");
      }
      throw error;
    }
  }

  private async markChapterGenerationState(
    chapterId: string,
    generationState: "reviewed" | "approved",
    options?: { novelId?: string; expectedContent?: string | null },
  ): Promise<void> {
    await this.deps.lifecycleService.markGenerationState(chapterId, generationState, options);
  }
}
