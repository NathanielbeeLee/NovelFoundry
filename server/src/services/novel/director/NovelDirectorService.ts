import type {
  DirectorPolicyMode,
  DirectorRuntimeProjection,
  DirectorRuntimePolicySnapshot,
  DirectorRuntimeSnapshot,
  DirectorManualEditImpact,
  DirectorWorkspaceAnalysis,
} from "@novelfoundry/shared/types/directorRuntime";
import type {
  DirectorContinuationMode,
  DirectorCandidatePatchRequest,
  DirectorCandidatePatchResponse,
  DirectorCandidateTitleRefineRequest,
  DirectorCandidateTitleRefineResponse,
  DirectorCandidatesRequest,
  DirectorCandidatesResponse,
  DirectorConfirmApiResponse,
  DirectorConfirmRequest,
  DirectorLLMOptions,
  DirectorRefineResponse,
  DirectorRefinementRequest,
  DirectorTakeoverReadinessResponse,
  DirectorTakeoverRequest,
  DirectorTakeoverResponse,
  DirectorStepCalibrationRequest,
} from "@novelfoundry/shared/types/novelDirector";
import {
  normalizeDirectorAutoApprovalConfig,
  shouldAutoApproveDirectorApprovalPoint,
} from "@novelfoundry/shared/types/autoDirectorApproval";
import { recordAutoDirectorAutoApprovalFromTask } from "../../task/autoDirectorFollowUps/autoDirectorAutoApprovalAudit";
import { qualityDebtSettingsService } from "../../settings/QualityDebtSettingsService";
import { StyleBindingService } from "../../styleEngine/StyleBindingService";
import { StyleProfileService } from "../../styleEngine/StyleProfileService";
import { BookContractService } from "../BookContractService";
import { NovelContextService } from "../NovelContextService";
import { getSharedNovelServices } from "../application/sharedNovelServices";
import { CharacterPreparationService } from "../characterPrep/CharacterPreparationService";
import { CharacterDynamicsService } from "../dynamics/CharacterDynamicsService";
import { StoryMacroPlanService } from "../storyMacro/StoryMacroPlanService";
import { NovelVolumeService } from "../volume/NovelVolumeService";
import { NovelWorkflowService } from "../workflow/NovelWorkflowService";
import { NovelDirectorAutoExecutionRuntime } from "./automation/novelDirectorAutoExecutionRuntime";
import { NovelDirectorPipelineRuntime } from "./novelDirectorPipelineRuntime";
import { NovelDirectorCandidateStageService } from "./phases/novelDirectorCandidateStage";
import { NovelDirectorChapterTitleRepairRuntime } from "./phases/novelDirectorChapterTitleRepairRuntime";
import { loadPersistentDirectorRuntimeProjection } from "./projections/novelDirectorRuntimeProjection";
import { DirectorTakeoverReadService } from "./recovery/DirectorTakeoverReadService";
import { DirectorEventProjectionService } from "./runtime/DirectorEventProjectionService";
import { DirectorExecutionSupport } from "./runtime/DirectorExecutionSupport";
import { DirectorRuntimeService } from "./runtime/DirectorRuntimeService";
import { directorStateProposalResolutionService } from "./runtime/DirectorStateProposalResolutionService";
import { assertHighMemoryDirectorStartAllowed } from "./runtime/autoDirectorMemorySafety";
import { NovelDirectorCandidateRuntime } from "./runtime/novelDirectorCandidateRuntime";
import { NovelDirectorConfirmRuntime } from "./runtime/novelDirectorConfirmRuntime";
import { NovelDirectorContinueRuntime } from "./runtime/novelDirectorContinueRuntime";
import { buildDirectorWorkflowSeedPayload } from "./runtime/novelDirectorHelpers";
import { NovelDirectorRuntimeOrchestrator } from "./runtime/novelDirectorRuntimeOrchestrator";
import { DirectorTakeoverCoordinator } from "./runtime/takeover/application/DirectorTakeoverCoordinator";
import { directorBookTokenBudgetService } from "./runtime/usage";
import { DirectorStepCalibrationService } from "./workflowStepRuntime/DirectorStepCalibrationService";

