import { buildStyleIntentSummary } from "@novelfoundry/shared/types/styleEngine";
import { prisma } from "../../../../db/prisma";
import {
  runWithLlmUsageTracking,
  type LlmUsageTrackingContext,
} from "../../../../llm/usageTracking";
import { AppError } from "../../../../middleware/errorHandler";
import { scheduleExecutionWork } from "../../../../platform/db";
import { qualityDebtSettingsService } from "../../../settings/QualityDebtSettingsService";
import { StyleBindingService } from "../../../styleEngine/StyleBindingService";
import { StyleProfileService } from "../../../styleEngine/StyleProfileService";
import { pendingReviewAutoPromotionService } from "../../state/PendingReviewAutoPromotionService";
import type { NovelWorkflowService } from "../../workflow/NovelWorkflowService";
import { releaseHighMemoryDirectorReservations } from "./autoDirectorMemorySafety";
import { isDirectorRuntimeGateError } from "./novelDirectorRuntimeOrchestrator";

export function isWorkflowTaskCancelledError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    error instanceof AppError
    && error.statusCode === 409
    && error.message === "WORKFLOW_TASK_CANCELLED"
  )
    || message === "WORKFLOW_TASK_CANCELLED"
    || message.includes("当前自动导演任务已取消")
    || message.includes("This operation was aborted");
}

export interface DirectorExecutionSupportDeps {
  workflowService: Pick<NovelWorkflowService, "markTaskFailed">;
  styleProfileService: Pick<StyleProfileService, "getProfileById">;
  styleBindingService: Pick<StyleBindingService, "listBindings" | "createBinding">;
}

export class DirectorExecutionSupport {
  constructor(private readonly deps: DirectorExecutionSupportDeps) {}

  async autoPromotePendingReviewProposals(input: {
    novelId: string;
    taskId: string;
  }): Promise<void> {
    const settings = await qualityDebtSettingsService.getAutoPromotionSettings();
    if (!settings.enabled || !settings.baselineAt) {
      return;
    }
    await pendingReviewAutoPromotionService.apply(input.novelId, {
      since: settings.baselineAt,
      dryRun: false,
      taskId: input.taskId,
    });
  }

  scheduleBackgroundRun(taskId: string, runner: () => Promise<void>): void {
    if (scheduleExecutionWork(() => this.runScheduledBackgroundRun(taskId, runner))) return;
    setImmediate(() => {
      void this.runScheduledBackgroundRun(taskId, runner);
    });
  }

  async runScheduledBackgroundRun(taskId: string, runner: () => Promise<void>): Promise<void> {
    try {
      await runWithLlmUsageTracking(
        await this.buildDirectorUsageContext(taskId),
        runner,
      );
    } catch (error) {
      if (isWorkflowTaskCancelledError(error) || isDirectorRuntimeGateError(error)) {
        return;
      }
      const message = error instanceof Error ? error.message : "自动导演后台任务执行失败。";
      await this.deps.workflowService.markTaskFailed(taskId, message);
      console.error(`[director.background] task failed taskId=${taskId}`, error);
    } finally {
      await releaseHighMemoryDirectorReservations(taskId);
    }
  }

  withWorkflowTaskUsage<T>(workflowTaskId: string | null | undefined, runner: () => Promise<T>): Promise<T> {
    const normalizedTaskId = workflowTaskId?.trim();
    if (!normalizedTaskId) {
      return runner();
    }
    return this.buildDirectorUsageContext(normalizedTaskId)
      .then((context) => runWithLlmUsageTracking(context, runner));
  }

  async buildDirectorUsageContext(taskId: string): Promise<LlmUsageTrackingContext> {
    const normalizedTaskId = taskId.trim();
    const task = normalizedTaskId
      ? await prisma.novelWorkflowTask.findUnique({
        where: { id: normalizedTaskId },
        select: {
          novelId: true,
          directorRun: {
            select: { id: true },
          },
        },
      }).catch(() => null)
      : null;
    return {
      workflowTaskId: normalizedTaskId || null,
      directorTelemetry: true,
      novelId: task?.novelId ?? null,
      directorRunId: task?.directorRun?.id ?? (normalizedTaskId || null),
    };
  }

  async enrichDirectorStyleContext<T extends { styleProfileId?: string; styleTone?: string; styleIntentSummary?: unknown }>(
    input: T,
  ): Promise<T> {
    const styleProfileId = input.styleProfileId?.trim() || undefined;
    let styleProfile = null;
    if (styleProfileId) {
      styleProfile = await this.deps.styleProfileService.getProfileById(styleProfileId);
      if (!styleProfile) {
        throw new Error("所选写法资产不存在。");
      }
    }

    const styleIntentSummary = buildStyleIntentSummary({
      styleProfile,
      styleTone: input.styleTone,
    });
    return {
      ...input,
      styleProfileId,
      styleIntentSummary: styleIntentSummary ?? undefined,
    };
  }

  async ensurePrimaryNovelStyleBinding(novelId: string, styleProfileId: string | null | undefined): Promise<void> {
    const normalizedProfileId = styleProfileId?.trim();
    if (!normalizedProfileId) {
      return;
    }
    const existingBindings = await this.deps.styleBindingService.listBindings({
      targetType: "novel",
      targetId: novelId,
    });
    if (existingBindings.some((binding) => binding.styleProfileId === normalizedProfileId)) {
      return;
    }
    const nextPriority = Math.max(1, ...existingBindings.map((binding) => binding.priority)) + 1;
    await this.deps.styleBindingService.createBinding({
      styleProfileId: normalizedProfileId,
      targetType: "novel",
      targetId: novelId,
      priority: nextPriority,
      weight: 1,
      enabled: true,
    });
  }
}
