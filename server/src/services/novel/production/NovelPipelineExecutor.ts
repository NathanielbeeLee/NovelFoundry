import { withPolishRevision } from "../../../modules/novel/quality/application/polish";
import { buildSkipCompletedChapterWhere, ensurePipelineRoute, isChapterCompletedForSkip } from "./planning";
import { executeChapterWithRetryBudget, runUnlessChapterLocked } from "./execution";
import { prisma } from "../../../db/prisma";
import { novelEventBus } from "../../../events/EventBus";
import { runWithLlmUsageTracking } from "../../../llm/usageTracking";
import { ChapterPlanJITService } from "../planning/ChapterPlanJITService";
import { ChapterRouteWindowService } from "../planning/ChapterRouteWindowService";
import { NovelVolumeService } from "../volume/NovelVolumeService";
import { ChapterRuntimeCoordinator } from "../runtime/ChapterRuntimeCoordinator";
import { isChapterEmptyContentError } from "../runtime/chapterEmptyContentError";
import {
  logPipelineError,
  logPipelineInfo,
  logPipelineWarn,
  type PipelinePayload,
  type PipelineRunOptions,
} from "../novelCoreShared";
import { createQualityReport } from "../novelCoreReviewService";
import { chapterQualityLoopService } from "../quality/ChapterQualityLoopService";
import {
  buildPipelineCurrentItemLabel,
  buildPipelineStageProgress,
  parsePipelinePayload as parsePipelineJobPayload,
  stringifyPipelinePayload as stringifyPipelineJobPayload,
  type PipelineActiveStage,
} from "../pipelineJobState";

const PIPELINE_HEARTBEAT_INTERVAL_MS = 15000;
function clampPipelineMaxRetries(value: number | null | undefined): number {
  return Math.max(0, Math.min(value ?? 1, 1));
}

function buildEmptyChapterDetail(chapter: { order: number; title: string }): string {
  return `第${chapter.order}章「${chapter.title}」正文生成失败：模型连续未返回可保存正文，已暂停继续。`;
}

