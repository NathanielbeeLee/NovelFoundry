import { ragConfig } from "../../config/rag";
import { RagIndexService, RagJobCancelledError } from "./RagIndexService";

function backoffMs(attempt: number): number {
  const factor = Math.min(Math.max(attempt, 1), 6);
  return ragConfig.workerRetryBaseMs * (2 ** (factor - 1));
}

export interface RagWorkerOptions {
  backfillCooldownMs?: number;
  ownerBackoffMs?: number;
  backfillMaxOwnersPerTick?: number;
  backfillMaxChunksPerTick?: number;
  backfillMaxScanRows?: number;
  backfillMaxDurationMs?: number;
}

export class RagWorker {
  private timer: NodeJS.Timeout | null = null;
  private isTicking = false;
  private startupPromise: Promise<void> | null = null;
  private vectorHealthyConfirmedAt: number | null = null;
  private explicitBackfillPending = false;
  private lastBackfillAttemptAt = 0;
  private readonly ownerBackoffUntil = new Map<string, number>();

  private readonly backfillCooldownMs: number;
  private readonly ownerBackoffMs: number;
  private readonly backfillMaxOwnersPerTick: number;
  private readonly backfillMaxChunksPerTick: number;
  private readonly backfillMaxScanRows: number;
  private readonly backfillMaxDurationMs: number;

  constructor(
    private readonly ragIndexService: RagIndexService,
    options?: RagWorkerOptions,
  ) {
    this.backfillCooldownMs = options?.backfillCooldownMs ?? 5_000;
    this.ownerBackoffMs = options?.ownerBackoffMs ?? 10 * 60_000;
    this.backfillMaxOwnersPerTick = options?.backfillMaxOwnersPerTick ?? 1;
    this.backfillMaxChunksPerTick = options?.backfillMaxChunksPerTick ?? 32;
    this.backfillMaxScanRows = options?.backfillMaxScanRows ?? 200;
    this.backfillMaxDurationMs = options?.backfillMaxDurationMs ?? 3_000;
  }

  private logInfo(message: string, meta?: Record<string, unknown>): void {
    if (!ragConfig.verboseLog) {
      return;
    }
    if (meta) {
      console.info(`[RAG][Worker] ${message}`, meta);
      return;
    }
    console.info(`[RAG][Worker] ${message}`);
  }

  private logWarn(message: string, meta?: Record<string, unknown>): void {
    if (!ragConfig.verboseLog) {
      return;
    }
    if (meta) {
      console.warn(`[RAG][Worker] ${message}`, meta);
      return;
    }
    console.warn(`[RAG][Worker] ${message}`);
  }

  /**
   * Trigger 1 / Trigger 2 wakeup: clears prior backfill circuit-breakers after settings/API-key/manual
   * reindex changes so idle ticks can perform bounded vector backfill without a separate daemon.
   */
  notifyVectorConfigUpdated(): void {
    this.explicitBackfillPending = true;
    this.lastBackfillAttemptAt = 0;
    this.ownerBackoffUntil.clear();
  }

