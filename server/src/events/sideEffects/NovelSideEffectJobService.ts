import crypto from "node:crypto";
import type { NovelSideEffectJob } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { prisma } from "../../db/prisma";
import {
  NOVEL_SIDE_EFFECT_PAYLOAD_VERSION,
  SideEffectLeaseLostError,
  type EnqueueNovelSideEffectJobInput,
  type NovelSideEffectJobStatus,
  type NovelSideEffectLeaseOptions,
} from "./NovelSideEffectJobTypes";

const RUNNABLE_STATUSES: NovelSideEffectJobStatus[] = ["pending", "failed"];
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 60_000;
const DEFAULT_RETRY_JITTER_MS = 1_000;

type NovelSideEffectDelegateLike = {
  findUnique: typeof prisma.novelSideEffectJob.findUnique;
  findFirst: typeof prisma.novelSideEffectJob.findFirst;
  findMany?: typeof prisma.novelSideEffectJob.findMany;
  create: typeof prisma.novelSideEffectJob.create;
  updateMany: typeof prisma.novelSideEffectJob.updateMany;
};

type NovelSideEffectDb = {
  novelSideEffectJob: NovelSideEffectDelegateLike;
};

export interface NovelSideEffectJobServiceOptions {
  db?: NovelSideEffectDb;
  now?: () => Date;
  random?: () => number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  retryJitterMs?: number;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return String(error || "Novel side effect job failed.");
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export function computeNovelSideEffectRetryDelayMs(input: {
  attempt: number;
  baseMs?: number;
  maxMs?: number;
  jitterMs?: number;
  random?: () => number;
}): number {
  const baseMs = input.baseMs ?? DEFAULT_RETRY_BASE_MS;
  const maxMs = input.maxMs ?? DEFAULT_RETRY_MAX_MS;
  const jitterMs = input.jitterMs ?? DEFAULT_RETRY_JITTER_MS;
  const attempt = Math.max(1, input.attempt);
  const exponential = Math.min(maxMs, baseMs * (2 ** Math.max(0, attempt - 1)));
  const jitter = Math.floor(Math.max(0, jitterMs) * Math.max(0, Math.min(1, input.random?.() ?? Math.random())));
  return exponential + jitter;
}

export class NovelSideEffectJobService {
  private readonly db: NovelSideEffectDb;
  private readonly now: () => Date;
  private readonly random: () => number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly retryJitterMs: number;

  constructor(options: NovelSideEffectJobServiceOptions = {}) {
    this.db = options.db ?? prisma;
    this.now = options.now ?? (() => new Date());
    this.random = options.random ?? Math.random;
    this.retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.retryMaxMs = options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
    this.retryJitterMs = options.retryJitterMs ?? DEFAULT_RETRY_JITTER_MS;
  }

  async enqueueJob(input: EnqueueNovelSideEffectJobInput): Promise<{
    job: NovelSideEffectJob;
    created: boolean;
  }> {
    const idempotencyKey = input.idempotencyKey.trim();
    if (!idempotencyKey) {
      throw new Error("Novel side effect job requires idempotencyKey.");
    }
    const existing = await this.db.novelSideEffectJob.findUnique({
      where: { idempotencyKey },
    });
    if (existing) {
      return { job: existing, created: false };
    }
    try {
      const job = await this.db.novelSideEffectJob.create({
        data: {
          novelId: input.novelId ?? null,
          jobType: input.jobType,
          status: "pending",
          idempotencyKey,
          payloadVersion: input.payloadVersion ?? NOVEL_SIDE_EFFECT_PAYLOAD_VERSION,
          payloadJson: JSON.stringify(input.payload),
          attempts: 0,
          maxAttempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
          runAfter: input.runAfter ?? this.now(),
        },
      });
      return { job, created: true };
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        throw error;
      }
      const job = await this.db.novelSideEffectJob.findUnique({
        where: { idempotencyKey },
      });
      if (!job) {
        throw error;
      }
      return { job, created: false };
    }
  }

