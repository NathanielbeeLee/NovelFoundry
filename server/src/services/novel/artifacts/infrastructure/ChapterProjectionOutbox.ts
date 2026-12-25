import crypto from "node:crypto";
import type { ContentProvenance } from "@novelfoundry/shared/types/canonicalState";
import { buildContentHash } from "../domain/ChapterSourceIdentity";
import {
  NOVEL_SIDE_EFFECT_PAYLOAD_VERSION,
  SideEffectLeaseLostError,
  type ChapterProjectionSyncPayload,
} from "../../../../events/sideEffects/NovelSideEffectJobTypes";

export type SideEffectJobTxLike = {
  novelSideEffectJob?: {
    create: (args: any) => Promise<any>;
    findFirst?: (args: any) => Promise<any>;
    findMany?: (args: any) => Promise<any[]>;
    updateMany: (args: any) => Promise<{ count: number }>;
  };
};

export interface ChapterProjectionOutboxInput {
  novelId: string;
  chapterId: string;
  saveEventId?: string;
  content: string;
  artifactSyncMode?: "adaptive" | "strict" | "deferred";
  contentProvenance?: ContentProvenance;
  provider?: string;
  model?: string;
  temperature?: number;
}

export interface ChapterProjectionSideEffectFence {
  jobId: string;
  leaseOwner: string;
  now?: () => Date;
}

let wakeupHook: (() => void) | null = null;

export function registerChapterProjectionOutboxWakeup(hook: () => void): void {
  wakeupHook = hook;
}

export function notifyChapterProjectionOutbox(): void {
  try {
    wakeupHook?.();
  } catch {
    // Non-blocking worker nudge.
  }
}

export function buildChapterProjectionScopePrefix(novelId: string, chapterId: string): string {
  return `chapter.projectionSync:${novelId}:${chapterId}:`;
}

export function buildChapterProjectionIdempotencyKey(
  novelId: string,
  chapterId: string,
  saveEventId: string,
): string {
  return `${buildChapterProjectionScopePrefix(novelId, chapterId)}${saveEventId}`;
}

export interface CheckpointProvenanceCandidate {
  status: string;
  updatedAt: Date | string;
  metadataJson: string | null;
}

/**
 * Shared provenance resolution rule across snapshot creation, snapshot restore,
 * manual projection fallback, and polish undo:
 * - Only a `succeeded` checkpoint may vouch for `confirmed`.
 * - Non-succeeded (`failed`/`running`) checkpoints may assert `debt` when at least
 *   as recent as the newest succeeded checkpoint, but can NEVER vouch for `confirmed`.
 */
export function resolveProvenanceFromCheckpoints(
  checkpoints: CheckpointProvenanceCandidate[],
): ContentProvenance | undefined {
  let newestSucceeded: { provenance: ContentProvenance; updatedAtMs: number } | null = null;
  let newestNonSucceededDebtMs = -1;
  for (const checkpoint of checkpoints) {
    if (!checkpoint.metadataJson) {
      continue;
    }
    let parsed: { contentProvenance?: unknown };
    try {
      parsed = JSON.parse(checkpoint.metadataJson) as { contentProvenance?: unknown };
    } catch {
      continue;
    }
    if (parsed?.contentProvenance !== "debt" && parsed?.contentProvenance !== "confirmed") {
      continue;
    }
    const updatedAtMs = checkpoint.updatedAt instanceof Date
      ? checkpoint.updatedAt.getTime()
      : new Date(String(checkpoint.updatedAt)).getTime();
    if (checkpoint.status === "succeeded") {
      if (!newestSucceeded || updatedAtMs > newestSucceeded.updatedAtMs) {
        newestSucceeded = { provenance: parsed.contentProvenance, updatedAtMs };
      }
    } else if (parsed.contentProvenance === "debt" && updatedAtMs > newestNonSucceededDebtMs) {
      newestNonSucceededDebtMs = updatedAtMs;
    }
  }
  if (
    newestNonSucceededDebtMs >= 0
    && (!newestSucceeded || newestNonSucceededDebtMs >= newestSucceeded.updatedAtMs)
  ) {
    return "debt";
  }
  return newestSucceeded?.provenance;
}

