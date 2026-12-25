import os from "node:os";
import { NovelSideEffectJobService, novelSideEffectJobService } from "./NovelSideEffectJobService";
import {
  NovelSideEffectJobHandlers,
  UnsupportedNovelSideEffectPayloadError,
} from "./NovelSideEffectJobHandlers";
import {
  SideEffectDeferRetryError,
  SideEffectLeaseLostError,
} from "./NovelSideEffectJobTypes";
import { registerChapterProjectionOutboxWakeup } from "../../services/novel/artifacts/infrastructure/ChapterProjectionOutbox";

function resolveNumberEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export interface NovelSideEffectWorkerOptions {
  workerId?: string;
  leaseMs?: number;
  pollMs?: number;
  recoverIntervalMs?: number;
  now?: () => Date;
}

export class NovelSideEffectWorker {
  readonly workerId: string;
  readonly leaseMs: number;
  readonly pollMs: number;
  readonly recoverIntervalMs: number;

  private readonly now: () => Date;
  private timer: NodeJS.Timeout | null = null;
  private isTicking = false;
  private pendingNotify = false;
  private lastRecoveryAtMs = 0;

  constructor(
    private readonly jobService: NovelSideEffectJobService = novelSideEffectJobService,
    private readonly handlers: Pick<NovelSideEffectJobHandlers, "execute"> = new NovelSideEffectJobHandlers(),
    options: NovelSideEffectWorkerOptions = {},
  ) {
    this.workerId = options.workerId
      ?? process.env.NOVEL_SIDE_EFFECT_WORKER_ID?.trim()
      ?? `novel-side-effect-${os.hostname()}-${process.pid}`;
    this.leaseMs = resolveNumberEnv("NOVEL_SIDE_EFFECT_WORKER_LEASE_MS", options.leaseMs ?? 120_000);
    this.pollMs = resolveNumberEnv("NOVEL_SIDE_EFFECT_WORKER_POLL_MS", options.pollMs ?? 5_000);
    this.recoverIntervalMs = resolveNumberEnv(
      "NOVEL_SIDE_EFFECT_WORKER_RECOVER_INTERVAL_MS",
      options.recoverIntervalMs ?? 30_000,
    );
    this.now = options.now ?? (() => new Date());
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.lastRecoveryAtMs = 0;
    this.timer = setInterval(() => {
      this.scheduleSafeTick();
    }, this.pollMs);
    this.timer.unref?.();
    this.scheduleSafeTick();
  }

  stop(): void {
    if (!this.timer) {
      return;
    }
    clearInterval(this.timer);
    this.timer = null;
    this.pendingNotify = false;
  }

  notify(): void {
    if (!this.timer) {
      return;
    }
    if (this.isTicking) {
      this.pendingNotify = true;
      return;
    }
    setImmediate(() => {
      this.scheduleSafeTick();
    });
  }

  private scheduleSafeTick(): void {
    void this.tick().catch((error) => {
      console.warn("[novel-side-effect-worker] unhandled tick error", error);
    });
  }

