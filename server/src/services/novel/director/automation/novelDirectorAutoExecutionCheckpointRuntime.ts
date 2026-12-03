import type {
  DirectorAutoExecutionState,
  DirectorConfirmRequest,
  DirectorQualityRepairRisk,
} from "@novelfoundry/shared/types/novelDirector";
import { isDirectorAutoExecutionRunMode, isFullBookAutopilotRunMode } from "@novelfoundry/shared/types/novelDirector";
import type { PipelineJobStatus } from "@novelfoundry/shared/types/novel";
import type { NovelWorkflowCheckpoint } from "@novelfoundry/shared/types/novelWorkflow";
import { buildNovelEditResumeTarget } from "../../workflow/novelWorkflow.shared";
import {
  buildDirectorAutoExecutionCompletedLabel,
  buildDirectorAutoExecutionCompletedSummary,
  buildDirectorAutoExecutionDeferredQualityState,
  buildDirectorAutoExecutionPausedLabel,
  buildDirectorAutoExecutionPausedSummary,
  buildDirectorAutoExecutionScopeLabelFromState,
  type DirectorAutoExecutionChapterRef,
  type DirectorAutoExecutionRange,
} from "./novelDirectorAutoExecution";
import { buildDirectorSessionState } from "../runtime/novelDirectorHelpers";
import { parsePipelinePayload } from "../../pipelineJobState";
import { buildDirectorQualityRepairRisk } from "../phases/novelDirectorQualityRepairRisk";

export type AutoExecutionResumeStage = "chapter" | "pipeline";

export interface AutoExecutionWorkflowCheckpointPort {
  bootstrapTask(input: {
    workflowTaskId: string;
    novelId: string;
    lane: "auto_director";
    title: string;
    seedPayload?: Record<string, unknown>;
  }): Promise<unknown>;
  recordCheckpoint(taskId: string, input: {
    stage: "chapter_execution" | "quality_repair";
    checkpointType: "workflow_completed" | "chapter_batch_ready" | "replan_required";
    checkpointSummary: string;
    itemLabel: string;
    progress?: number;
    chapterId?: string | null;
    seedPayload?: Record<string, unknown>;
  }): Promise<unknown>;
}

export interface AutoExecutionCheckpointRuntimeDeps {
  workflowService: AutoExecutionWorkflowCheckpointPort;
  buildDirectorSeedPayload: (
    input: DirectorConfirmRequest,
    novelId: string,
    extra?: Record<string, unknown>,
  ) => Record<string, unknown>;
  shouldAutoContinueQualityRepair?: (input: {
    request: DirectorConfirmRequest;
    qualityRepairRisk: DirectorQualityRepairRisk;
    remainingChapterCount: number;
  }) => Promise<boolean> | boolean;
  recordAutoApproval?: (input: {
    taskId: string;
    checkpointType: NovelWorkflowCheckpoint;
    qualityRepairRisk: DirectorQualityRepairRisk;
    checkpointSummary?: string | null;
  }) => Promise<unknown>;
}

export interface AutoExecutionCheckpointBaseInput {
  taskId: string;
  novelId: string;
  request: DirectorConfirmRequest;
  range: DirectorAutoExecutionRange;
  autoExecution: DirectorAutoExecutionState;
}

export async function syncAutoExecutionTaskState(
  deps: AutoExecutionCheckpointRuntimeDeps,
  input: AutoExecutionCheckpointBaseInput & {
    isBackgroundRunning: boolean;
    resumeStage?: AutoExecutionResumeStage;
  },
): Promise<void> {
  const directorSession = buildDirectorSessionState({
    runMode: input.request.runMode,
    phase: "chapter_execution",
    isBackgroundRunning: input.isBackgroundRunning,
  });
  const resumeTarget = buildNovelEditResumeTarget({
    novelId: input.novelId,
    taskId: input.taskId,
    stage: input.resumeStage ?? "pipeline",
    chapterId: input.autoExecution.nextChapterId ?? input.range.firstChapterId,
  });
  await deps.workflowService.bootstrapTask({
    workflowTaskId: input.taskId,
    novelId: input.novelId,
    lane: "auto_director",
    title: input.request.candidate.workingTitle,
    seedPayload: deps.buildDirectorSeedPayload(input.request, input.novelId, {
      directorSession,
      resumeTarget,
      autoExecution: input.autoExecution,
    }),
  });
}