export function createChapterSaveEventId(): string {
  return crypto.randomUUID();
}

function parseProjectionPayload(
  payloadJson: string | null | undefined,
): Partial<ChapterProjectionSyncPayload> | null {
  if (!payloadJson?.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(payloadJson) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Partial<ChapterProjectionSyncPayload>)
      : null;
  } catch {
    return null;
  }
}

function parsePayloadContentHash(payloadJson: string | null | undefined): string | null {
  const parsed = parseProjectionPayload(payloadJson);
  return typeof parsed?.contentHash === "string" ? parsed.contentHash : null;
}

const SYNC_MODE_RANK: Record<"deferred" | "adaptive" | "strict", number> = {
  deferred: 1,
  adaptive: 2,
  strict: 3,
};

function syncModeCovers(
  actual: unknown,
  required: "deferred" | "adaptive" | "strict" | undefined,
): boolean {
  if (!required) {
    return true;
  }
  const normalizedActual = actual === "strict" || actual === "deferred" || actual === "adaptive"
    ? actual
    : "adaptive";
  return SYNC_MODE_RANK[normalizedActual] >= SYNC_MODE_RANK[required];
}

/**
 * Supersedes prior pending/failed/running projection sync jobs for this exact chapter inside
 * the same prose-mutating transaction, revoking their lease so an older A1 worker cannot
 * commit late even if prose later reverts to A3 with the same contentHash.
 *
 * Uses exact JS prefix matching after SQL pre-filtering to avoid SQLite LIKE wildcard
 * collisions when chapter IDs contain `_` or `%`.
 */
export async function supersedePendingChapterProjectionJobs(
  tx: SideEffectJobTxLike,
  novelId: string,
  chapterId: string,
  reason = "superseded_by_newer_save_event",
  options: { excludeContentHash?: string } = {},
): Promise<number> {
  if (!tx.novelSideEffectJob) {
    return 0;
  }
  const prefix = buildChapterProjectionScopePrefix(novelId, chapterId);
  if (typeof tx.novelSideEffectJob.findMany === "function") {
    const candidates = await tx.novelSideEffectJob.findMany({
      where: {
        novelId,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: prefix },
        status: { in: ["pending", "failed", "running"] },
      },
      select: {
        id: true,
        idempotencyKey: true,
        status: true,
        attempts: true,
        payloadJson: true,
      },
    });
    const exactPendingOrRunningIds: string[] = [];
    const exactFailedIds: string[] = [];
    for (const row of candidates as Array<{ id: string; idempotencyKey: string; status?: string; attempts?: number; payloadJson?: string }>) {
      if (
        typeof row.idempotencyKey !== "string"
        || !row.idempotencyKey.startsWith(prefix)
        || (options.excludeContentHash && parsePayloadContentHash(row.payloadJson) === options.excludeContentHash)
      ) {
        continue;
      }
      if (row.status === "failed" || (typeof row.attempts === "number" && row.attempts > 0)) {
        exactFailedIds.push(row.id);
      } else {
        exactPendingOrRunningIds.push(row.id);
      }
    }
    if (exactPendingOrRunningIds.length === 0 && exactFailedIds.length === 0) {
      return 0;
    }
    let totalCount = 0;
    const finishedAt = new Date();
    if (exactPendingOrRunningIds.length > 0) {
      const result = await tx.novelSideEffectJob.updateMany({
        where: {
          id: { in: exactPendingOrRunningIds },
          status: { in: ["pending", "failed", "running"] },
        },
        data: {
          status: "succeeded",
          leaseOwner: null,
          leaseExpiresAt: null,
          lastError: reason,
          finishedAt,
        },
      });
      totalCount += result.count;
    }
    if (exactFailedIds.length > 0) {
      const failedReason = reason.startsWith("superseded_by_polish_revision:") ? `${reason}:failed` : reason;
      const result = await tx.novelSideEffectJob.updateMany({
        where: {
          id: { in: exactFailedIds },
          status: { in: ["pending", "failed", "running"] },
        },
        data: {
          status: "succeeded",
          leaseOwner: null,
          leaseExpiresAt: null,
          lastError: failedReason,
          finishedAt,
        },
      });
      totalCount += result.count;
    }
    return totalCount;
  }

  const result = await tx.novelSideEffectJob.updateMany({
    where: {
      novelId,
      jobType: "chapter.projectionSync",
      idempotencyKey: { startsWith: prefix },
      status: { in: ["pending", "failed", "running"] },
    },
    data: {
      status: "succeeded",
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: reason,
      finishedAt: new Date(),
    },
  });
  return result.count;
}