  async leaseNext(options: NovelSideEffectLeaseOptions): Promise<NovelSideEffectJob | null> {
    const now = options.now ?? this.now();
    // Prioritize primary chapter projection jobs over lower-priority async Early-Cutoff evaluations
    // whenever both are runnable right now; Early-Cutoff still runs immediately while primary jobs
    // are idle or waiting in retry backoff (runAfter > now).
    const candidate = await this.db.novelSideEffectJob.findFirst({
      where: {
        status: { in: RUNNABLE_STATUSES },
        runAfter: { lte: now },
        jobType: { not: "history.earlyCutoff" },
      },
      orderBy: [{ runAfter: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    }) ?? await this.db.novelSideEffectJob.findFirst({
      where: {
        status: { in: RUNNABLE_STATUSES },
        runAfter: { lte: now },
      },
      orderBy: [{ runAfter: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
    if (!candidate) {
      return null;
    }

    const leaseExpiresAt = new Date(now.getTime() + options.leaseMs);
    // Unique per-claim lease token prevents an earlier crashed attempt from committing
    // after the same worker instance restarts and reclaims the job.
    const claimLeaseOwner = `${options.workerId}:${crypto.randomUUID()}`;
    const claimed = await this.db.novelSideEffectJob.updateMany({
      where: {
        id: candidate.id,
        status: { in: RUNNABLE_STATUSES },
        runAfter: { lte: now },
      },
      data: {
        status: "running",
        leaseOwner: claimLeaseOwner,
        leaseExpiresAt,
        attempts: { increment: 1 },
        lastError: null,
      },
    });
    if (claimed.count !== 1) {
      return null;
    }
    return this.db.novelSideEffectJob.findFirst({
      where: {
        id: candidate.id,
        status: "running",
        leaseOwner: claimLeaseOwner,
      },
    });
  }

  async renewLease(job: Pick<NovelSideEffectJob, "id" | "leaseOwner">, leaseMs: number, now = this.now()): Promise<boolean> {
    if (!job.leaseOwner) {
      return false;
    }
    const updated = await this.db.novelSideEffectJob.updateMany({
      where: {
        id: job.id,
        status: "running",
        leaseOwner: job.leaseOwner,
        leaseExpiresAt: { gt: now },
      },
      data: {
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
      },
    });
    return updated.count === 1;
  }

  async markSucceeded(job: NovelSideEffectJob, now = this.now()): Promise<void> {
    const updated = await this.db.novelSideEffectJob.updateMany({
      where: {
        id: job.id,
        status: "running",
        leaseOwner: job.leaseOwner,
        leaseExpiresAt: { gt: now },
      },
      data: {
        status: "succeeded",
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: null,
        finishedAt: now,
      },
    });
    if (updated.count !== 1) {
      throw new SideEffectLeaseLostError(`Novel side effect job ${job.id} was not running with an active lease for this worker.`);
    }
  }

  async deferRetry(
    job: NovelSideEffectJob,
    delayMs: number,
    reason: string,
    now = this.now(),
  ): Promise<void> {
    const safeDelayMs = Math.max(50, Math.floor(delayMs));
    const updated = await this.db.novelSideEffectJob.updateMany({
      where: {
        id: job.id,
        status: "running",
        leaseOwner: job.leaseOwner,
        leaseExpiresAt: { gt: now },
      },
      data: {
        status: "failed",
        leaseOwner: null,
        leaseExpiresAt: null,
        attempts: Math.max(0, job.attempts - 1),
        lastError: reason,
        runAfter: new Date(now.getTime() + safeDelayMs),
        finishedAt: null,
      },
    });
    if (updated.count !== 1) {
      throw new SideEffectLeaseLostError(`Novel side effect job ${job.id} defer state update was rejected.`);
    }
  }

  async markFailedOrDead(
    job: NovelSideEffectJob,
    error: unknown,
    options?: { forceDead?: boolean; now?: Date },
  ): Promise<NovelSideEffectJobStatus> {
    const now = options?.now ?? this.now();
    const nextStatus: NovelSideEffectJobStatus = options?.forceDead || job.attempts >= job.maxAttempts ? "dead" : "failed";
    const retryDelayMs = nextStatus === "failed"
      ? computeNovelSideEffectRetryDelayMs({
          attempt: job.attempts,
          baseMs: this.retryBaseMs,
          maxMs: this.retryMaxMs,
          jitterMs: this.retryJitterMs,
          random: this.random,
        })
      : 0;
    const updated = await this.db.novelSideEffectJob.updateMany({
      where: {
        id: job.id,
        status: "running",
        leaseOwner: job.leaseOwner,
        leaseExpiresAt: { gt: now },
      },
      data: {
        status: nextStatus,
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: toErrorMessage(error),
        runAfter: nextStatus === "failed" ? new Date(now.getTime() + retryDelayMs) : job.runAfter,
        finishedAt: nextStatus === "dead" ? now : null,
      },
    });
    if (updated.count !== 1) {
      throw new SideEffectLeaseLostError(`Novel side effect job ${job.id} failed state update was rejected.`);
    }
    return nextStatus;
  }

  async recoverExpiredRunningJobs(now = this.now()): Promise<number> {
    if (typeof this.db.novelSideEffectJob.findMany === "function") {
      const expired = await this.db.novelSideEffectJob.findMany({
        where: {
          status: "running",
          leaseExpiresAt: { lt: now },
        },
        select: {
          id: true,
          leaseOwner: true,
          attempts: true,
          maxAttempts: true,
        },
        take: 200,
      });
      let recovered = 0;
      for (const job of expired) {
        const exhausted = job.attempts >= job.maxAttempts;
        const updated = await this.db.novelSideEffectJob.updateMany({
          where: {
            id: job.id,
            status: "running",
            leaseOwner: job.leaseOwner,
            leaseExpiresAt: { lt: now },
          },
          data: exhausted
            ? {
                status: "dead",
                leaseOwner: null,
                leaseExpiresAt: null,
                finishedAt: now,
                lastError: "Novel side effect job exceeded max attempts after lease expiry.",
              }
            : {
                status: "failed",
                leaseOwner: null,
                leaseExpiresAt: null,
                runAfter: now,
                lastError: "Novel side effect worker restarted or lease expired; job requeued.",
              },
        });
        recovered += updated.count;
      }
      return recovered;
    }

    const updated = await this.db.novelSideEffectJob.updateMany({
      where: {
        status: "running",
        leaseExpiresAt: { lt: now },
      },
      data: {
        status: "failed",
        leaseOwner: null,
        leaseExpiresAt: null,
        runAfter: now,
        lastError: "Novel side effect worker restarted or lease expired; job requeued.",
      },
    });
    return updated.count;
  }
}

export const novelSideEffectJobService = new NovelSideEffectJobService();
