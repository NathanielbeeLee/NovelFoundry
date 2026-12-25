import { prisma } from "../../db/prisma";
import {
  logPipelineInfo,
  logPipelineWarn,
  type PipelinePayload,
  type PipelineRunOptions,
} from "./novelCoreShared";
import { ensureNovelCharacters } from "./novelCoreSupport";
import { ChapterRuntimeCoordinator } from "./runtime/ChapterRuntimeCoordinator";
import {
  buildPipelineCurrentItemLabel,
  buildPipelineStageProgress,
  decoratePipelineJob as decoratePipelineJobRow,
  parsePipelinePayload as parsePipelineJobPayload,
  stringifyPipelinePayload as stringifyPipelineJobPayload,
  type DecoratedPipelineJob,
  type PipelineJobLike,
} from "./pipelineJobState";
import { NovelPipelineExecutor } from "./production/NovelPipelineExecutor";
import { findOrphanCancelledPipelineJobIdsByIds } from "./production/orphanPipelineGuard";
import { buildSkipCompletedChapterWhere, ensurePipelineRoute } from "./production/planning";
import {
  cancelPipelineJobRow,
  listPendingCancellationPipelineJobs,
  listRecoverablePipelineJobs,
  listStalePendingCancellationPipelineJobs,
  listStaleRecoverablePipelineJobs,
  markPipelineJobCancelledRow,
  markPipelineJobFailedRow,
  markPipelineJobPendingManualRecoveryRow,
  reconcileActivePipelineJobsForRange,
} from "./production/infrastructure/pipelineJobPersistence";

export { buildPipelineCurrentItemLabel, buildPipelineStageProgress } from "./pipelineJobState";

const DEFAULT_PIPELINE_STALE_MS = 3 * 60 * 1000;

function clampPipelineMaxRetries(value: number | null | undefined): number {
  return Math.max(0, Math.min(value ?? 1, 1));
}

export class NovelCorePipelineService {
  private static readonly activeJobIds = new Set<string>();
  private static readonly startLocks = new Set<string>();
  private readonly chapterRuntimeCoordinator = new ChapterRuntimeCoordinator();
  private readonly pipelineExecutor = new NovelPipelineExecutor(this.chapterRuntimeCoordinator);

  private decoratePipelineJob<T extends PipelineJobLike | null>(
    job: T,
  ): T extends null ? null : DecoratedPipelineJob<Extract<T, PipelineJobLike>> {
    return (job ? decoratePipelineJobRow(job) : null) as T extends null
      ? null
      : DecoratedPipelineJob<Extract<T, PipelineJobLike>>;
  }

  private buildRangeKey(novelId: string, startOrder: number, endOrder: number): string {
    return `${novelId}:${startOrder}:${endOrder}`;
  }

