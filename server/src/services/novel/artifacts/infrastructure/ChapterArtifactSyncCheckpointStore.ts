import { Prisma } from "@prisma/client";
import { SideEffectLeaseLostError } from "../../../../events/sideEffects/NovelSideEffectJobTypes";
import { currentPolishScope, runPolishRecoverableTransaction } from "../../../../modules/novel/quality/polishPersistence";
import { lockProjectionSourceRow } from "../../../../modules/novel/quality/sourceRowLock";
import type { ArtifactSyncMode } from "../../novelCoreShared";
import { buildContentHash } from "../domain/ChapterSourceIdentity";
import { ARTIFACT_SYNC_RUNNING_STALE_MS, SOURCE_FRESHNESS_VERSION } from "../sourcePolicy";
import {
  assertSideEffectJobLeaseInTransaction,
  type ChapterProjectionSideEffectFence,
} from "./ChapterProjectionOutbox";
import { artifactPrisma as prisma, runWithChapterSource, StaleChapterSourceError } from "./ChapterSourceTransaction";

export type ArtifactSyncClaimStatus = "claimed" | "already_done" | "running";

export interface ArtifactSyncClaimReceipt {
  status: ArtifactSyncClaimStatus;
  claimedMetadataJson?: string;
}

export interface ChapterArtifactCheckpointKey {
  novelId: string;
  chapterId: string;
  contentHash: string;
  artifactType: string;
  syncMode: ArtifactSyncMode;
  saveEventId?: string;
}

export interface ChapterArtifactCheckpointMutationInput extends ChapterArtifactCheckpointKey {
  sourceType?: string | null;
  sourceStage?: string | null;
  metadata?: Record<string, unknown>;
  claimToken?: string;
  expectedRunningMetadataJson?: string;
  signal?: AbortSignal;
  sideEffectFence?: ChapterProjectionSideEffectFence;
  rethrowErrors?: boolean;
}

type CheckpointDbLike = Pick<typeof prisma, "chapter" | "chapterSummary" | "chapterArtifactSyncCheckpoint"> & {
  $executeRaw?: typeof prisma.$executeRaw;
  novelSideEffectJob?: {
    create: (args: any) => Promise<any>;
    findFirst?: (args: any) => Promise<any>;
    findMany?: (args: any) => Promise<any[]>;
    updateMany: (args: any) => Promise<{ count: number }>;
  };
};

function parseMetadata(metadataJson: string | null | undefined): Record<string, unknown> {
  if (!metadataJson?.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(metadataJson) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function hasSourceFreshnessVersion(metadata: Record<string, unknown>): boolean {
  return metadata.sourceFreshnessVersion === SOURCE_FRESHNESS_VERSION;
}

function matchesSaveEvent(metadata: Record<string, unknown>, saveEventId: string | undefined): boolean {
  if (!saveEventId) {
    return true;
  }
  return metadata.saveEventId === saveEventId;
}

function isUniqueConstraintError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    return true;
  }
  if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "P2002") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /UNIQUE constraint failed|duplicate key value violates unique constraint/i.test(message);
}

function buildCheckpointWhere(input: ChapterArtifactCheckpointKey) {
  return {
    novelId_chapterId_contentHash_artifactType_syncMode: {
      novelId: input.novelId,
      chapterId: input.chapterId,
      contentHash: input.contentHash,
      artifactType: input.artifactType,
      syncMode: input.syncMode,
    },
  };
}

export class ChapterArtifactSyncCheckpointStore {
  async readCompletedCheckpoint(
    input: ChapterArtifactCheckpointKey,
    db: CheckpointDbLike = prisma,
  ): Promise<{ completed: true; metadata: Record<string, unknown> } | { completed: false }> {
    const row = await db.chapterArtifactSyncCheckpoint.findUnique({
      where: buildCheckpointWhere(input),
      select: { status: true, metadataJson: true, updatedAt: true },
    });
    if (!row || row.status !== "succeeded") {
      return { completed: false };
    }
    const metadata = parseMetadata(row.metadataJson);
    if (!hasSourceFreshnessVersion(metadata) || !matchesSaveEvent(metadata, input.saveEventId)) {
      return { completed: false };
    }
    if (!(await this.hasCurrentDerivedSummary(input, row.updatedAt, db))) {
      return { completed: false };
    }
    return { completed: true, metadata };
  }