export class NovelDirectorService {
  private readonly novelContextService = new NovelContextService();
  private readonly characterPreparationService = new CharacterPreparationService();
  private readonly storyMacroService = new StoryMacroPlanService();
  private readonly bookContractService = new BookContractService();
  private readonly novelService = getSharedNovelServices();
  private readonly characterDynamicsService = new CharacterDynamicsService();
  private readonly volumeService = new NovelVolumeService();
  private readonly workflowService = new NovelWorkflowService();
  private readonly directorRuntime = new DirectorRuntimeService();
  private readonly directorEventProjectionService = new DirectorEventProjectionService();
  private readonly styleProfileService = new StyleProfileService();
  private readonly styleBindingService = new StyleBindingService();
  private readonly candidateStageService = new NovelDirectorCandidateStageService(this.workflowService);
  private readonly executionSupport = new DirectorExecutionSupport({
    workflowService: this.workflowService,
    styleProfileService: this.styleProfileService,
    styleBindingService: this.styleBindingService,
  });
  private readonly autoExecutionRuntime = new NovelDirectorAutoExecutionRuntime({
    novelContextService: this.novelContextService,
    novelService: this.novelService,
    volumeWorkspaceService: this.volumeService,
    workflowService: this.workflowService,
    tokenBudgetService: directorBookTokenBudgetService,
    buildDirectorSeedPayload: (input, novelId, extra) => buildDirectorWorkflowSeedPayload(input, novelId, extra),
    shouldAutoContinueQualityRepair: async ({ request, qualityRepairRisk }) => (
      qualityRepairRisk.autoContinuable
      && shouldAutoApproveDirectorApprovalPoint(
        normalizeDirectorAutoApprovalConfig(request.autoApproval),
        "low_risk_quality_repair_continue",
      )
    ),
    recordAutoApproval: async ({ taskId, checkpointType, checkpointSummary }) => {
      await recordAutoDirectorAutoApprovalFromTask({
        taskId,
        checkpointType,
        checkpointSummary,
      });
    },
    replanNovel: (novelId, input) => this.novelService.replanNovel(novelId, input),
    resolveStateProposals: (input) => directorStateProposalResolutionService.resolvePendingProposals(input),
    autoConfirmPendingCandidates: (novelId) => this.characterDynamicsService.autoConfirmPendingCandidates(novelId),
    isPendingReviewAutoPromotionEnabled: () => qualityDebtSettingsService.isAutoPromotionEnabled(),
    autoPromotePendingReviewProposals: (input) => this.executionSupport.autoPromotePendingReviewProposals(input),
  });
  private readonly directorRuntimeOrchestrator = new NovelDirectorRuntimeOrchestrator({
    directorRuntime: this.directorRuntime,
    workflowService: this.workflowService,
    autoExecutionRuntime: this.autoExecutionRuntime,
  });
  private readonly candidateRuntime = new NovelDirectorCandidateRuntime({
    workflowService: this.workflowService,
    candidateStageService: this.candidateStageService,
    directorRuntime: this.directorRuntime,
    runtimeOrchestrator: this.directorRuntimeOrchestrator,
    scheduleBackgroundRun: (taskId, runner) => this.scheduleBackgroundRun(taskId, runner),
    withWorkflowTaskUsage: (workflowTaskId, runner) => this.executionSupport.withWorkflowTaskUsage(workflowTaskId, runner),
  });
  private readonly directorPipelineRuntime = new NovelDirectorPipelineRuntime({
    workflowService: this.workflowService,
    novelContextService: this.novelContextService,
    characterDynamicsService: this.characterDynamicsService,
    characterPreparationService: this.characterPreparationService,
    storyMacroService: this.storyMacroService,
    bookContractService: this.bookContractService,
    volumeService: this.volumeService,
    runtimeOrchestrator: this.directorRuntimeOrchestrator,
    buildDirectorSeedPayload: (directorInput, novelId, extra) => buildDirectorWorkflowSeedPayload(directorInput, novelId, extra),
    assertHighMemoryStartAllowed: (payload) => this.assertHighMemoryDirectorStartAllowed(payload),
  });
  private readonly confirmRuntime = new NovelDirectorConfirmRuntime({
    workflowService: this.workflowService,
    novelContextService: this.novelContextService,
    directorRuntime: this.directorRuntime,
    runtimeOrchestrator: this.directorRuntimeOrchestrator,
    pipelineRuntime: this.directorPipelineRuntime,
    buildDirectorSeedPayload: (directorInput, novelId, extra) => buildDirectorWorkflowSeedPayload(directorInput, novelId, extra),
    enrichDirectorStyleContext: (directorInput) => this.executionSupport.enrichDirectorStyleContext(directorInput),
    ensurePrimaryNovelStyleBinding: (novelId, styleProfileId) => this.executionSupport.ensurePrimaryNovelStyleBinding(novelId, styleProfileId),
    withWorkflowTaskUsage: (workflowTaskId, runner) => this.executionSupport.withWorkflowTaskUsage(workflowTaskId, runner),
    scheduleBackgroundRun: (taskId, runner) => this.scheduleBackgroundRun(taskId, runner),
  });
  private readonly chapterTitleRepairRuntime = new NovelDirectorChapterTitleRepairRuntime({
    workflowService: this.workflowService,
    volumeService: this.volumeService,
    buildDirectorSeedPayload: (directorInput, novelId, extra) => buildDirectorWorkflowSeedPayload(directorInput, novelId, extra),
    assertHighMemoryStartAllowed: (payload) => this.assertHighMemoryDirectorStartAllowed(payload),
    scheduleBackgroundRun: (taskId, runner) => this.scheduleBackgroundRun(taskId, runner),
  });
  private readonly continueRuntime = new NovelDirectorContinueRuntime({
    workflowService: this.workflowService,
    novelContextService: this.novelContextService,
    storyMacroService: this.storyMacroService,
    volumeService: this.volumeService,
    directorRuntime: this.directorRuntime,
    runtimeOrchestrator: this.directorRuntimeOrchestrator,
    candidateRuntime: this.candidateRuntime,
    autoExecutionRuntime: this.autoExecutionRuntime,
    pipelineRuntime: this.directorPipelineRuntime,
    replanNovel: (novelId, input) => this.novelService.replanNovel(novelId, input),
    continueCandidateStageTask: (taskId, payload) => this.continueCandidateStageTask(taskId, payload),
    resolveAssetFirstRecovery: (payload) => this.resolveAssetFirstRecovery(payload),
    runDirectorPipeline: (payload) => this.runDirectorPipeline(payload),
    buildDirectorSeedPayload: (directorInput, novelId, extra) => buildDirectorWorkflowSeedPayload(directorInput, novelId, extra),
    getDirectorAssetSnapshot: (novelId) => this.getDirectorAssetSnapshot(novelId),
    assertHighMemoryStartAllowed: (payload) => this.assertHighMemoryDirectorStartAllowed(payload),
    scheduleBackgroundRun: (taskId, runner) => this.scheduleBackgroundRun(taskId, runner),
  });
  private readonly takeoverCoordinator = new DirectorTakeoverCoordinator({
    storyMacroService: this.storyMacroService,
    volumeService: this.volumeService,
    workflowService: this.workflowService,
    novelService: this.novelService,
    directorRuntime: this.directorRuntime,
    autoExecutionRuntime: this.autoExecutionRuntime,
    directorRuntimeOrchestrator: this.directorRuntimeOrchestrator,
    directorPipelineRuntime: this.directorPipelineRuntime,
    getDirectorAssetSnapshot: (novelId) => this.getDirectorAssetSnapshot(novelId),
    enrichDirectorStyleContext: (input) => this.executionSupport.enrichDirectorStyleContext(input),
    ensurePrimaryNovelStyleBinding: (novelId, styleProfileId) => this.executionSupport.ensurePrimaryNovelStyleBinding(novelId, styleProfileId),
    scheduleBackgroundRun: (taskId, runner) => this.scheduleBackgroundRun(taskId, runner),
    assertHighMemoryStartAllowed: (payload) => this.assertHighMemoryDirectorStartAllowed(payload),
  });