async function consumeProfessionalHandoffAtChapterBoundary(
  workflowTaskId: string | null | undefined,
  novelId: string,
): Promise<boolean> {
  if (!workflowTaskId) return false;
  const task = await prisma.novelWorkflowTask.findUnique({
    where: { id: workflowTaskId },
    select: { seedPayloadJson: true },
  });
  if (!task?.seedPayloadJson) return false;
  let seed: Record<string, unknown>;
  try {
    seed = JSON.parse(task.seedPayloadJson) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (seed.pendingProductionExperience !== "professional") return false;
  const directorInput = seed.directorInput && typeof seed.directorInput === "object"
    ? { ...(seed.directorInput as Record<string, unknown>), runMode: "auto_to_ready", autoExecutionPlan: undefined }
    : seed.directorInput;
  const nextSeed = {
    ...seed,
    productionExperience: "professional",
    pendingProductionExperience: undefined,
    runMode: "auto_to_ready",
    autoExecutionPlan: undefined,
    directorInput,
  };
  await prisma.$transaction([
    prisma.novel.update({
      where: { id: novelId },
      data: { creationExperience: "professional" },
    }),
    prisma.novelWorkflowTask.update({
      where: { id: workflowTaskId },
      data: {
        seedPayloadJson: JSON.stringify(nextSeed),
        status: "succeeded",
        progress: 1,
        currentStage: "chapter_execution",
        currentItemKey: "professional_production_handoff",
        currentItemLabel: "已暂停并交接精细创作",
        checkpointType: "workflow_completed",
        checkpointSummary: "当前章节已安全保存，后续自动章节已停止。",
        pendingManualRecovery: false,
        finishedAt: new Date(),
      },
    }),
  ]);
  return true;
}

export class NovelPipelineExecutor {
  constructor(private readonly chapterRuntimeCoordinator = new ChapterRuntimeCoordinator()) {}

  private async ensurePipelineNotCancelled(jobId: string): Promise<void> {
    const job = await prisma.generationJob.findUnique({
      where: { id: jobId },
      select: { status: true, cancelRequestedAt: true, finishedAt: true },
    });
    if (!job || job.status === "cancelled" || job.cancelRequestedAt || job.finishedAt) {
      throw new Error("PIPELINE_CANCELLED");
    }
  }

  private async transitionActiveJobStatus(
    jobId: string,
    data: {
      status: "running" | "succeeded" | "failed";
      pendingManualRecovery?: boolean;
      startedAt?: Date | null;
      heartbeatAt?: Date | null;
      currentStage?: string | null;
      currentItemKey?: string | null;
      currentItemLabel?: string | null;
      cancelRequestedAt?: Date | null;
      error?: string | null;
      finishedAt?: Date | null;
      payload?: string | null;
    },
    allowedFromStatuses: Array<"queued" | "running"> = ["queued", "running"],
  ): Promise<boolean> {
    const updated = await prisma.generationJob.updateMany({
      where: {
        id: jobId,
        status: { in: allowedFromStatuses },
        cancelRequestedAt: null,
        finishedAt: null,
      },
      data,
    });
    return updated.count === 1;
  }

  private async updateJobSafe(jobId: string, data: {
    status?: "queued" | "running" | "succeeded" | "failed" | "cancelled";
    progress?: number;
    completedCount?: number;
    totalCount?: number;
    endOrder?: number;
    retryCount?: number;
    pendingManualRecovery?: boolean;
    heartbeatAt?: Date | null;
    currentStage?: string | null;
    currentItemKey?: string | null;
    currentItemLabel?: string | null;
    cancelRequestedAt?: Date | null;
    error?: string | null;
    startedAt?: Date | null;
    finishedAt?: Date | null;
    payload?: string | null;
  }) {
    try {
      await prisma.generationJob.update({ where: { id: jobId }, data });
    } catch (error) {
      // Heartbeats are telemetry; durable status/progress/payload are recovery facts.
      if (data.status || data.payload || data.completedCount !== undefined || data.retryCount !== undefined) throw error;
      logPipelineWarn("任务心跳更新失败", { jobId, error: String(error) });
    }
  }

  private stringifyPipelinePayload(input: PipelinePayload) {
    return stringifyPipelineJobPayload(input);
  }

  private parsePipelinePayload(payload: string | null | undefined) {
    return parsePipelineJobPayload(payload);
  }

  async execute(jobId: string, novelId: string, options: PipelineRunOptions) {
    const existingJob = await prisma.generationJob.findUnique({
      where: { id: jobId },
      select: {
        startedAt: true,
        completedCount: true,
        totalCount: true,
        retryCount: true,
        payload: true,
      },
    });
    const persistedPayload = this.parsePipelinePayload(existingJob?.payload);
    const maxRetries = clampPipelineMaxRetries(persistedPayload.maxRetries ?? options.maxRetries);
    const qualityThreshold = persistedPayload.qualityThreshold ?? options.qualityThreshold ?? 75;
    const skippedLockedChapterOrders = persistedPayload.skippedLockedChapterOrders ?? [];
    const runtimePayload: PipelinePayload = {
      provider: persistedPayload.provider ?? options.provider ?? "deepseek",
      model: persistedPayload.model ?? options.model ?? "",
      temperature: persistedPayload.temperature ?? options.temperature ?? 0.8,
      controlPolicy: persistedPayload.controlPolicy ?? options.controlPolicy,
      workflowTaskId: persistedPayload.workflowTaskId ?? options.workflowTaskId,
      taskStyleProfileId: persistedPayload.taskStyleProfileId ?? options.taskStyleProfileId,
      maxRetries: clampPipelineMaxRetries(persistedPayload.maxRetries ?? options.maxRetries),
      runMode: persistedPayload.runMode ?? options.runMode ?? "fast",
      autoReview: persistedPayload.autoReview ?? options.autoReview ?? true,
      autoRepair: persistedPayload.autoRepair ?? options.autoRepair ?? true,
      skipCompleted: persistedPayload.skipCompleted ?? options.skipCompleted ?? true,
      qualityThreshold: persistedPayload.qualityThreshold ?? options.qualityThreshold,
      repairMode: persistedPayload.repairMode ?? options.repairMode ?? "light_repair",
      skippedLockedChapterOrders,
      lastProcessedChapterOrder: persistedPayload.lastProcessedChapterOrder,
      batchPolishInstruction: persistedPayload.batchPolishInstruction ?? options.batchPolishInstruction,
      targetEndChapter: persistedPayload.targetEndChapter ?? options.targetEndChapter,
      artifactSyncMode: persistedPayload.artifactSyncMode ?? options.artifactSyncMode ?? "adaptive",
    };
    const directorTelemetryTask = runtimePayload.workflowTaskId
      ? await prisma.novelWorkflowTask.findUnique({
        where: { id: runtimePayload.workflowTaskId },
        select: {
          lane: true,
          directorRun: {
            select: { id: true },
          },
        },
      }).catch(() => null)
      : null;
    const shouldRecordDirectorTelemetry = directorTelemetryTask?.lane === "auto_director";
    let totalRetryCount = Math.max(existingJob?.retryCount ?? 0, 0);
    const qualityAlertDetails = [...(persistedPayload.qualityAlertDetails ?? [])];
    const replanAlertDetails = [...(persistedPayload.replanAlertDetails ?? [])];
    const recoverableRepairDetails = [...(persistedPayload.recoverableRepairDetails ?? [])];

    try {
      await runWithLlmUsageTracking({
        generationJobId: jobId,
        workflowTaskId: runtimePayload.workflowTaskId,
        directorTelemetry: shouldRecordDirectorTelemetry,
        novelId: shouldRecordDirectorTelemetry ? novelId : null,
        directorRunId: shouldRecordDirectorTelemetry
          ? directorTelemetryTask?.directorRun?.id ?? runtimePayload.workflowTaskId ?? null
          : null,
      }, async () => {
        const claimedRunning = await this.transitionActiveJobStatus(
          jobId,
          {
            status: "running",
            pendingManualRecovery: false,
            startedAt: existingJob?.startedAt ?? new Date(),
            heartbeatAt: new Date(),
            currentStage: "generating_chapters",
          },
          ["queued"],
        );
        if (!claimedRunning) {
          return;
        }
        logPipelineInfo("任务开始执行", {
          jobId,
          novelId,
          range: `${options.startOrder}-${options.endOrder}`,
          maxRetries,
        });

        const completionProfile = await ensurePipelineRoute(novelId, { ...options, ...runtimePayload });
        runtimePayload.targetEndChapter = completionProfile.targetChapterCount;
        const [novel, chapters] = await Promise.all([
          prisma.novel.findUnique({ where: { id: novelId } }),
          prisma.chapter.findMany({
            where: {
              novelId,
              order: { gte: options.startOrder, lte: options.endOrder },
              ...(runtimePayload.skipCompleted
                ? buildSkipCompletedChapterWhere()
                : {}),
            },
            orderBy: { order: "asc" },
          }),
        ]);
        if (!novel || chapters.length === 0) {
          throw new Error("任务执行失败：小说或章节不存在");
        }

        logPipelineInfo("任务加载完成", {
          jobId,
          novelId,
          title: novel.title,
          chapterCount: chapters.length,
        });

        const isAutopilotMode = runtimePayload.controlPolicy?.advanceMode === "full_book_autopilot";
        const autopilotTargetEndOrder = Math.min(options.endOrder, runtimePayload.targetEndChapter ?? options.endOrder);
        let totalCount = isAutopilotMode
          ? Math.max(1, autopilotTargetEndOrder - options.startOrder + 1)
          : Math.max(existingJob?.totalCount ?? 0, chapters.length, 1);
        const storedCompleted = Math.min(Math.max(existingJob?.completedCount ?? 0, 0), totalCount);
        const filteredCompletedCount = runtimePayload.skipCompleted
          ? Math.max(0, totalCount - chapters.length)
          : 0;
        const remainingStartIndex = Math.min(
          Math.max(0, storedCompleted - filteredCompletedCount),
          chapters.length,
        );
        let completed = storedCompleted;
        const lastProcessedOrder = runtimePayload.lastProcessedChapterOrder;
        const chaptersToProcess = lastProcessedOrder === undefined
          ? chapters.slice(remainingStartIndex)
          : chapters.filter(chapter => chapter.order > lastProcessedOrder);

        // Phase 3：JIT 预取服务（N+1 章执行预取）
        const prefetchVolumeService = new NovelVolumeService();
        const prefetchRouteWindowService = new ChapterRouteWindowService(prefetchVolumeService);
        const prefetchJITService = new ChapterPlanJITService({
          ensureChapterExecutionContract: (nId, cId, opts) =>
            prefetchVolumeService.ensureChapterExecutionContract(nId, cId, opts),
          ensureRouteWindow: (nId, fromOrder, opts) => (
            prefetchRouteWindowService.ensureRouteWindow(nId, fromOrder, opts)
          ),
        });
        if (isAutopilotMode) {
          await this.updateJobSafe(jobId, {
            endOrder: autopilotTargetEndOrder,
            totalCount,
          });
        }

        for (let chapterIndex = 0; chapterIndex < chaptersToProcess.length; chapterIndex++) {
          const chapter = chaptersToProcess[chapterIndex];
          await this.ensurePipelineNotCancelled(jobId);

          let shouldStopAfterCurrentChapter = false;
          const currentItemLabel = buildPipelineCurrentItemLabel({
            completedCount: completed,
            totalCount,
            chapterOrder: chapter.order,
            title: chapter.title,
          });
          let activeStage: PipelineActiveStage = "generating_chapters";
          const applyChapterStage = async (stage: PipelineActiveStage) => {
            activeStage = stage;
            await this.updateJobSafe(jobId, {
              heartbeatAt: new Date(),
              currentStage: stage,
              currentItemKey: chapter.id,
              currentItemLabel,
              progress: buildPipelineStageProgress({
                completedCount: completed,
                totalCount,
                stage,
              }),
            });
          };

          await applyChapterStage("generating_chapters");
          logPipelineInfo("开始处理章节", {
            jobId,
            chapterId: chapter.id,
            order: chapter.order,
            hasDraft: Boolean((chapter.content ?? "").trim()),
          });

          const heartbeatTimer = setInterval(() => {
            void this.updateJobSafe(jobId, {
              heartbeatAt: new Date(),
              currentStage: activeStage,
              currentItemKey: chapter.id,
              currentItemLabel,
              progress: buildPipelineStageProgress({
                completedCount: completed,
                totalCount,
                stage: activeStage,
              }),
            });
          }, PIPELINE_HEARTBEAT_INTERVAL_MS);
          heartbeatTimer.unref?.();

          const chapterResult = await runUnlessChapterLocked(chapter, () => withPolishRevision({ enabled: runtimePayload.runMode === "polish" && !isAutopilotMode, novelId, chapterId: chapter.id, jobId }, async () => {
            const chapterResult = await executeChapterWithRetryBudget({
              run: (runtimeOptions, runtimeHooks) => this.chapterRuntimeCoordinator.runPipelineChapter(novelId, chapter.id, runtimeOptions, runtimeHooks),
              options: {
                targetEndChapter: runtimePayload.targetEndChapter,
                workflowTaskId: runtimePayload.workflowTaskId,
                provider: runtimePayload.provider,
                model: runtimePayload.model,
                temperature: runtimePayload.temperature,
                taskStyleProfileId: runtimePayload.taskStyleProfileId,
                controlPolicy: runtimePayload.controlPolicy,
                maxRetries,
                autoReview: runtimePayload.autoReview,
                autoRepair: runtimePayload.autoRepair,
                qualityThreshold,
                repairMode: runtimePayload.repairMode,
                batchPolishInstruction: runtimePayload.batchPolishInstruction,
                artifactSyncMode: runtimePayload.artifactSyncMode,
              },
              hooks: {
                onCheckCancelled: () => this.ensurePipelineNotCancelled(jobId),
                onStageChange: async (stage) => {
                  await applyChapterStage(stage);
                },
                onEmptyContent: async (event) => {
                  const detail = buildEmptyChapterDetail(chapter);
                  const meta = {
                    jobId,
                    workflowTaskId: runtimePayload.workflowTaskId,
                    novelId,
                    chapterId: chapter.id,
                    chapterOrder: chapter.order,
                    provider: runtimePayload.provider,
                    model: runtimePayload.model,
                    runMode: runtimePayload.runMode,
                    emptyAttempt: event.attempt,
                    willRetry: event.willRetry,
                    contentLength: event.contentLength,
                    rawContentLength: event.rawContentLength,
                    source: event.error.details.source,
                  };
                  if (event.willRetry) {
                    logPipelineWarn("章节生成未返回正文，正在重试当前章", meta);
                    return;
                  }
                  if (!qualityAlertDetails.includes(detail)) {
                    qualityAlertDetails.push(detail);
                  }
                  logPipelineError("章节生成连续未返回正文，已暂停流水线", meta);
                },
              },
            });

            const final = { score: chapterResult.score, issues: chapterResult.issues };
            if (chapterResult.recoverableRepairFailure) {
              recoverableRepairDetails.push(
                `第${chapter.order}章需要后续修复：${chapterResult.recoverableRepairFailure.message}`,
              );
              logPipelineWarn("章节局部修复未安全应用，已记录并继续后续章节", {
                jobId,
                order: chapter.order,
                reason: chapterResult.recoverableRepairFailure.message,
                failureTypes: chapterResult.recoverableRepairFailure.failureTypes,
              });
            }
            if (chapterResult.reviewExecuted) {
              await createQualityReport(novelId, chapter.id, final.score, final.issues);
              await chapterQualityLoopService.recordAssessment({
                novelId,
                chapterId: chapter.id,
                chapterOrder: chapter.order,
                score: final.score,
                issues: final.issues,
                runtimePackage: chapterResult.runtimePackage,
                source: chapterResult.retryCountUsed > 0 ? "repair_recheck" : "pipeline_review",
                terminalAction: chapterResult.pass || chapterResult.runtimePackage?.failureClassification?.code === "replan_required"
                  || chapterResult.runtimePackage?.replanRecommendation?.action === "stop_for_replan"
                  ? null : "defer_and_continue",
                taskId: runtimePayload.workflowTaskId,
                expectedContent: chapterResult.finalContent,
                qualityDebtAttribution: chapterResult.qualityDebtAttribution ?? null,
              });
            }

            return chapterResult;
          })).finally(() => {
            clearInterval(heartbeatTimer);
          });
          if (chapterResult === null) {
            if (!skippedLockedChapterOrders.includes(chapter.order)) {
              skippedLockedChapterOrders.push(chapter.order);
            }
          } else {
            totalRetryCount += chapterResult.retryCountUsed;
            const final = { score: chapterResult.score, issues: chapterResult.issues };

            if (chapterResult.reviewExecuted && !chapterResult.pass) {
              qualityAlertDetails.push(
                final.score
                  ? `第${chapter.order}章（coherence=${final.score.coherence}, repetition=${final.score.repetition}, engagement=${final.score.engagement}）`
                  : `第${chapter.order}章评估未完成，正文已保留，后续可重新审校。`,
              );
              logPipelineWarn("章节最终未达标", {
                jobId,
                order: chapter.order,
                score: final.score,
              });
            }

            const replanRecommendation = chapterResult.runtimePackage?.replanRecommendation;
            if (replanRecommendation?.recommended) {
              const impactedOrders = replanRecommendation.affectedChapterOrders?.length
                ? `影响章节=${replanRecommendation.affectedChapterOrders.join(",")}`
                : `锚点章节=${replanRecommendation.anchorChapterOrder ?? chapter.order}`;
              const detail = `第${chapter.order}章${replanRecommendation.action === "stop_for_replan" ? "需要重规划" : "建议局部处理"}（${impactedOrders}；原因=${replanRecommendation.triggerReason ?? replanRecommendation.reason}）`;
              if (replanRecommendation.action === "stop_for_replan") {
                replanAlertDetails.push(detail);
                shouldStopAfterCurrentChapter = true;
              } else if (!qualityAlertDetails.includes(detail)) {
                qualityAlertDetails.push(detail);
              }
            }

            if (chapterResult.runtimePackage?.failureClassification?.code === "replan_required") {
              shouldStopAfterCurrentChapter = true;
              const detail = `第${chapter.order}章需要调整后续章节计划。`;
              if (!replanAlertDetails.includes(detail)) replanAlertDetails.push(detail);
            }
          }

          const handedOffToProfessional = await consumeProfessionalHandoffAtChapterBoundary(
            runtimePayload.workflowTaskId,
            novelId,
          );
          if (handedOffToProfessional) {
            shouldStopAfterCurrentChapter = true;
            logPipelineInfo("当前章节已安全保存，自动创作已交接到专业工作台", {
              jobId,
              order: chapter.order,
            });
          }

          // Phase 3：N+1 章 JIT 预取
          // 当前章 finalize 完成后（factLedger 已写入），后台触发下一章的 task sheet 生成。
          // fire-and-forget：预取失败不影响当前流水线，下一章正式组装时会重试。
          if (!shouldStopAfterCurrentChapter && isAutopilotMode && chapter.order < autopilotTargetEndOrder) {
            await prefetchRouteWindowService.ensureRouteWindow(novelId, chapter.order + 1, {
              min: 3,
              target: 5,
              completionProfile,
              taskId: runtimePayload.workflowTaskId,
              provider: runtimePayload.provider,
              model: runtimePayload.model,
              temperature: runtimePayload.temperature,
            });
            const queuedNextChapter = chaptersToProcess[chapterIndex + 1];
            if (!queuedNextChapter) {
              let candidateOrder = chapter.order + 1;
              while (candidateOrder <= autopilotTargetEndOrder) {
                if (candidateOrder > chapter.order + 1) {
                  await prefetchRouteWindowService.ensureRouteWindow(novelId, candidateOrder, {
                    min: 3,
                    target: 5,
                    completionProfile,
                    taskId: runtimePayload.workflowTaskId,
                    provider: runtimePayload.provider,
                    model: runtimePayload.model,
                    temperature: runtimePayload.temperature,
                  });
                }
                const persistedNextChapter = await prisma.chapter.findFirst({
                  where: {
                    novelId,
                    order: candidateOrder,
                  },
                  orderBy: { order: "asc" },
                });
                if (!persistedNextChapter) {
                  throw new Error(`滚动规划未能准备第 ${candidateOrder} 章，当前正文已安全保存，可从本章后恢复。`);
                }
                if (runtimePayload.skipCompleted && isChapterCompletedForSkip(persistedNextChapter)) {
                  candidateOrder += 1;
                  continue;
                }
                chaptersToProcess.push(persistedNextChapter);
                break;
              }
            }
          }

          const nextChapter = chaptersToProcess[chapterIndex + 1];
          if (nextChapter && !nextChapter.proseLocked && isAutopilotMode) {
            void prefetchJITService.ensureExecutionReady(novelId, nextChapter.id, {
              min: 3,
              target: 5,
              completionProfile,
              taskId: runtimePayload.workflowTaskId,
              provider: runtimePayload.provider,
              model: runtimePayload.model,
              temperature: runtimePayload.temperature,
            }).catch((error) => {
              logPipelineInfo("N+1 JIT 预取失败（非阻断，下一章将在组装时重试）", {
                jobId,
                nextChapterId: nextChapter.id,
                nextChapterOrder: nextChapter.order,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          }

          completed += 1;
          runtimePayload.lastProcessedChapterOrder = chapter.order;
          await this.updateJobSafe(jobId, {
            completedCount: completed,
            progress: Number((completed / totalCount).toFixed(4)),
            retryCount: totalRetryCount,
            heartbeatAt: new Date(),
            payload: this.stringifyPipelinePayload({
              ...runtimePayload,
              qualityAlertDetails,
              replanAlertDetails,
              recoverableRepairDetails,
            }),
          });
          logPipelineInfo("任务进度更新", {
            jobId,
            completed,
            total: totalCount,
            progress: Number((completed / totalCount).toFixed(4)),
            retryCount: totalRetryCount,
          });
          if (shouldStopAfterCurrentChapter) {
            logPipelineWarn("章节触发重规划，已停止后续章节流水线", {
              jobId,
              order: chapter.order,
              remaining: Math.max(0, totalCount - completed),
            });
            break;
          }
        }

        const finalStatus: "succeeded" = "succeeded";
        await this.updateJobSafe(jobId, {
          heartbeatAt: new Date(),
          currentStage: "finalizing",
          currentItemKey: null,
          currentItemLabel: "正在收尾章节流水线任务",
          progress: buildPipelineStageProgress({
            completedCount: completed,
            totalCount,
            stage: "finalizing",
          }),
        });
        const finalized = await this.transitionActiveJobStatus(jobId, {
          status: finalStatus,
          pendingManualRecovery: false,
          error: null,
          heartbeatAt: null,
          currentStage: null,
          currentItemKey: null,
          currentItemLabel: null,
          cancelRequestedAt: null,
          finishedAt: new Date(),
          payload: this.stringifyPipelinePayload({
            ...runtimePayload,
            qualityAlertDetails,
            replanAlertDetails,
            recoverableRepairDetails,
          }),
        });
        if (!finalized) {
          throw new Error("PIPELINE_CANCELLED");
        }
        logPipelineInfo("任务执行结束", {
          jobId,
          status: finalStatus,
          qualityAlertCount: qualityAlertDetails.length,
        });
        void novelEventBus.emit({
          type: "pipeline:completed",
          payload: { novelId, jobId, status: finalStatus },
        }).catch(() => {});
      });
    } catch (error) {
      if (error instanceof Error && error.message === "PIPELINE_CANCELLED") {
        await prisma.generationJob.updateMany({
          where: { id: jobId, finishedAt: null },
          data: {
            status: "cancelled",
            pendingManualRecovery: false,
            heartbeatAt: null,
            currentStage: null,
            currentItemKey: null,
            currentItemLabel: null,
            cancelRequestedAt: null,
            finishedAt: new Date(),
            payload: this.stringifyPipelinePayload({
              ...runtimePayload,
              qualityAlertDetails,
              replanAlertDetails,
              recoverableRepairDetails,
            }),
          },
        });
        void novelEventBus.emit({
          type: "pipeline:completed",
          payload: { novelId, jobId, status: "cancelled" },
        }).catch(() => {});
        return;
      }

      const message = error instanceof Error ? error.message : "流水线执行失败";
      if (isChapterEmptyContentError(error)) {
        logPipelineError("任务因章节空正文失败", {
          jobId,
          novelId,
          provider: runtimePayload.provider,
          model: runtimePayload.model,
          runMode: runtimePayload.runMode,
          workflowTaskId: runtimePayload.workflowTaskId,
          source: error.details.source,
          contentLength: error.details.trimmedLength,
          rawContentLength: error.details.rawLength,
        });
      }
      await this.transitionActiveJobStatus(jobId, {
        status: "failed",
        pendingManualRecovery: false,
        error: message,
        finishedAt: new Date(),
        payload: this.stringifyPipelinePayload({
          ...runtimePayload,
          qualityAlertDetails,
          replanAlertDetails,
          recoverableRepairDetails,
        }),
      });
      logPipelineError("任务执行异常", {
        jobId,
        novelId,
        message,
      });
      void novelEventBus.emit({
        type: "pipeline:completed",
        payload: { novelId, jobId, status: "failed" },
      }).catch(() => {});
    }
  }
}
