import type { NovelCorePipelineService } from "./novelCorePipelineService";
import { findOrphanCancelledPipelineJobIdsByIds } from "./production/orphanPipelineGuard";

const SERVER_RESTART_RECOVERY_MESSAGE = "章节流水线任务因服务重启中断，正在尝试恢复。";
const STALE_PIPELINE_RECOVERY_MESSAGE = "章节流水线任务心跳超时，正在尝试恢复。";
const DEFAULT_WATCHDOG_INTERVAL_MS = 60000;
const DEFAULT_STALE_THRESHOLD_MS = 3 * 60 * 1000;

interface PipelineRecoveryPort {
  listPendingCancellationPipelineJobs(): Promise<Array<{ id: string; status: string }>>;
  listStalePendingCancellationPipelineJobs?(cutoff: Date): Promise<Array<{ id: string; status: string }>>;
  listRecoverablePipelineJobs(): Promise<Array<{ id: string; status: string }>>;
  listStaleRecoverablePipelineJobs(cutoff: Date): Promise<Array<{ id: string; status: string }>>;
  markPipelineJobCancelled(jobId: string): Promise<void>;
  markPipelineJobFailed(jobId: string, message: string, options?: { staleCutoff?: Date }): Promise<void>;
  markPipelineJobPendingManualRecovery(jobId: string, message: string): Promise<void>;
}

interface PipelineResumePort {
  resumePipelineJob(
    jobId: string,
    options?: { requireAutoRecoverable?: boolean; staleCutoff?: Date; skipOrphanCheck?: boolean },
  ): Promise<void>;
}

function isInfrastructureDbError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  if (/^P1\d{3}$/.test(code) || code === "P2024" || code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
    return true;
  }
  const name = "name" in error ? String((error as { name?: unknown }).name ?? "") : "";
  if (name.includes("PrismaClientInitializationError") || name.includes("PrismaClientRustPanicError")) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /database is locked|SQLITE_BUSY|connection|ECONNREFUSED|timeout/i.test(message);
}

function createPipelineService(): PipelineRecoveryPort & PipelineResumePort {
  const { NovelCorePipelineService } = require("./novelCorePipelineService") as typeof import("./novelCorePipelineService");
  return new NovelCorePipelineService();
}

export class NovelPipelineRuntimeService {
  private watchdogTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly pipelineService: PipelineRecoveryPort & PipelineResumePort = createPipelineService(),
    private readonly resolveOrphanJobIds: (jobIds: string[]) => Promise<Set<string>> = findOrphanCancelledPipelineJobIdsByIds,
  ) {}

  async resumePendingPipelineJobs(): Promise<void> {
    const pendingCancellationRows = await this.pipelineService.listPendingCancellationPipelineJobs();
    await this.finalizeCancelledJobs(pendingCancellationRows);
    const rows = await this.pipelineService.listRecoverablePipelineJobs();
    const orphanIds = await this.resolveOrphanCancelledJobIds(rows);
    const orphanRows = rows.filter((row) => orphanIds.has(row.id));
    if (orphanRows.length > 0) {
      await this.finalizeCancelledJobs(orphanRows);
    }
    const recoverableRows = rows.filter((row) => !orphanIds.has(row.id));
    await this.recoverJobs(recoverableRows, SERVER_RESTART_RECOVERY_MESSAGE, { skipOrphanCheck: true });
  }

  async markPendingPipelineJobsForManualRecovery(): Promise<void> {
    const pendingCancellationRows = await this.pipelineService.listPendingCancellationPipelineJobs();
    await this.finalizeCancelledJobs(pendingCancellationRows);
    const rows = await this.pipelineService.listRecoverablePipelineJobs();
    const orphanIds = await this.resolveOrphanCancelledJobIds(rows);
    for (const row of rows) {
      if (orphanIds.has(row.id)) {
        await this.finalizeCancelledJobs([row]);
        continue;
      }
      await this.pipelineService.markPipelineJobPendingManualRecovery(row.id, "服务重启后任务已暂停，等待手动恢复。");
    }
  }

  async recoverStalePipelineJobs(now = new Date(), staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS): Promise<void> {
    const cutoff = new Date(now.getTime() - Math.max(10000, staleThresholdMs));
    const staleCancellationRows = this.pipelineService.listStalePendingCancellationPipelineJobs
      ? await this.pipelineService.listStalePendingCancellationPipelineJobs(cutoff)
      : [];
    await this.finalizeCancelledJobs(staleCancellationRows);
    const rows = await this.pipelineService.listStaleRecoverablePipelineJobs(cutoff);
    const orphanIds = await this.resolveOrphanCancelledJobIds(rows);
    const orphanRows = rows.filter((row) => orphanIds.has(row.id));
    if (orphanRows.length > 0) {
      await this.finalizeCancelledJobs(orphanRows);
    }
    const recoverableRows = rows.filter((row) => !orphanIds.has(row.id));
    await this.recoverJobs(recoverableRows, STALE_PIPELINE_RECOVERY_MESSAGE, {
      requireAutoRecoverable: true,
      staleCutoff: cutoff,
      skipOrphanCheck: true,
    });
  }

  startWatchdog(input: {
    intervalMs?: number;
    staleThresholdMs?: number;
  } = {}): void {
    if (this.watchdogTimer) {
      return;
    }
    const intervalMs = Math.max(15000, input.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS);
    const staleThresholdMs = Math.max(intervalMs * 2, input.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS);
    this.watchdogTimer = setInterval(() => {
      void this.recoverStalePipelineJobs(new Date(), staleThresholdMs).catch((error) => {
        console.warn("Failed to recover stale novel pipeline jobs.", error);
      });
    }, intervalMs);
    this.watchdogTimer.unref?.();
  }

  stopWatchdog(): void {
    if (!this.watchdogTimer) {
      return;
    }
    clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
  }

  private async recoverJobs(
    rows: Array<{ id: string; status: string }>,
    recoveryMessage: string,
    resumeOptions?: { requireAutoRecoverable?: boolean; staleCutoff?: Date; skipOrphanCheck?: boolean },
  ): Promise<void> {
    for (const row of rows) {
      try {
        await this.pipelineService.resumePipelineJob(row.id, resumeOptions);
      } catch (error) {
        if (isInfrastructureDbError(error)) {
          throw error;
        }
        const message = error instanceof Error ? error.message : "章节流水线任务恢复失败。";
        await this.pipelineService.markPipelineJobFailed(
          row.id,
          `${recoveryMessage} 恢复失败：${message}`,
          resumeOptions?.staleCutoff ? { staleCutoff: resumeOptions.staleCutoff } : undefined,
        );
      }
    }
  }

  private async resolveOrphanCancelledJobIds(rows: Array<{ id: string; status: string }>): Promise<Set<string>> {
    if (rows.length === 0) {
      return new Set();
    }
    return this.resolveOrphanJobIds(rows.map((row) => row.id));
  }

  private async finalizeCancelledJobs(rows: Array<{ id: string; status: string }>): Promise<void> {
    for (const row of rows) {
      await this.pipelineService.markPipelineJobCancelled(row.id);
    }
  }
}
