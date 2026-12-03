import type {
  DirectorTakeoverReadinessResponse,
  DirectorTakeoverRequest,
  DirectorTakeoverResponse,
} from "@novelfoundry/shared/types/novelDirector";
import { isFullBookAutopilotRunMode } from "@novelfoundry/shared/types/novelDirector";
import { AppError } from "../../../../../../middleware/errorHandler";
import type { NovelApplicationServices } from "../../../../application/NovelApplicationContracts";
import type { StoryMacroPlanService } from "../../../../storyMacro/StoryMacroPlanService";
import type { NovelVolumeService } from "../../../../volume/NovelVolumeService";
import type { NovelWorkflowService } from "../../../../workflow/NovelWorkflowService";
import type { NovelDirectorAutoExecutionRuntime } from "../../../automation/novelDirectorAutoExecutionRuntime";
import type { NovelDirectorPipelineRuntime } from "../../../novelDirectorPipelineRuntime";
import type { DirectorTakeoverReadService } from "../../../recovery/DirectorTakeoverReadService";
import type { DirectorRuntimeService } from "../../DirectorRuntimeService";
import { validateAutoDirectorTakeoverRequest } from "../../autoDirectorValidationService";
import {
  applyDirectorRunModeContract,
  buildDirectorWorkflowSeedPayload,
} from "../../novelDirectorHelpers";
import type { NovelDirectorRuntimeOrchestrator } from "../../novelDirectorRuntimeOrchestrator";
import {
  buildDirectorTakeoverInput,
  buildDirectorTakeoverReadiness,
  isTakeoverStructuredOutlineReadyForValidation,
} from "../../novelDirectorTakeover";
import { cancelContinueExistingReplacedRuns } from "../../novelDirectorTakeoverContinue";
import { startDirectorTakeoverExecution } from "../../novelDirectorTakeoverExecution";
import {
  resetDirectorTakeoverCurrentStep,
  resetDirectorTakeoverDownstreamState,
} from "../../novelDirectorTakeoverReset";
import { loadDirectorTakeoverState } from "../../novelDirectorTakeoverRuntime";

export interface DirectorTakeoverCoordinatorDeps {
  storyMacroService: Pick<StoryMacroPlanService, "getPlan">;
  volumeService: Pick<NovelVolumeService, "getVolumes" | "updateVolumes">;
  workflowService: NovelWorkflowService;
  novelService: Pick<NovelApplicationServices, "updateNovel" | "createNovelSnapshot" | "cancelPipelineJob">;
  directorRuntime: Pick<DirectorRuntimeService, "analyzeWorkspace" | "initializeRun" | "recordWorkspaceAnalysis">;
  autoExecutionRuntime: Pick<NovelDirectorAutoExecutionRuntime, "prepareRequestedAutoExecution">;
  directorRuntimeOrchestrator: Pick<NovelDirectorRuntimeOrchestrator, "runChapterExecutionNode">;
  directorPipelineRuntime: Pick<NovelDirectorPipelineRuntime, "runPipeline">;
  getDirectorAssetSnapshot: (novelId: string) => ReturnType<DirectorTakeoverReadService["getAssetSnapshot"]>;
  enrichDirectorStyleContext: <T extends { styleProfileId?: string; styleTone?: string; styleIntentSummary?: unknown }>(input: T) => Promise<T>;
  ensurePrimaryNovelStyleBinding: (novelId: string, styleProfileId: string | null | undefined) => Promise<void>;
  scheduleBackgroundRun: (taskId: string, runner: () => Promise<void>) => void;
  assertHighMemoryStartAllowed: (input: {
    taskId: string;
    novelId: string;
    stage: "structured_outline";
    itemKey: "beat_sheet" | "chapter_list" | "chapter_detail_bundle" | "chapter_sync";
    volumeId?: string | null;
    chapterId?: string | null;
    scope?: string | null;
    batchAlreadyStartedCount?: number;
  }) => Promise<void>;
}

export class DirectorTakeoverCoordinator {
  constructor(private readonly deps: DirectorTakeoverCoordinatorDeps) {}

  async getTakeoverReadiness(novelId: string): Promise<DirectorTakeoverReadinessResponse> {
    const takeoverState = await loadDirectorTakeoverState({
      novelId,
      getStoryMacroPlan: (targetNovelId) => this.deps.storyMacroService.getPlan(targetNovelId),
      getDirectorAssetSnapshot: (targetNovelId) => this.deps.getDirectorAssetSnapshot(targetNovelId),
      getVolumeWorkspace: (targetNovelId) => this.deps.volumeService.getVolumes(targetNovelId),
      findActiveAutoDirectorTask: (targetNovelId) => this.deps.workflowService.findActiveTaskByNovelAndLane(targetNovelId, "auto_director"),
      findLatestAutoDirectorTask: (targetNovelId) => this.deps.workflowService.findLatestVisibleTaskByNovelId(targetNovelId, "auto_director"),
    });
    return buildDirectorTakeoverReadiness({
      novel: takeoverState.novel,
      snapshot: takeoverState.snapshot,
      hasActiveTask: takeoverState.hasActiveTask,
      activeTaskId: takeoverState.activeTaskId,
      activePipelineJob: takeoverState.activePipelineJob,
      latestCheckpoint: takeoverState.latestCheckpoint,
      executableRange: takeoverState.executableRange,
    });
  }