  constructor(_options?: Record<string, never>) {}

  private async assertHighMemoryDirectorStartAllowed(input: {
    taskId: string;
    novelId: string;
    stage: "structured_outline";
    itemKey: "beat_sheet" | "chapter_list" | "chapter_detail_bundle" | "chapter_sync";
    volumeId?: string | null;
    chapterId?: string | null;
    scope?: string | null;
    batchAlreadyStartedCount?: number;
  }): Promise<void> {
    await assertHighMemoryDirectorStartAllowed(this.workflowService, input);
  }

  private scheduleBackgroundRun(taskId: string, runner: () => Promise<void>) {
    this.executionSupport.scheduleBackgroundRun(taskId, runner);
  }

  private async getDirectorAssetSnapshot(novelId: string) {
    return new DirectorTakeoverReadService(this.novelContextService, this.volumeService).getAssetSnapshot(novelId);
  }

  async continueTask(taskId: string, input?: {
    continuationMode?: DirectorContinuationMode;
    batchAlreadyStartedCount?: number;
    forceResume?: boolean;
    acceptManualChanges?: boolean;
  }): Promise<void> {
    return this.continueRuntime.continueTask(taskId, input);
  }

  async executeContinueTask(taskId: string, input?: {
    continuationMode?: DirectorContinuationMode;
    batchAlreadyStartedCount?: number;
    forceResume?: boolean;
    acceptManualChanges?: boolean;
  }): Promise<void> {
    return this.continueRuntime.continueTask(taskId, input);
  }