  async tick(): Promise<void> {
    if (this.isTicking) {
      return;
    }
    this.isTicking = true;
    try {
      const currentNow = this.now();
      if (this.lastRecoveryAtMs === 0 || (currentNow.getTime() - this.lastRecoveryAtMs) >= this.recoverIntervalMs) {
        this.lastRecoveryAtMs = currentNow.getTime();
        await this.jobService.recoverExpiredRunningJobs(currentNow).catch((error) => {
          console.warn("[novel-side-effect-worker] failed to recover expired jobs", error);
        });
      }

      const job = await this.jobService.leaseNext({
        workerId: this.workerId,
        leaseMs: this.leaseMs,
        now: currentNow,
      });
      if (!job) {
        return;
      }

      const abortController = new AbortController();
      const renewIntervalMs = Math.max(50, Math.floor(this.leaseMs / 3));
      let leaseValidUntilMs = job.leaseExpiresAt
        ? job.leaseExpiresAt.getTime()
        : (currentNow.getTime() + this.leaseMs);
      let expiryTimer: NodeJS.Timeout | null = null;
      const armExpiryTimer = () => {
        if (expiryTimer) {
          clearTimeout(expiryTimer);
          expiryTimer = null;
        }
        const remainingMs = Math.max(1, leaseValidUntilMs - this.now().getTime());
        expiryTimer = setTimeout(() => {
          if (!abortController.signal.aborted) {
            abortController.abort(
              new SideEffectLeaseLostError(`Lease deadline reached for side-effect job ${job.id}.`),
            );
          }
        }, remainingMs);
        expiryTimer.unref?.();
      };
      armExpiryTimer();

      let renewInFlight = false;
      const renewTimer = setInterval(() => {
        if (abortController.signal.aborted) {
          return;
        }
        if (this.now().getTime() >= leaseValidUntilMs) {
          abortController.abort(
            new SideEffectLeaseLostError(`Lease deadline expired for side-effect job ${job.id}.`),
          );
          return;
        }
        if (renewInFlight) {
          return;
        }
        renewInFlight = true;
        const renewAt = this.now();
        void this.jobService.renewLease(job, this.leaseMs, renewAt)
          .then((alive) => {
            if (alive) {
              leaseValidUntilMs = renewAt.getTime() + this.leaseMs;
              armExpiryTimer();
              return;
            }
            if (!abortController.signal.aborted) {
              abortController.abort(new SideEffectLeaseLostError(`Lease lost for side-effect job ${job.id}.`));
            }
          })
          .catch((renewError) => {
            console.warn("[novel-side-effect-worker] lease renewal failed", {
              jobId: job.id,
              error: renewError instanceof Error ? renewError.message : String(renewError),
            });
            if (!abortController.signal.aborted && this.now().getTime() >= leaseValidUntilMs) {
              abortController.abort(
                new SideEffectLeaseLostError(`Lease expired while renewal failed for side-effect job ${job.id}.`),
              );
            }
          })
          .finally(() => {
            renewInFlight = false;
          });
      }, renewIntervalMs);
      renewTimer.unref?.();

      try {
        await this.handlers.execute(job, {
          signal: abortController.signal,
          now: this.now,
        });
        if (abortController.signal.aborted) {
          throw abortController.signal.reason instanceof Error
            ? abortController.signal.reason
            : new SideEffectLeaseLostError(`Lease aborted for side-effect job ${job.id}.`);
        }
        await this.jobService.markSucceeded(job, this.now());
      } catch (error) {
        if (error instanceof SideEffectLeaseLostError) {
          return;
        }
        if (error instanceof SideEffectDeferRetryError) {
          try {
            await this.jobService.deferRetry(job, error.delayMs, error.message, this.now());
          } catch (deferError) {
            if (!(deferError instanceof SideEffectLeaseLostError)) {
              console.warn("[novel-side-effect-worker] failed to defer side-effect job", {
                jobId: job.id,
                error: deferError instanceof Error ? deferError.message : String(deferError),
              });
            }
          }
          return;
        }
        const forceDead = error instanceof UnsupportedNovelSideEffectPayloadError;
        try {
          await this.jobService.markFailedOrDead(job, error, { forceDead, now: this.now() });
        } catch (markError) {
          if (!(markError instanceof SideEffectLeaseLostError)) {
            console.warn("[novel-side-effect-worker] failed to persist job failure state", {
              jobId: job.id,
              error: markError instanceof Error ? markError.message : String(markError),
            });
          }
        }
      } finally {
        clearInterval(renewTimer);
        if (expiryTimer) {
          clearTimeout(expiryTimer);
          expiryTimer = null;
        }
      }
    } catch (error) {
      console.warn("[novel-side-effect-worker] tick failed", error);
    } finally {
      this.isTicking = false;
      if (this.pendingNotify && this.timer) {
        this.pendingNotify = false;
        setImmediate(() => {
          this.scheduleSafeTick();
        });
      }
    }
  }
}

export const novelSideEffectWorker = new NovelSideEffectWorker();
registerChapterProjectionOutboxWakeup(() => novelSideEffectWorker.notify());