  start(): void {
    if (!ragConfig.enabled || this.timer) {
      return;
    }
    this.logInfo("Worker started.", {
      pollMs: ragConfig.workerPollMs,
      maxAttempts: ragConfig.workerMaxAttempts,
      retryBaseMs: ragConfig.workerRetryBaseMs,
    });
    this.startupPromise = this.requeueInterruptedJobs().catch((error) => {
      this.logWarn("Requeue interrupted jobs failed.", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    this.timer = setInterval(() => {
      void this.tick();
    }, ragConfig.workerPollMs);
    void this.tick();
  }

  private async requeueInterruptedJobs(): Promise<void> {
    while (true) {
      const runningJobs = await this.ragIndexService.listJobs(500, "running");
      if (runningJobs.length === 0) {
        return;
      }
      this.logWarn("Requeue interrupted running jobs after restart.", {
        count: runningJobs.length,
      });
      await Promise.all(
        runningJobs.map((job) =>
          this.ragIndexService.updateJobStatus(job.id, {
            status: "queued",
            runAfter: new Date(),
            lastError: job.lastError ?? "RAG worker restarted; interrupted job requeued.",
          }),
        ),
      );
    }
  }

  stop(): void {
    if (!this.timer) {
      return;
    }
    clearInterval(this.timer);
    this.timer = null;
    this.logInfo("Worker stopped.");
  }

  private getActiveSkippedOwners(now: number): Set<string> {
    const skipped = new Set<string>();
    for (const [key, until] of this.ownerBackoffUntil.entries()) {
      if (until > now) {
        skipped.add(key);
      } else {
        this.ownerBackoffUntil.delete(key);
      }
    }
    return skipped;
  }

  private async runIdleOpportunisticBackfill(): Promise<void> {
    const now = Date.now();
    if (this.vectorHealthyConfirmedAt === null && !this.explicitBackfillPending) {
      return;
    }
    if (now - this.lastBackfillAttemptAt < this.backfillCooldownMs) {
      return;
    }
    this.lastBackfillAttemptAt = now;
    const skippedOwners = this.getActiveSkippedOwners(now);
    try {
      const step = await this.ragIndexService.runBoundedVectorBackfillStep({
        maxOwners: this.backfillMaxOwnersPerTick,
        maxChunks: this.backfillMaxChunksPerTick,
        maxScanRows: this.backfillMaxScanRows,
        maxDurationMs: this.backfillMaxDurationMs,
        skippedOwners,
      });
      if (step.vectorReadyOwners > 0) {
        this.vectorHealthyConfirmedAt = Date.now();
        this.logInfo("Idle vector backfill step succeeded.", {
          processedOwners: step.processedOwners,
          vectorReadyOwners: step.vectorReadyOwners,
        });
      }
      if (step.skippedOwnerKeys.length > 0) {
        const backoffUntil = Date.now() + this.ownerBackoffMs;
        for (const key of step.skippedOwnerKeys) {
          this.ownerBackoffUntil.set(key, backoffUntil);
        }
      }
      if (step.vectorFailedOwners > 0) {
        // Circuit-break immediately on vector failure until next successful vector write or config save.
        this.vectorHealthyConfirmedAt = null;
        this.explicitBackfillPending = false;
        const backoffUntil = Date.now() + this.ownerBackoffMs;
        for (const key of step.failedOwnerKeys) {
          this.ownerBackoffUntil.set(key, backoffUntil);
        }
        this.logWarn("Idle vector backfill paused after vector error.", {
          failedOwnerKeys: step.failedOwnerKeys,
        });
      } else if (step.exhausted) {
        this.vectorHealthyConfirmedAt = null;
        this.explicitBackfillPending = false;
      }
    } catch (error) {
      this.vectorHealthyConfirmedAt = null;
      this.explicitBackfillPending = false;
      this.logWarn("Idle vector backfill step aborted.", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async runTickOnce(): Promise<void> {
    await this.tick();
  }

  private async tick(): Promise<void> {
    if (this.isTicking) {
      return;
    }
    this.isTicking = true;
    try {
      if (this.startupPromise) {
        await this.startupPromise;
        this.startupPromise = null;
      }
      const job = await this.ragIndexService.getNextRunnableJob();
      if (!job) {
        await this.runIdleOpportunisticBackfill();
        return;
      }

      const nextAttempt = job.attempts + 1;
      const startedAt = Date.now();
      const isBackfillJob = this.ragIndexService.isVectorBackfillJob(job);
      this.logInfo("Job picked.", {
        jobId: job.id,
        jobType: job.jobType,
        ownerType: job.ownerType,
        ownerId: job.ownerId,
        tenantId: job.tenantId,
        attempt: nextAttempt,
        maxAttempts: job.maxAttempts,
        isBackfillJob,
      });
      await this.ragIndexService.updateJobStatus(job.id, {
        status: "running",
        attempts: nextAttempt,
        lastError: null,
      });

      try {
        const result = await this.ragIndexService.processJob(job);
        if (result.vectorStatus === "ready") {
          // Trigger 3: a successful vector write proves vector services are healthy without a daemon.
          this.vectorHealthyConfirmedAt = Date.now();
          this.ownerBackoffUntil.delete(`${job.ownerType}:${job.ownerId}`);
        } else if (result.vectorStatus === "failed") {
          this.vectorHealthyConfirmedAt = null;
          if (isBackfillJob) {
            this.explicitBackfillPending = false;
            throw new Error(`向量补建未完成（${result.vectorErrorCode ?? "vector_sync_failed"}）。`);
          }
        }
        await this.ragIndexService.updateJobStatus(job.id, {
          status: "succeeded",
          lastError: null,
        });
        this.logInfo("Job succeeded.", {
          jobId: job.id,
          chunks: result.chunks,
          vectorStatus: result.vectorStatus,
          elapsedMs: Date.now() - startedAt,
        });
      } catch (error) {
        if (error instanceof RagJobCancelledError) {
          this.logInfo("Job cancelled.", {
            jobId: job.id,
            elapsedMs: Date.now() - startedAt,
          });
          return;
        }
        const message = error instanceof Error ? error.message : "RAG 索引任务失败。";
        if (nextAttempt >= job.maxAttempts) {
          await this.ragIndexService.updateJobStatus(job.id, {
            status: "failed",
            attempts: nextAttempt,
            lastError: message,
          });
          this.logWarn("Job failed permanently.", {
            jobId: job.id,
            attempt: nextAttempt,
            maxAttempts: job.maxAttempts,
            elapsedMs: Date.now() - startedAt,
            error: message,
          });
          return;
        }
        const delayMs = backoffMs(nextAttempt);
        await this.ragIndexService.updateJobStatus(job.id, {
          status: "queued",
          attempts: nextAttempt,
          runAfter: new Date(Date.now() + delayMs),
          lastError: message,
        });
        this.logWarn("Job failed and requeued.", {
          jobId: job.id,
          attempt: nextAttempt,
          nextRetryInMs: delayMs,
          elapsedMs: Date.now() - startedAt,
          error: message,
        });
      }
    } finally {
      this.isTicking = false;
    }
  }
}