  async continueCandidateStageTask(
    taskId: string,
    input: Parameters<NovelDirectorCandidateRuntime["continueTask"]>[1],
  ): Promise<boolean> {
    return this.candidateRuntime.continueTask(taskId, input);
  }

  async resolveAssetFirstRecovery(
    input: Parameters<NovelDirectorContinueRuntime["resolveAssetFirstRecovery"]>[0],
  ): ReturnType<NovelDirectorContinueRuntime["resolveAssetFirstRecovery"]> {
    return this.continueRuntime.resolveAssetFirstRecoveryFromAvailableAssets(input);
  }

  async runDirectorPipeline(
    input: Parameters<NovelDirectorPipelineRuntime["runPipeline"]>[0],
  ): ReturnType<NovelDirectorPipelineRuntime["runPipeline"]> {
    return this.directorPipelineRuntime.runPipeline(input);
  }

  async repairChapterTitles(taskId: string, input?: {
    volumeId?: string | null;
  }): Promise<void> {
    return this.chapterTitleRepairRuntime.repairChapterTitles(taskId, input);
  }

  async executeChapterTitleRepair(taskId: string, input?: {
    volumeId?: string | null;
  }): Promise<void> {
    return this.chapterTitleRepairRuntime.repairChapterTitles(taskId, input);
  }

  async getTakeoverReadiness(novelId: string): Promise<DirectorTakeoverReadinessResponse> {
    return this.takeoverCoordinator.getTakeoverReadiness(novelId);
  }

  async analyzeRuntimeWorkspace(novelId: string, input?: {
    workflowTaskId?: string | null;
    includeAiInterpretation?: boolean;
    llm?: DirectorLLMOptions;
  }): Promise<DirectorWorkspaceAnalysis> {
    return this.directorRuntime.analyzeWorkspace({
      novelId,
      workflowTaskId: input?.workflowTaskId,
      includeAiInterpretation: input?.includeAiInterpretation,
      llm: input?.llm,
    });
  }