/**
 * Atomically supersedes prior projection jobs for the chapter and enqueues a new durable
 * `chapter.projectionSync` outbox job in the caller's prose-save transaction.
 * Blank prose supersedes older jobs without enqueuing AI extraction.
 */
export async function enqueueChapterProjectionSyncInTransaction(
  tx: SideEffectJobTxLike,
  input: ChapterProjectionOutboxInput,
): Promise<{ saveEventId: string; idempotencyKey: string } | null> {
  if (!tx.novelSideEffectJob) {
    return null;
  }
  await supersedePendingChapterProjectionJobs(tx, input.novelId, input.chapterId);
  if (!input.content.trim()) {
    return null;
  }
  const saveEventId = input.saveEventId?.trim() || createChapterSaveEventId();
  const contentHash = buildContentHash(input.content);
  const idempotencyKey = buildChapterProjectionIdempotencyKey(input.novelId, input.chapterId, saveEventId);
  const payload: ChapterProjectionSyncPayload = {
    novelId: input.novelId,
    chapterId: input.chapterId,
    saveEventId,
    contentHash,
    artifactSyncMode: input.artifactSyncMode ?? "adaptive",
    ...(input.contentProvenance ? { contentProvenance: input.contentProvenance } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(typeof input.temperature === "number" ? { temperature: input.temperature } : {}),
  };
  await tx.novelSideEffectJob.create({
    data: {
      novelId: input.novelId,
      jobType: "chapter.projectionSync",
      status: "pending",
      idempotencyKey,
      payloadVersion: NOVEL_SIDE_EFFECT_PAYLOAD_VERSION,
      payloadJson: JSON.stringify(payload),
      attempts: 0,
      maxAttempts: 5,
      runAfter: new Date(),
    },
  });
  return { saveEventId, idempotencyKey };
}

/**
 * Verifies and row-locks the active, non-expired side-effect job lease inside the
 * derived-artifact or checkpoint transaction. If a newer save event superseded the job,
 * another worker reclaimed it, or the lease expired, throws SideEffectLeaseLostError.
 */
export async function assertSideEffectJobLeaseInTransaction(
  tx: SideEffectJobTxLike,
  fence: ChapterProjectionSideEffectFence,
): Promise<void> {
  if (!tx.novelSideEffectJob) {
    return;
  }
  const now = fence.now ? fence.now() : new Date();
  const updated = await tx.novelSideEffectJob.updateMany({
    where: {
      id: fence.jobId,
      status: "running",
      leaseOwner: fence.leaseOwner,
      leaseExpiresAt: { gt: now },
    },
    data: {
      updatedAt: now,
    },
  });
  if (updated.count !== 1) {
    throw new SideEffectLeaseLostError(
      `Side-effect job ${fence.jobId} lost lease, expired, or was superseded before commit.`,
    );
  }
}

export interface ChapterProjectionOutboxJobRecord {
  id: string;
  idempotencyKey: string;
  status: string;
  attempts: number;
  lastError: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  payload: Partial<ChapterProjectionSyncPayload>;
}

/**
 * Finds the newest `chapter.projectionSync` outbox job for an exact chapter, optionally
 * filtering by status set and/or matching contentHash while paginating past SQLite LIKE wildcards.
 */
export async function findLatestChapterProjectionOutboxJob(
  db: SideEffectJobTxLike,
  novelId: string,
  chapterId: string,
  options: {
    statuses?: string[];
    matchingContentHash?: string;
    excludeSuperseded?: boolean;
    lastError?: string;
    lastErrorPrefix?: string;
  } = {},
): Promise<ChapterProjectionOutboxJobRecord | null> {
  if (!db.novelSideEffectJob) {
    return null;
  }
  const prefix = buildChapterProjectionScopePrefix(novelId, chapterId);
  type RawRow = {
    id: string;
    idempotencyKey: string;
    status: string;
    attempts?: number;
    lastError: string | null;
    createdAt: Date;
    finishedAt: Date | null;
    payloadJson: string;
  };
  const matchesRow = (row: RawRow): ChapterProjectionOutboxJobRecord | null => {
    if (typeof row.idempotencyKey !== "string" || !row.idempotencyKey.startsWith(prefix)) {
      return null;
    }
    if (options.excludeSuperseded && row.status === "succeeded" && row.lastError != null) {
      return null;
    }
    if (options.lastError !== undefined && row.lastError !== options.lastError) {
      return null;
    }
    if (
      options.lastErrorPrefix !== undefined
      && (typeof row.lastError !== "string"
        || (row.lastError !== options.lastErrorPrefix && !row.lastError.startsWith(`${options.lastErrorPrefix}:`)))
    ) {
      return null;
    }
    const payload = parseProjectionPayload(row.payloadJson) ?? {};
    if (options.matchingContentHash && payload.contentHash !== options.matchingContentHash) {
      return null;
    }
    return {
      id: row.id,
      idempotencyKey: row.idempotencyKey,
      status: row.status,
      attempts: typeof row.attempts === "number" ? row.attempts : 0,
      lastError: row.lastError ?? null,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt ?? null,
      payload,
    };
  };

  if (typeof db.novelSideEffectJob.findMany === "function") {
    const pageSize = 50;
    let skip = 0;
    while (true) {
      const rows = await db.novelSideEffectJob.findMany({
        where: {
          novelId,
          jobType: "chapter.projectionSync",
          idempotencyKey: { startsWith: prefix },
          ...(options.statuses ? { status: { in: options.statuses } } : {}),
          ...(options.lastError !== undefined ? { lastError: options.lastError } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: {
          id: true,
          idempotencyKey: true,
          status: true,
          attempts: true,
          lastError: true,
          createdAt: true,
          finishedAt: true,
          payloadJson: true,
        },
        take: pageSize,
        skip,
      });
      for (const row of rows as RawRow[]) {
        const matched = matchesRow(row);
        if (matched) {
          return matched;
        }
      }
      if (rows.length < pageSize) {
        break;
      }
      skip += pageSize;
    }
    return null;
  }

  if (typeof db.novelSideEffectJob.findFirst === "function") {
    const row = await db.novelSideEffectJob.findFirst({
      where: {
        novelId,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: prefix },
        ...(options.statuses ? { status: { in: options.statuses } } : {}),
        ...(options.lastError !== undefined ? { lastError: options.lastError } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        idempotencyKey: true,
        status: true,
        attempts: true,
        lastError: true,
        createdAt: true,
        finishedAt: true,
        payloadJson: true,
      },
    });
    return row ? matchesRow(row as RawRow) : null;
  }
  return null;
}

export async function findLatestActiveChapterProjectionOutboxJob(
  db: SideEffectJobTxLike,
  novelId: string,
  chapterId: string,
): Promise<ChapterProjectionOutboxJobRecord | null> {
  return findLatestChapterProjectionOutboxJob(db, novelId, chapterId, {
    statuses: ["pending", "running", "failed"],
  });
}

export function projectionSyncModeCovers(
  actual: unknown,
  required: "deferred" | "adaptive" | "strict" | undefined,
): boolean {
  return syncModeCovers(actual, required);
}

export interface ChapterProjectionCoverageOptions {
  chapterUpdatedAt?: Date;
  requiredSyncMode?: "deferred" | "adaptive" | "strict";
  activeOnly?: boolean;
}

/**
 * Checks whether a durable `chapter.projectionSync` outbox job already covers this exact
 * chapter and contentHash (paginating past any SQLite LIKE `_`/`%` wildcard collisions).
 */
export async function hasCoveredChapterProjectionOutboxJob(
  db: SideEffectJobTxLike,
  novelId: string,
  chapterId: string,
  contentHash: string,
  chapterUpdatedAtOrOptions?: Date | ChapterProjectionCoverageOptions,
): Promise<"active" | "completed" | "none"> {
  if (!db.novelSideEffectJob) {
    return "none";
  }
  const options: ChapterProjectionCoverageOptions = chapterUpdatedAtOrOptions instanceof Date
    ? { chapterUpdatedAt: chapterUpdatedAtOrOptions }
    : (chapterUpdatedAtOrOptions ?? {});
  const prefix = buildChapterProjectionScopePrefix(novelId, chapterId);
  type JobCoverageRow = {
    idempotencyKey: string;
    status: string;
    payloadJson: string;
    lastError: string | null;
    finishedAt: Date | null;
  };
  let latest: JobCoverageRow | null = null;
  if (typeof db.novelSideEffectJob.findMany === "function") {
    const pageSize = 50;
    let skip = 0;
    while (true) {
      const rows = await db.novelSideEffectJob.findMany({
        where: {
          novelId,
          jobType: "chapter.projectionSync",
          idempotencyKey: { startsWith: prefix },
          ...(options.activeOnly ? { status: { in: ["pending", "running", "failed"] } } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: {
          idempotencyKey: true,
          status: true,
          payloadJson: true,
          lastError: true,
          finishedAt: true,
        },
        take: pageSize,
        skip,
      });
      const match = rows.find((row: JobCoverageRow) => (
        typeof row.idempotencyKey === "string" && row.idempotencyKey.startsWith(prefix)
      ));
      if (match) {
        latest = match;
        break;
      }
      if (rows.length < pageSize) {
        break;
      }
      skip += pageSize;
    }
  } else if (typeof db.novelSideEffectJob.findFirst === "function") {
    const row = await db.novelSideEffectJob.findFirst({
      where: {
        novelId,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: prefix },
        ...(options.activeOnly ? { status: { in: ["pending", "running", "failed"] } } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        idempotencyKey: true,
        status: true,
        payloadJson: true,
        lastError: true,
        finishedAt: true,
      },
    });
    latest = row && typeof row.idempotencyKey === "string" && row.idempotencyKey.startsWith(prefix) ? row : null;
  }
  if (!latest) {
    return "none";
  }
  const payload = parseProjectionPayload(latest.payloadJson);
  if (payload?.contentHash !== contentHash) {
    return "none";
  }
  if (!syncModeCovers(payload.artifactSyncMode, options.requiredSyncMode)) {
    return "none";
  }
  if (latest.status === "pending" || latest.status === "running" || latest.status === "failed") {
    return "active";
  }
  if (options.activeOnly) {
    return "none";
  }
  if (
    latest.status === "succeeded"
    && latest.lastError == null
    && (!options.chapterUpdatedAt || !latest.finishedAt || latest.finishedAt.getTime() >= options.chapterUpdatedAt.getTime())
  ) {
    return "completed";
  }
  return "none";
}