export async function recordCompletedCheckpoint(
  deps: AutoExecutionCheckpointRuntimeDeps,
  input: AutoExecutionCheckpointBaseInput & {
    pipelineJobId?: string | null;
    pipelineStatus?: PipelineJobStatus | null;
  },
): Promise<void> {
  const completedState = {
    ...input.autoExecution,
    circuitBreaker: null,
    pipelineJobId: input.pipelineJobId ?? input.autoExecution.pipelineJobId ?? null,
    pipelineStatus: input.pipelineStatus ?? input.autoExecution.pipelineStatus ?? null,
  };
  const scopeLabel = buildDirectorAutoExecutionScopeLabelFromState(completedState, input.range.totalChapterCount);
  const lockedOrders = completedState.lockedChapterOrders ?? [];
  const lockSummary = lockedOrders.length ? `保留第 ${lockedOrders.join("、")} 章的锁定定稿。` : "";
  if (completedState.volumeChapterListComplete === false) {
    await deps.workflowService.recordCheckpoint(input.taskId, {
      stage: "quality_repair",
      checkpointType: "chapter_batch_ready",
      checkpointSummary: `《${input.request.candidate.workingTitle.trim() || input.request.title?.trim() || "当前项目"}》已完成${scopeLabel}正文。继续后会补齐下一段章节规划并进入后续写作。${lockSummary}`,
      itemLabel: `${scopeLabel}正文已完成，等待续拆下一段`,
      progress: 0.98,
      chapterId: completedState.firstChapterId ?? input.range.firstChapterId,
      seedPayload: deps.buildDirectorSeedPayload(input.request, input.novelId, {
        directorSession: buildDirectorSessionState({
          runMode: input.request.runMode,
          phase: "structured_outline",
          isBackgroundRunning: false,
        }),
        resumeTarget: buildNovelEditResumeTarget({
          novelId: input.novelId,
          taskId: input.taskId,
          stage: "structured",
          chapterId: completedState.firstChapterId ?? input.range.firstChapterId,
        }),
        autoExecution: completedState,
      }),
    });
    return;
  }
  await deps.workflowService.recordCheckpoint(input.taskId, {
    stage: "quality_repair",
    checkpointType: "workflow_completed",
    checkpointSummary: buildDirectorAutoExecutionCompletedSummary({
      title: input.request.candidate.workingTitle.trim() || input.request.title?.trim() || "当前项目",
      scopeLabel,
      autoReview: completedState.autoReview,
      autoRepair: completedState.autoRepair,
    }) + lockSummary,
    itemLabel: buildDirectorAutoExecutionCompletedLabel(scopeLabel),
    progress: 1,
    chapterId: completedState.firstChapterId ?? input.range.firstChapterId,
    seedPayload: deps.buildDirectorSeedPayload(input.request, input.novelId, {
      directorSession: buildDirectorSessionState({
        runMode: input.request.runMode,
        phase: "chapter_execution",
        isBackgroundRunning: false,
      }),
      resumeTarget: buildNovelEditResumeTarget({
        novelId: input.novelId,
        taskId: input.taskId,
        stage: "pipeline",
        chapterId: completedState.firstChapterId ?? input.range.firstChapterId,
      }),
      autoExecution: completedState,
    }),
  });
}

export async function recordQualityRepairCheckpoint(
  deps: AutoExecutionCheckpointRuntimeDeps,
  input: AutoExecutionCheckpointBaseInput & {
    pipelineJobId: string;
    pipelineStatus: PipelineJobStatus;
    checkpointType: "chapter_batch_ready" | "replan_required";
    pauseMessage: string;
    qualityRepairRisk: DirectorQualityRepairRisk;
  },
): Promise<DirectorAutoExecutionState> {
  const checkpointState = {
    ...input.autoExecution,
    pipelineJobId: input.pipelineJobId,
    pipelineStatus: input.pipelineStatus,
    qualityRepairRisk: input.qualityRepairRisk,
  };
  const scopeLabel = buildDirectorAutoExecutionScopeLabelFromState(checkpointState, input.range.totalChapterCount);
  await deps.workflowService.recordCheckpoint(input.taskId, {
    stage: "quality_repair",
    checkpointType: input.checkpointType,
    itemLabel: input.checkpointType === "replan_required"
      ? `${scopeLabel}等待处理重规划建议`
      : buildDirectorAutoExecutionPausedLabel(checkpointState),
    checkpointSummary: buildDirectorAutoExecutionPausedSummary({
      scopeLabel,
      remainingChapterCount: checkpointState.remainingChapterCount ?? 0,
      nextChapterOrder: checkpointState.nextChapterOrder ?? null,
      failureMessage: input.pauseMessage,
    }),
    chapterId: checkpointState.nextChapterId ?? input.range.firstChapterId,
    progress: 0.98,
    seedPayload: deps.buildDirectorSeedPayload(input.request, input.novelId, {
      directorSession: buildDirectorSessionState({
        runMode: input.request.runMode,
        phase: "chapter_execution",
        isBackgroundRunning: false,
      }),
      resumeTarget: buildNovelEditResumeTarget({
        novelId: input.novelId,
        taskId: input.taskId,
        stage: "pipeline",
        chapterId: checkpointState.nextChapterId ?? input.range.firstChapterId,
      }),
      autoExecution: checkpointState,
    }),
  });
  return checkpointState;
}