  async evaluateManualEditImpact(novelId: string, input?: {
    workflowTaskId?: string | null;
    chapterId?: string | null;
    includeAiInterpretation?: boolean;
    llm?: DirectorLLMOptions;
  }): Promise<DirectorManualEditImpact> {
    return this.directorRuntime.evaluateManualEditImpact({
      novelId,
      workflowTaskId: input?.workflowTaskId,
      chapterId: input?.chapterId,
      includeAiInterpretation: input?.includeAiInterpretation,
      llm: input?.llm,
    });
  }

  async calibrateStep(taskId: string, input: DirectorStepCalibrationRequest): Promise<unknown> {
    return new DirectorStepCalibrationService(this.workflowService, this.novelService, this.directorRuntimeOrchestrator).calibrate(taskId, input);
  }

  async getRuntimeSnapshot(taskId: string): Promise<DirectorRuntimeSnapshot | null> {
    return this.directorRuntime.getSnapshot(taskId);
  }

  buildRuntimeProjection(snapshot: DirectorRuntimeSnapshot | null): DirectorRuntimeProjection | null {
    return this.directorEventProjectionService.buildSnapshotProjection(snapshot);
  }

  async getRuntimeProjection(taskId: string): Promise<DirectorRuntimeProjection | null> {
    const persistentProjection = await loadPersistentDirectorRuntimeProjection(
      taskId,
      this.directorEventProjectionService,
    );
    if (persistentProjection) {
      return persistentProjection;
    }
    return this.buildRuntimeProjection(await this.getRuntimeSnapshot(taskId));
  }

  async updateRuntimePolicy(taskId: string, input: {
    mode: DirectorPolicyMode;
    patch?: Partial<Omit<DirectorRuntimePolicySnapshot, "mode" | "updatedAt">>;
  }): Promise<DirectorRuntimeSnapshot | null> {
    return this.directorRuntime.updatePolicy({
      taskId,
      mode: input.mode,
      patch: input.patch,
    });
  }

  async startTakeover(input: DirectorTakeoverRequest, options: {
    workflowTaskId?: string | null;
  } = {}): Promise<DirectorTakeoverResponse> {
    return this.takeoverCoordinator.startTakeover(input, options);
  }

  async generateCandidates(input: DirectorCandidatesRequest): Promise<DirectorCandidatesResponse> {
    return this.candidateRuntime.runWithFailureHandling(
      input.workflowTaskId,
      async () => this.candidateStageService.generateCandidates(await this.executionSupport.enrichDirectorStyleContext(input)),
      "candidate_generation",
    );
  }

  async refineCandidates(input: DirectorRefinementRequest): Promise<DirectorRefineResponse> {
    return this.candidateRuntime.runWithFailureHandling(
      input.workflowTaskId,
      async () => this.candidateStageService.refineCandidates(await this.executionSupport.enrichDirectorStyleContext(input)),
      "candidate_refine",
    );
  }

  async patchCandidate(input: DirectorCandidatePatchRequest): Promise<DirectorCandidatePatchResponse> {
    return this.candidateRuntime.runWithFailureHandling(
      input.workflowTaskId,
      async () => this.candidateStageService.patchCandidate(await this.executionSupport.enrichDirectorStyleContext(input)),
      "candidate_patch",
    );
  }

  async refineCandidateTitleOptions(
    input: DirectorCandidateTitleRefineRequest,
  ): Promise<DirectorCandidateTitleRefineResponse> {
    return this.candidateRuntime.runWithFailureHandling(
      input.workflowTaskId,
      async () => this.candidateStageService.refineCandidateTitleOptions(await this.executionSupport.enrichDirectorStyleContext(input)),
      "candidate_title_refine",
    );
  }

  async confirmCandidate(input: DirectorConfirmRequest): Promise<DirectorConfirmApiResponse> {
    return this.confirmRuntime.confirmCandidate(input);
  }
}