  async startTakeover(
    input: DirectorTakeoverRequest,
    options: { workflowTaskId?: string | null } = {},
  ): Promise<DirectorTakeoverResponse> {
    const commandTaskId = options.workflowTaskId?.trim() || null;
    const takeoverState = await loadDirectorTakeoverState({
      novelId: input.novelId,
      autoExecutionPlan: input.autoExecutionPlan,
      getStoryMacroPlan: (targetNovelId) => this.deps.storyMacroService.getPlan(targetNovelId),
      getDirectorAssetSnapshot: (targetNovelId) => this.deps.getDirectorAssetSnapshot(targetNovelId),
      getVolumeWorkspace: (targetNovelId) => this.deps.volumeService.getVolumes(targetNovelId),
      findActiveAutoDirectorTask: async (targetNovelId) => {
        if (!commandTaskId) {
          return this.deps.workflowService.findActiveTaskByNovelAndLane(targetNovelId, "auto_director");
        }
        const rows = await this.deps.workflowService.listVisibleTasksByNovelAndLane(targetNovelId, "auto_director");
        return rows.find((row) => row.id !== commandTaskId && ["queued", "running", "waiting_approval"].includes(row.status)) ?? null;
      },
      findLatestAutoDirectorTask: async (targetNovelId) => {
        if (!commandTaskId) {
          return this.deps.workflowService.findLatestVisibleTaskByNovelId(targetNovelId, "auto_director");
        }
        const rows = await this.deps.workflowService.listVisibleTasksByNovelAndLane(targetNovelId, "auto_director");
        return rows.find((row) => row.id !== commandTaskId) ?? null;
      },
    });
    const takeoverStrategy = input.strategy ?? (input.startPhase ? "restart_current_step" : "continue_existing");
    if (takeoverState.hasActiveTask && takeoverStrategy !== "continue_existing") {
      throw new Error("当前已有自动导演任务在运行或等待审核，请先继续或取消当前任务。");
    }
    const takeoverValidation = validateAutoDirectorTakeoverRequest({
      source: "takeover",
      request: input,
      assets: {
        hasProjectSetup: true,
        hasStoryMacroPlan: takeoverState.snapshot.hasStoryMacroPlan,
        hasBookContract: takeoverState.snapshot.hasBookContract,
        characterCount: takeoverState.snapshot.characterCount,
        volumeCount: takeoverState.snapshot.volumeCount,
        hasVolumeStrategyPlan: takeoverState.snapshot.hasVolumeStrategyPlan,
        hasStructuredOutline: isTakeoverStructuredOutlineReadyForValidation(takeoverState.snapshot),
        plannedChapterCount: takeoverState.snapshot.plannedChapterCount,
        totalChapterCount: takeoverState.snapshot.chapterCount,
        volumeChapterRanges: takeoverState.snapshot.volumeChapterRanges,
        structuredOutlineChapterOrders: takeoverState.snapshot.structuredOutlineChapterOrders,
      },
    });
    if (!takeoverValidation.allowed) {
      throw new AppError(takeoverValidation.blockingReasons.join("；") || "当前接管请求需要先重新校验。", 409);
    }

    const takeoverDirectorInput = buildDirectorTakeoverInput({
      novel: takeoverState.novel,
      storyMacroPlan: takeoverState.storyMacroPlan,
      bookContract: takeoverState.bookContract,
      runMode: input.runMode,
    });
    const directorInput = applyDirectorRunModeContract(await this.deps.enrichDirectorStyleContext({
      ...takeoverDirectorInput,
      styleProfileId: input.styleProfileId ?? takeoverDirectorInput.styleProfileId,
      postGenerationStyleReviewEnabled: input.postGenerationStyleReviewEnabled ?? takeoverDirectorInput.postGenerationStyleReviewEnabled,
      autoExecutionPlan: input.autoExecutionPlan,
      autoApproval: input.autoApproval,
      provider: input.provider ?? takeoverDirectorInput.provider,
      model: input.model?.trim() || takeoverDirectorInput.model,
      temperature: typeof input.temperature === "number" ? input.temperature : takeoverDirectorInput.temperature,
    }));
    const isFullBookAutopilot = isFullBookAutopilotRunMode(directorInput.runMode);
    const runtimePolicyMode = isFullBookAutopilot ? "auto_safe_scope" : "run_until_gate";
    if (typeof input.postGenerationStyleReviewEnabled === "boolean") {
      await this.deps.novelService.updateNovel(input.novelId, {
        postGenerationStyleReviewEnabled: input.postGenerationStyleReviewEnabled,
      });
    }
    await this.deps.ensurePrimaryNovelStyleBinding(input.novelId, directorInput.styleProfileId);
    const takeoverWorkspaceAnalysis = await this.deps.directorRuntime.analyzeWorkspace({
      novelId: input.novelId,
    });
    const response = await startDirectorTakeoverExecution({
      request: input,
      takeoverState,
      directorInput,
      workflowService: this.deps.workflowService,
      autoExecutionRuntime: {
        prepareRequestedAutoExecution: (payload) => this.deps.autoExecutionRuntime.prepareRequestedAutoExecution(payload),
        runFromReady: (payload) => this.deps.directorRuntimeOrchestrator.runChapterExecutionNode(payload),
      },
      buildDirectorSeedPayload: (request, novelId, extra) => buildDirectorWorkflowSeedPayload(request, novelId, extra),
      scheduleBackgroundRun: (taskId, runner) => this.deps.scheduleBackgroundRun(taskId, async () => {
        await this.deps.directorRuntime.initializeRun({
          taskId,
          novelId: input.novelId,
          entrypoint: "takeover",
          policyMode: runtimePolicyMode,
          summary: "AI 自动导演接管已并入统一运行时。",
        });
        await this.deps.directorRuntime.recordWorkspaceAnalysis({
          taskId,
          analysis: takeoverWorkspaceAnalysis,
        });
        await runner();
      }),
      runDirectorPipeline: (payload) => this.deps.directorPipelineRuntime.runPipeline(payload),
      assertHighMemoryStartAllowed: (payload) => this.deps.assertHighMemoryStartAllowed(payload),
      createRewriteSnapshot: async ({ novelId, label }) => {
        const snapshot = await this.deps.novelService.createNovelSnapshot(novelId, "before_pipeline", label);
        return {
          snapshotId: snapshot.id,
          label: snapshot.label ?? label,
          restoreEntry: "version_history",
        };
      },
      recordRewriteSnapshotMilestone: ({ taskId, summary }) => this.deps.workflowService.recordRewriteSnapshotMilestone(taskId, {
        summary,
      }),
      workflowTaskId: commandTaskId,
      prepareRestartStep: async ({ plan, takeoverState: currentTakeoverState, directorInput: currentDirectorInput }) => {
        await resetDirectorTakeoverCurrentStep({
          novelId: input.novelId,
          plan,
          autoExecutionPlan: currentDirectorInput.autoExecutionPlan,
          takeoverState: currentTakeoverState,
          deps: {
            getVolumeWorkspace: (targetNovelId) => this.deps.volumeService.getVolumes(targetNovelId),
            updateVolumeWorkspace: (targetNovelId, payload) => this.deps.volumeService.updateVolumes(targetNovelId, payload),
            cancelPipelineJob: (jobId) => this.deps.novelService.cancelPipelineJob(jobId),
          },
        });
      },
      resetDownstreamState: async ({ plan, takeoverState: currentTakeoverState, directorInput: currentDirectorInput }) => {
        await resetDirectorTakeoverDownstreamState({
          novelId: input.novelId,
          plan,
          autoExecutionPlan: currentDirectorInput.autoExecutionPlan,
          takeoverState: currentTakeoverState,
          deps: {
            getVolumeWorkspace: (targetNovelId) => this.deps.volumeService.getVolumes(targetNovelId),
            updateVolumeWorkspace: (targetNovelId, payload) => this.deps.volumeService.updateVolumes(targetNovelId, payload),
            cancelPipelineJob: (jobId) => this.deps.novelService.cancelPipelineJob(jobId),
          },
        });
      },
      cancelReplacedRuns: async ({ replacementTaskId, directorInput: currentDirectorInput, takeoverState: currentTakeoverState }) => {
        await cancelContinueExistingReplacedRuns({
          novelId: input.novelId,
          replacementTaskId,
          autoExecutionPlan: currentDirectorInput.autoExecutionPlan,
          resolvedRange: currentTakeoverState.executableRange,
          getVolumeWorkspace: (targetNovelId) => this.deps.volumeService.getVolumes(targetNovelId),
          cancelPipelineJob: (jobId) => this.deps.novelService.cancelPipelineJob(jobId),
        });
      },
    });
    await this.deps.directorRuntime.initializeRun({
      taskId: response.workflowTaskId,
      novelId: input.novelId,
      entrypoint: "takeover",
      policyMode: runtimePolicyMode,
      summary: "AI 自动导演接管已并入统一运行时。",
    });
    await this.deps.directorRuntime.recordWorkspaceAnalysis({
      taskId: response.workflowTaskId,
      analysis: takeoverWorkspaceAnalysis,
    });
    return response;
  }
}