  private async waitForStartLock(key: string): Promise<void> {
    while (NovelCorePipelineService.startLocks.has(key)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  private async withStartLock<T>(key: string, runner: () => Promise<T>): Promise<T> {
    await this.waitForStartLock(key);
    NovelCorePipelineService.startLocks.add(key);
    try {
      return await runner();
    } finally {
      NovelCorePipelineService.startLocks.delete(key);
    }
  }

  async findActivePipelineJobForRange(
    novelId: string,
    startOrder: number,
    endOrder: number,
    preferredJobId?: string | null,
  ) {
    return reconcileActivePipelineJobsForRange({
      novelId,
      startOrder,
      endOrder,
      preferredJobId,
    }, prisma);
  }

  async listRecoverablePipelineJobs(): Promise<Array<{ id: string; status: string }>> {
    return listRecoverablePipelineJobs(prisma);
  }

  async listPendingCancellationPipelineJobs(): Promise<Array<{ id: string; status: string }>> {
    return listPendingCancellationPipelineJobs(prisma);
  }

  async listStalePendingCancellationPipelineJobs(cutoff: Date): Promise<Array<{ id: string; status: string }>> {
    return listStalePendingCancellationPipelineJobs(cutoff, prisma);
  }

  async listStaleRecoverablePipelineJobs(cutoff: Date): Promise<Array<{ id: string; status: string }>> {
    return listStaleRecoverablePipelineJobs(cutoff, prisma);
  }

  async markPipelineJobFailed(
    jobId: string,
    message: string,
    options?: { staleCutoff?: Date },
  ): Promise<void> {
    await markPipelineJobFailedRow(jobId, message, options, prisma);
  }

  async markPipelineJobCancelled(jobId: string): Promise<void> {
    await markPipelineJobCancelledRow(jobId, prisma);
  }

  async markPipelineJobPendingManualRecovery(jobId: string, message: string): Promise<void> {
    await markPipelineJobPendingManualRecoveryRow(jobId, message, prisma);
  }

  async resumePipelineJob(
    jobId: string,
    options?: { requireAutoRecoverable?: boolean; staleCutoff?: Date; skipOrphanCheck?: boolean },
  ): Promise<void> {
    if (NovelCorePipelineService.activeJobIds.has(jobId)) {
      return;
    }
    const job = await prisma.generationJob.findUnique({
      where: { id: jobId },
      select: {
        id: true,
        novelId: true,
        status: true,
        pendingManualRecovery: true,
        cancelRequestedAt: true,
        finishedAt: true,
        heartbeatAt: true,
        updatedAt: true,
        startOrder: true,
        endOrder: true,
        runMode: true,
        autoReview: true,
        autoRepair: true,
        skipCompleted: true,
        qualityThreshold: true,
        repairMode: true,
        maxRetries: true,
        payload: true,
      },
    });
    if (!job) {
      throw new Error("章节流水线任务不存在。");
    }
    if (
      (job.status !== "queued" && job.status !== "running")
      || job.cancelRequestedAt !== null
      || job.finishedAt !== null
      || (options?.requireAutoRecoverable && job.pendingManualRecovery)
    ) {
      return;
    }
    const freshHeartbeatCutoff = new Date(Date.now() - DEFAULT_PIPELINE_STALE_MS);
    if (
      !options?.staleCutoff
      && job.status === "running"
      && !job.pendingManualRecovery
      && job.heartbeatAt !== null
      && job.heartbeatAt.getTime() >= freshHeartbeatCutoff.getTime()
    ) {
      return;
    }
    if (!options?.skipOrphanCheck) {
      const orphanIds = await findOrphanCancelledPipelineJobIdsByIds([job.id]);
      if (orphanIds.has(job.id)) {
        await prisma.generationJob.updateMany({
          where: {
            id: job.id,
            status: { in: ["queued", "running"] },
            finishedAt: null,
          },
          data: {
            status: "cancelled",
            pendingManualRecovery: false,
            heartbeatAt: null,
            currentStage: null,
            currentItemKey: null,
            currentItemLabel: null,
            cancelRequestedAt: null,
            finishedAt: new Date(),
          },
        });
        return;
      }
    }
    // Strictly advance heartbeatAt so two concurrent recovery attempts cannot both match the same claim row.
    const nextHeartbeatAt = new Date(Math.max(Date.now(), (job.heartbeatAt?.getTime() ?? 0) + 1));
    const claimed = await prisma.generationJob.updateMany({
      where: {
        id: job.id,
        status: { in: ["queued", "running"] },
        cancelRequestedAt: null,
        finishedAt: null,
        heartbeatAt: job.heartbeatAt,
        ...(options?.requireAutoRecoverable ? { pendingManualRecovery: false } : {}),
        ...(options?.staleCutoff
          ? {
            OR: [
              { heartbeatAt: { lt: options.staleCutoff } },
              { heartbeatAt: null, updatedAt: { lt: options.staleCutoff } },
            ],
          }
          : !job.pendingManualRecovery && job.status === "running"
            ? {
              OR: [
                { heartbeatAt: null },
                { heartbeatAt: { lt: freshHeartbeatCutoff } },
              ],
            }
            : {}),
      },
      data: {
        status: "queued",
        pendingManualRecovery: false,
        heartbeatAt: nextHeartbeatAt,
      },
    });
    if (claimed.count !== 1) {
      return;
    }
    const payload = this.parsePipelinePayload(job.payload);
    this.schedulePipelineExecution(job.id, job.novelId, {
      startOrder: job.startOrder,
      endOrder: job.endOrder,
      controlPolicy: payload.controlPolicy,
      workflowTaskId: payload.workflowTaskId,
      taskStyleProfileId: payload.taskStyleProfileId,
      maxRetries: clampPipelineMaxRetries(job.maxRetries),
      runMode: job.runMode ?? payload.runMode,
      autoReview: job.autoReview ?? payload.autoReview,
      autoRepair: job.autoRepair ?? payload.autoRepair,
      skipCompleted: job.skipCompleted ?? payload.skipCompleted,
      qualityThreshold: job.qualityThreshold ?? payload.qualityThreshold,
      repairMode: job.repairMode ?? payload.repairMode,
      batchPolishInstruction: payload.batchPolishInstruction,
      targetEndChapter: payload.targetEndChapter,
      artifactSyncMode: payload.artifactSyncMode,
      provider: payload.provider,
      model: payload.model,
      temperature: payload.temperature,
    });
  }

  async startPipelineJob(novelId: string, options: PipelineRunOptions) {
    const rangeKey = this.buildRangeKey(novelId, options.startOrder, options.endOrder);
    return this.withStartLock(rangeKey, async () => {
      const maxRetries = clampPipelineMaxRetries(options.maxRetries);
      const runtimeOptions: PipelineRunOptions = { ...options, maxRetries };

      const existingActiveJob = await reconcileActivePipelineJobsForRange({
        novelId,
        startOrder: options.startOrder,
        endOrder: options.endOrder,
      }, prisma);
      if (existingActiveJob) {
        logPipelineWarn("检测到同区间已有活跃批量任务，复用现有任务", {
          novelId,
          range: `${options.startOrder}-${options.endOrder}`,
          reusedJobId: existingActiveJob.id,
        });
        this.schedulePipelineExecution(existingActiveJob.id, novelId, runtimeOptions);
        return this.decoratePipelineJob(existingActiveJob);
      }

      const completionProfile = await ensurePipelineRoute(novelId, runtimeOptions);
      runtimeOptions.targetEndChapter = completionProfile.targetChapterCount;
      const chapterStats = await prisma.chapter.aggregate({
        where: { novelId },
        _min: { order: true },
        _max: { order: true },
        _count: { order: true },
      });
      if ((chapterStats._count.order ?? 0) === 0) {
        throw new Error("当前小说还没有章节，请先创建章节后再启动流水线。");
      }

      const skipCompleted = options.skipCompleted ?? true;
      const chapters = await prisma.chapter.findMany({
        where: {
          novelId,
          order: { gte: options.startOrder, lte: options.endOrder },
          ...(skipCompleted
            ? buildSkipCompletedChapterWhere()
            : {}),
        },
        orderBy: { order: "asc" },
        select: { id: true, proseLocked: true },
      });
      if (chapters.some((chapter) => !chapter.proseLocked)) {
        await ensureNovelCharacters(novelId, "启动批量章节流水");
      }
      if (chapters.length === 0) {
        const minOrder = chapterStats._min.order ?? 1;
        const maxOrder = chapterStats._max.order ?? 1;
        throw new Error(`指定区间内没有可生成的章节。当前可用章节范围为第 ${minOrder} 章到第 ${maxOrder} 章。`);
      }

      logPipelineInfo("创建批量任务", {
        novelId,
        range: `${options.startOrder}-${options.endOrder}`,
        matchedChapters: chapters.length,
        availableRange: `${chapterStats._min.order ?? 1}-${chapterStats._max.order ?? 1}`,
        maxRetries,
        provider: options.provider ?? "deepseek",
        model: options.model ?? "",
      });

      const job = await prisma.generationJob.create({
        data: {
          novelId,
          startOrder: options.startOrder,
          endOrder: options.endOrder,
          runMode: options.runMode ?? "fast",
          autoReview: options.autoReview ?? true,
          autoRepair: options.autoRepair ?? true,
          skipCompleted: options.skipCompleted ?? true,
          qualityThreshold: options.qualityThreshold ?? null,
          repairMode: options.repairMode ?? "light_repair",
          status: "queued",
          pendingManualRecovery: false,
          totalCount: chapters.length,
          maxRetries,
          currentStage: "queued",
          payload: this.stringifyPipelinePayload({
            provider: options.provider ?? "deepseek",
            model: options.model ?? "",
            temperature: options.temperature ?? 0.8,
            controlPolicy: options.controlPolicy,
            workflowTaskId: options.workflowTaskId?.trim() || undefined,
            taskStyleProfileId: options.taskStyleProfileId?.trim() || undefined,
            maxRetries,
            runMode: options.runMode ?? "fast",
            autoReview: options.autoReview ?? true,
            autoRepair: options.autoRepair ?? true,
            skipCompleted: options.skipCompleted ?? true,
            qualityThreshold: options.qualityThreshold,
            repairMode: options.repairMode ?? "light_repair",
            batchPolishInstruction: options.batchPolishInstruction?.trim() || undefined,
            targetEndChapter: runtimeOptions.targetEndChapter,
            artifactSyncMode: options.artifactSyncMode ?? "adaptive",
          }),
        },
      });

      logPipelineInfo("批量任务已入队", {
        jobId: job.id,
        novelId,
        totalCount: job.totalCount,
      });

      this.schedulePipelineExecution(job.id, novelId, runtimeOptions);
      return this.decoratePipelineJob(job);
    });
  }

  async getPipelineJob(novelId: string, jobId: string) {
    const job = await prisma.generationJob.findFirst({ where: { id: jobId, novelId } });
    return job ? this.decoratePipelineJob(job) : null;
  }

  async getPipelineJobById(jobId: string) {
    const job = await prisma.generationJob.findUnique({ where: { id: jobId } });
    return job ? this.decoratePipelineJob(job) : null;
  }

  async retryPipelineJob(jobId: string) {
    const job = await prisma.generationJob.findUnique({
      where: { id: jobId },
    });
    if (!job) {
      throw new Error("任务不存在。");
    }
    if (job.status !== "failed" && job.status !== "cancelled") {
      throw new Error("仅失败或已取消的任务支持重试。");
    }
    if (job.status === "cancelled" && job.cancelRequestedAt && !job.finishedAt) {
      throw new Error("任务仍在取消中，请等待取消完成后再重试。");
    }

    const payload = this.parsePipelinePayload(job.payload);
    return this.startPipelineJob(job.novelId, {
      startOrder: job.startOrder,
      endOrder: job.endOrder,
      workflowTaskId: payload.workflowTaskId,
      taskStyleProfileId: payload.taskStyleProfileId,
      maxRetries: clampPipelineMaxRetries(job.maxRetries),
      runMode: job.runMode ?? payload.runMode,
      autoReview: job.autoReview ?? payload.autoReview,
      autoRepair: job.autoRepair ?? payload.autoRepair,
      skipCompleted: job.skipCompleted ?? payload.skipCompleted,
      qualityThreshold: job.qualityThreshold ?? payload.qualityThreshold,
      repairMode: job.repairMode ?? payload.repairMode,
      batchPolishInstruction: payload.batchPolishInstruction,
      targetEndChapter: payload.targetEndChapter,
      artifactSyncMode: payload.artifactSyncMode,
      provider: payload.provider,
      model: payload.model,
      temperature: payload.temperature,
    });
  }

  async cancelPipelineJob(jobId: string) {
    return cancelPipelineJobRow(jobId, prisma);
  }

  private parsePipelinePayload(payload: string | null | undefined) {
    return parsePipelineJobPayload(payload);
  }

  private stringifyPipelinePayload(input: PipelinePayload) {
    return stringifyPipelineJobPayload(input);
  }

  private schedulePipelineExecution(jobId: string, novelId: string, options: PipelineRunOptions): void {
    if (NovelCorePipelineService.activeJobIds.has(jobId)) {
      return;
    }
    NovelCorePipelineService.activeJobIds.add(jobId);
    void this.executePipeline(jobId, novelId, options)
      .catch(() => {
        // 防止后台任务未处理拒绝导致进程不稳定
      })
      .finally(() => {
        NovelCorePipelineService.activeJobIds.delete(jobId);
      });
  }

  private async executePipeline(jobId: string, novelId: string, options: PipelineRunOptions): Promise<void> {
    await this.pipelineExecutor.execute(jobId, novelId, options);
  }
}