  async hasCompletedCheckpoint(input: ChapterArtifactCheckpointKey): Promise<boolean> {
    const result = await this.readCompletedCheckpoint(input);
    return result.completed;
  }

  async hasCurrentDerivedSummary(
    input: { novelId: string; chapterId: string; contentHash: string },
    completedAt: Date,
    db: CheckpointDbLike = prisma,
  ): Promise<boolean> {
    const [chapter, summary] = await Promise.all([
      db.chapter.findFirst({ where: { id: input.chapterId, novelId: input.novelId }, select: { content: true } }),
      db.chapterSummary.findUnique({ where: { chapterId: input.chapterId }, select: { sourceContentHash: true, updatedAt: true } }),
    ]);
    return Boolean(
      chapter
      && summary
      && buildContentHash(chapter.content ?? "") === input.contentHash
      && summary.sourceContentHash === input.contentHash
      && summary.updatedAt <= completedAt,
    );
  }

  async claimCheckpoint(input: ChapterArtifactCheckpointMutationInput): Promise<ArtifactSyncClaimStatus> {
    const receipt = await this.claimCheckpointWithReceipt(input);
    return receipt.status;
  }

  async claimCheckpointWithReceipt(
    input: ChapterArtifactCheckpointMutationInput,
  ): Promise<ArtifactSyncClaimReceipt> {
    const now = input.sideEffectFence?.now ? input.sideEffectFence.now() : new Date();
    const metadataJson = JSON.stringify({
      ...(input.metadata ?? {}),
      ...(input.saveEventId ? { saveEventId: input.saveEventId } : {}),
      ...(input.claimToken ? { claimToken: input.claimToken } : {}),
      ...(input.sideEffectFence
        ? {
            leaseJobId: input.sideEffectFence.jobId,
            leaseOwner: input.sideEffectFence.leaseOwner,
          }
        : {}),
    });

    const runAttempt = async (db: CheckpointDbLike): Promise<ArtifactSyncClaimReceipt> => {
      if (input.sideEffectFence) {
        // Global lock order: Chapter -> NovelSideEffectJob -> ChapterArtifactSyncCheckpoint.
        // Acquiring Chapter lock BEFORE Job avoids PostgreSQL FK deadlock against chapter deletion.
        const locked = await lockProjectionSourceRow(db as any, "chapter", input.chapterId, input.novelId);
        if (locked === 0) {
          throw new StaleChapterSourceError(input.chapterId);
        }
        await assertSideEffectJobLeaseInTransaction(db, input.sideEffectFence);
      }
      const existing = await db.chapterArtifactSyncCheckpoint.findUnique({
        where: buildCheckpointWhere(input),
        select: { status: true, updatedAt: true, metadataJson: true },
      });
      if (!existing) {
        await db.chapterArtifactSyncCheckpoint.create({
          data: {
            novelId: input.novelId,
            chapterId: input.chapterId,
            contentHash: input.contentHash,
            artifactType: input.artifactType,
            syncMode: input.syncMode,
            status: "running",
            sourceType: input.sourceType ?? null,
            sourceStage: input.sourceStage ?? null,
            metadataJson,
          },
        });
        return { status: "claimed", claimedMetadataJson: metadataJson };
      }

      const existingMetadata = parseMetadata(existing.metadataJson);
      if (
        existing.status === "succeeded"
        && hasSourceFreshnessVersion(existingMetadata)
        && matchesSaveEvent(existingMetadata, input.saveEventId)
        && await this.hasCurrentDerivedSummary(input, existing.updatedAt, db)
      ) {
        return { status: "already_done" };
      }

      if (existing.status === "running") {
        const canReclaim = await this.canReclaimRunningCheckpoint(existing, existingMetadata, input, now, db);
        if (!canReclaim) {
          return { status: "running" };
        }
      }

      // CAS strictly on TEXT columns (`status`, `metadataJson`) instead of `updatedAt` so
      // legacy SQLite integer epoch timestamps and Prisma ISO timestamps never mismatch.
      const claimed = await db.chapterArtifactSyncCheckpoint.updateMany({
        where: {
          novelId: input.novelId,
          chapterId: input.chapterId,
          contentHash: input.contentHash,
          artifactType: input.artifactType,
          syncMode: input.syncMode,
          status: existing.status,
          metadataJson: existing.metadataJson,
        },
        data: {
          status: "running",
          sourceType: input.sourceType ?? null,
          sourceStage: input.sourceStage ?? null,
          metadataJson,
          updatedAt: now,
        },
      });
      return claimed.count > 0
        ? { status: "claimed", claimedMetadataJson: metadataJson }
        : { status: "running" };
    };

    // Retry once on concurrent insert race (`P2002`) in a fresh transaction so PostgreSQL
    // never executes subsequent queries inside an aborted transaction.
    // Inside PolishScope, attempt 0 uses a recoverable journal transaction so a rolled-back
    // P2002 race retries cleanly without poisoning active.failure / captureComplete.
    const inPolish = Boolean(currentPolishScope());
    const requiresTransaction = Boolean(input.sideEffectFence || inPolish);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        if (inPolish && attempt === 0) {
          return await runPolishRecoverableTransaction(
            (tx) => runAttempt(tx as unknown as CheckpointDbLike),
            isUniqueConstraintError,
          );
        }
        if (requiresTransaction) {
          return await prisma.$transaction((tx) => runAttempt(tx as unknown as CheckpointDbLike));
        }
        return await runAttempt(prisma);
      } catch (error) {
        if (attempt === 0 && isUniqueConstraintError(error)) {
          continue;
        }
        throw error;
      }
    }
    return { status: "running" };
  }

  private async canReclaimRunningCheckpoint(
    existing: { updatedAt: Date },
    existingMetadata: Record<string, unknown>,
    input: ChapterArtifactCheckpointMutationInput,
    now: Date,
    db: CheckpointDbLike,
  ): Promise<boolean> {
    const existingLeaseJobId = typeof existingMetadata.leaseJobId === "string" && existingMetadata.leaseJobId.trim()
      ? existingMetadata.leaseJobId
      : null;
    const existingLeaseOwner = typeof existingMetadata.leaseOwner === "string" && existingMetadata.leaseOwner.trim()
      ? existingMetadata.leaseOwner
      : null;

    // 1. Reclaimed by a fresh attempt of the SAME durable job whose live lease we just proved.
    if (
      input.sideEffectFence
      && existingLeaseJobId === input.sideEffectFence.jobId
      && existingLeaseOwner !== input.sideEffectFence.leaseOwner
    ) {
      return true;
    }

    // 2. Existing checkpoint belonged to another durable job: reclaim immediately once that job
    //    is no longer running with an unexpired lease (e.g. crashed/expired/superseded).
    if (existingLeaseJobId && db.novelSideEffectJob?.findFirst) {
      if (input.sideEffectFence && existingLeaseJobId === input.sideEffectFence.jobId) {
        return false;
      }
      const holderJob = await db.novelSideEffectJob.findFirst({
        where: {
          id: existingLeaseJobId,
          status: "running",
          leaseExpiresAt: { gt: now },
        },
        select: { id: true },
      });
      if (!holderJob) {
        return true;
      }
      return false;
    }

    // 3. Inline (non-leased) running checkpoint:
    //    If this caller is a newer durable job created AFTER that inline checkpoint started,
    //    the inline run belongs to an earlier save event and can be reclaimed immediately.
    if (input.sideEffectFence && db.novelSideEffectJob?.findFirst) {
      const currentJob = await db.novelSideEffectJob.findFirst({
        where: { id: input.sideEffectFence.jobId },
        select: { createdAt: true },
      });
      if (currentJob?.createdAt && existing.updatedAt.getTime() < currentJob.createdAt.getTime()) {
        return true;
      }
    }
    const staleBefore = new Date(now.getTime() - ARTIFACT_SYNC_RUNNING_STALE_MS);
    return existing.updatedAt <= staleBefore;
  }

  async markCheckpoint(input: ChapterArtifactCheckpointMutationInput): Promise<void> {
    const metadataJson = JSON.stringify({
      ...(input.metadata ?? {}),
      ...(input.saveEventId ? { saveEventId: input.saveEventId } : {}),
      ...(input.claimToken ? { claimToken: input.claimToken } : {}),
      ...(input.sideEffectFence
        ? {
            leaseJobId: input.sideEffectFence.jobId,
            leaseOwner: input.sideEffectFence.leaseOwner,
          }
        : {}),
      sourceFreshnessVersion: SOURCE_FRESHNESS_VERSION,
    });
    const now = input.sideEffectFence?.now ? input.sideEffectFence.now() : new Date();
    await runWithChapterSource({
      novelId: input.novelId,
      chapterId: input.chapterId,
      contentHash: input.contentHash,
      signal: input.signal,
      sideEffectFence: input.sideEffectFence,
    }, async () => {
      if (input.claimToken) {
        if (input.expectedRunningMetadataJson === undefined) {
          throw new SideEffectLeaseLostError(
            `Checkpoint ${input.artifactType} for chapter ${input.chapterId} cannot commit without claim receipt.`,
          );
        }
        const updated = await prisma.chapterArtifactSyncCheckpoint.updateMany({
          where: {
            novelId: input.novelId,
            chapterId: input.chapterId,
            contentHash: input.contentHash,
            artifactType: input.artifactType,
            syncMode: input.syncMode,
            status: "running",
            metadataJson: input.expectedRunningMetadataJson,
          },
          data: {
            status: "succeeded",
            sourceType: input.sourceType ?? null,
            sourceStage: input.sourceStage ?? null,
            metadataJson,
            updatedAt: now,
          },
        });
        if (updated.count !== 1) {
          throw new SideEffectLeaseLostError(
            `Checkpoint ${input.artifactType} for chapter ${input.chapterId} lost claim ownership before commit.`,
          );
        }
        return;
      }

      await prisma.chapterArtifactSyncCheckpoint.upsert({
        where: buildCheckpointWhere(input),
        create: {
          novelId: input.novelId,
          chapterId: input.chapterId,
          contentHash: input.contentHash,
          artifactType: input.artifactType,
          syncMode: input.syncMode,
          status: "succeeded",
          sourceType: input.sourceType ?? null,
          sourceStage: input.sourceStage ?? null,
          metadataJson,
        },
        update: {
          status: "succeeded",
          sourceType: input.sourceType ?? null,
          sourceStage: input.sourceStage ?? null,
          metadataJson,
          updatedAt: now,
        },
      });
    }).catch((error) => {
      input.signal?.throwIfAborted();
      if (
        error instanceof StaleChapterSourceError
        || error instanceof SideEffectLeaseLostError
        || input.rethrowErrors
      ) {
        throw error;
      }
      console.warn("[chapter-artifact-background-sync] checkpoint write failed", {
        novelId: input.novelId,
        chapterId: input.chapterId,
        artifactType: input.artifactType,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  async markCheckpointFailed(input: ChapterArtifactCheckpointMutationInput): Promise<void> {
    if (input.claimToken && input.expectedRunningMetadataJson === undefined) {
      // Never loosen a tokenized failure transition into an unconstrained status="running" update.
      return;
    }
    const now = input.sideEffectFence?.now ? input.sideEffectFence.now() : new Date();
    await prisma.chapterArtifactSyncCheckpoint.updateMany({
      where: {
        novelId: input.novelId,
        chapterId: input.chapterId,
        contentHash: input.contentHash,
        artifactType: input.artifactType,
        syncMode: input.syncMode,
        status: "running",
        ...(input.expectedRunningMetadataJson !== undefined
          ? { metadataJson: input.expectedRunningMetadataJson }
          : {}),
      },
      data: {
        status: "failed",
        sourceType: input.sourceType ?? null,
        sourceStage: input.sourceStage ?? null,
        metadataJson: JSON.stringify({
          ...(input.metadata ?? {}),
          ...(input.saveEventId ? { saveEventId: input.saveEventId } : {}),
          sourceFreshnessVersion: SOURCE_FRESHNESS_VERSION,
        }),
        updatedAt: now,
      },
    }).catch(() => null);
  }
}