export async function resolveQualityRepairNoticeAction(
  deps: AutoExecutionCheckpointRuntimeDeps,
  input: AutoExecutionCheckpointBaseInput & {
    pipelineJobId: string;
    pipelineStatus: PipelineJobStatus;
    noticeCode?: string | null;
    noticeSummary: string;
    payload?: string | null;
    approveAutoExecutionScope?: boolean;
    skipCurrentQualityRepair?: boolean;
    /** True only for the replan notice the author explicitly chose to skip. */
    skipCurrentReplan?: boolean;
    qualityIssueChapter?: DirectorAutoExecutionChapterRef | null;
  },
): Promise<{
  action: "auto_continue" | "pause";
  checkpointType: "chapter_batch_ready" | "replan_required";
  checkpointState: DirectorAutoExecutionState;
  qualityRepairRisk: DirectorQualityRepairRisk;
}> {
  const qualityRepairRisk = buildDirectorQualityRepairRisk({
    noticeCode: input.noticeCode,
    noticeSummary: input.noticeSummary,
    payload: input.payload,
    remainingChapterCount: input.autoExecution.remainingChapterCount ?? 0,
    totalChapterCount: input.range.totalChapterCount,
  });
  const checkpointType = qualityRepairRisk.riskLevel === "replan"
    ? "replan_required"
    : "chapter_batch_ready";
  const checkpointState = {
    ...input.autoExecution,
    pipelineJobId: input.pipelineJobId,
    pipelineStatus: input.pipelineStatus,
    qualityRepairRisk,
  };
  const remainingChapterCount = checkpointState.remainingChapterCount ?? 0;
  const isAiDriverExecution = isDirectorAutoExecutionRunMode(input.request.runMode);
  const isFullBookAutopilot = isFullBookAutopilotRunMode(input.request.runMode);
  const hasQualityAlertDetails = (parsePipelinePayload(input.payload).qualityAlertDetails?.length ?? 0) > 0;
  const shouldNotifyAndContinueAiDriverQualityNotice = checkpointType === "chapter_batch_ready"
    && qualityRepairRisk.autoContinuable
    && isAiDriverExecution
    && hasQualityAlertDetails;
  const canSkipCurrentQualityRepair = Boolean(
    input.skipCurrentQualityRepair
    && isAiDriverExecution
    && (
      checkpointType === "chapter_batch_ready"
      || (checkpointType === "replan_required" && input.skipCurrentReplan)
    ),
  );
  const canContinueAfterExplicitApproval = Boolean(
    input.approveAutoExecutionScope
    && checkpointType === "chapter_batch_ready"
    && remainingChapterCount > 0
    && isAiDriverExecution,
  );
  const canAutoContinueByPolicy = checkpointType === "chapter_batch_ready"
    && remainingChapterCount > 0
    && (
      isFullBookAutopilot
      || shouldNotifyAndContinueAiDriverQualityNotice
      || await deps.shouldAutoContinueQualityRepair?.({
        request: input.request,
        qualityRepairRisk,
        remainingChapterCount,
      })
    );

  if (canAutoContinueByPolicy || shouldNotifyAndContinueAiDriverQualityNotice) {
    await deps.recordAutoApproval?.({
      taskId: input.taskId,
      checkpointType,
      qualityRepairRisk,
      checkpointSummary: input.noticeSummary,
    });
  }

  if (canContinueAfterExplicitApproval || canAutoContinueByPolicy) {
    return {
      action: "auto_continue",
      checkpointType,
      checkpointState,
      qualityRepairRisk,
    };
  }

  if (canSkipCurrentQualityRepair) {
    return {
      action: "auto_continue",
      checkpointType,
      checkpointState: buildDirectorAutoExecutionDeferredQualityState({
        state: checkpointState,
        reason: input.noticeSummary,
        source: "review_skip",
        chapter: input.qualityIssueChapter ?? null,
      }),
      qualityRepairRisk,
    };
  }

  if (shouldNotifyAndContinueAiDriverQualityNotice) {
    return {
      action: "auto_continue",
      checkpointType,
      checkpointState,
      qualityRepairRisk,
    };
  }

  return {
    action: "pause",
    checkpointType,
    checkpointState,
    qualityRepairRisk,
  };
}
