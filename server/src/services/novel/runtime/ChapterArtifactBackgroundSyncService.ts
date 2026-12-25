import crypto from "node:crypto";
import type { ContentProvenance } from "@novelfoundry/shared/types/canonicalState";
import {
  SideEffectDeferRetryError,
  SideEffectLeaseLostError,
} from "../../../events/sideEffects/NovelSideEffectJobTypes";
import { payoffLedgerSyncService } from "../../payoff/PayoffLedgerSyncService";
import {
  artifactPrisma as prisma,
  type ChapterProjectionSideEffectFence,
} from "../artifacts/persistence";
import { buildContentHash, ChapterArtifactDeltaService, StaleChapterSourceError } from "../artifacts";
import {
  ChapterArtifactSyncCheckpointStore,
  type ArtifactSyncClaimReceipt,
  type ArtifactSyncClaimStatus,
  type ChapterArtifactCheckpointKey,
  type ChapterArtifactCheckpointMutationInput,
} from "../artifacts/infrastructure/ChapterArtifactSyncCheckpointStore";
import {
  parsePipelinePayload,
  stringifyPipelinePayload,
} from "../pipelineJobState";
import type {
  ArtifactSyncMode,
  PipelineBackgroundSyncActivity,
  PipelineBackgroundSyncKind,
  PipelinePayload,
} from "../novelCoreShared";

interface ChapterBackgroundSyncContext {
  chapterId: string;
  chapterOrder: number;
  chapterTitle: string;
}

export interface ChapterArtifactBackgroundSyncOptions {
  signal?: AbortSignal;
  artifactSyncMode?: ArtifactSyncMode;
  provider?: string;
  model?: string;
  temperature?: number;
  contentProvenance?: ContentProvenance;
  saveEventId?: string;
  expectedContentHash?: string;
  sideEffectFence?: ChapterProjectionSideEffectFence;
  rethrowErrors?: boolean;
}

const DEFAULT_ARTIFACT_SYNC_MODE: ArtifactSyncMode = "adaptive";
const DEFERRED_SYNC_DELAY_MS = 5000;

export class ChapterArtifactBackgroundSyncService {
  private artifactDeltaService: ChapterArtifactDeltaService | null = null;
  private readonly checkpointStore = new ChapterArtifactSyncCheckpointStore();
  private readonly activeSyncKeys = new Set<string>();

  scheduleChapterSync(
    novelId: string,
    chapterId: string,
    content: string,
    options: ChapterArtifactBackgroundSyncOptions = {},
  ): void {
    const artifactSyncMode = options.artifactSyncMode ?? DEFAULT_ARTIFACT_SYNC_MODE;
    const delayMs = artifactSyncMode === "deferred" ? DEFERRED_SYNC_DELAY_MS : 0;
    const runOptions: ChapterArtifactBackgroundSyncOptions = {
      ...options,
      artifactSyncMode,
    };
    const run = () => {
      void this.runChapterSyncNow(novelId, chapterId, content, runOptions).catch(() => undefined);
    };
    if (delayMs > 0) {
      setTimeout(run, delayMs).unref?.();
      return;
    }
    run();
  }

  async runChapterSyncNow(
    novelId: string,
    chapterId: string,
    content: string,
    options: ChapterArtifactBackgroundSyncOptions = {},
  ): Promise<void> {
    options.signal?.throwIfAborted();
    const artifactSyncMode = options.artifactSyncMode ?? DEFAULT_ARTIFACT_SYNC_MODE;
    const contentHash = buildContentHash(content);
    if (options.expectedContentHash && contentHash !== options.expectedContentHash) {
      return;
    }
    const chapterKey = `${novelId}:${chapterId}:${artifactSyncMode}`;
    const syncKey = `${chapterKey}:${contentHash}:${options.saveEventId ?? "legacy"}`;
    if (this.activeSyncKeys.has(syncKey)) {
      if (options.rethrowErrors) {
        throw new SideEffectDeferRetryError(
          `Chapter projection sync ${syncKey} is already executing in this process.`,
          5_000,
        );
      }
      return;
    }
    this.activeSyncKeys.add(syncKey);
    try {
      await this.runChapterSync(novelId, chapterId, content, artifactSyncMode, contentHash, options);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof SideEffectLeaseLostError || error instanceof SideEffectDeferRetryError) {
        throw error;
      }
      if (error instanceof StaleChapterSourceError) {
        if (!options.rethrowErrors) {
          return;
        }
        if (await this.shouldRetryStaleChapterSource(novelId, chapterId, contentHash, error)) {
          throw error;
        }
        return;
      }
      if (options.rethrowErrors) {
        throw error;
      }
      console.warn("[chapter-artifact-background-sync] background sync failed", {
        novelId,
        chapterId,
        artifactSyncMode,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.activeSyncKeys.delete(syncKey);
    }
  }

  private async shouldRetryStaleChapterSource(
    novelId: string,
    chapterId: string,
    contentHash: string,
    error: StaleChapterSourceError,
  ): Promise<boolean> {
    if (error.chapterId !== chapterId) {
      // An upstream dependency chapter changed during extraction; retry with fresh read set.
      return true;
    }
    const latest = await prisma.chapter.findFirst({
      where: { id: chapterId, novelId },
      select: { content: true },
    });
    if (!latest || buildContentHash(latest.content ?? "") !== contentHash) {
      // Chapter was deleted or prose was superseded by a newer edit; end cleanly.
      return false;
    }
    // Prose hash is unchanged, so only chapter metadata (updatedAt/title/lock) shifted; retry.
    return true;
  }

  private async readCompletedCheckpointOnce(
    key: ChapterArtifactCheckpointKey,
  ): Promise<{ completed: true; metadata: Record<string, unknown> } | { completed: false }> {
    const isCustomOverride = this.hasCompletedCheckpoint
      !== ChapterArtifactBackgroundSyncService.prototype.hasCompletedCheckpoint;
    if (isCustomOverride) {
      const done = await this.hasCompletedCheckpoint(key);
      if (!done) {
        return { completed: false };
      }
      const loaded = await this.checkpointStore.readCompletedCheckpoint(key);
      return loaded.completed ? loaded : { completed: true, metadata: {} };
    }
    return this.checkpointStore.readCompletedCheckpoint(key);
  }

  private async claimStageCheckpoint(
    input: ChapterArtifactCheckpointMutationInput,
  ): Promise<ArtifactSyncClaimReceipt> {
    const isCustomOverride = this.claimCheckpoint
      !== ChapterArtifactBackgroundSyncService.prototype.claimCheckpoint;
    if (isCustomOverride) {
      const status = await this.claimCheckpoint(input);
      return { status };
    }
    return this.checkpointStore.claimCheckpointWithReceipt(input);
  }

  private async runChapterSync(
    novelId: string,
    chapterId: string,
    content: string,
    artifactSyncMode: ArtifactSyncMode,
    contentHash: string,
    options: ChapterArtifactBackgroundSyncOptions,
  ): Promise<void> {
    const chapter = await prisma.chapter.findFirst({
      where: { id: chapterId, novelId },
      select: { id: true, order: true, title: true, content: true },
    });
    if (!chapter || buildContentHash(chapter.content ?? "") !== contentHash) {
      return;
    }
    const context: ChapterBackgroundSyncContext = {
      chapterId,
      chapterOrder: chapter.order,
      chapterTitle: chapter.title,
    };

    const deltaKey: ChapterArtifactCheckpointKey = {
      novelId,
      chapterId,
      contentHash,
      artifactType: "artifact_delta",
      syncMode: artifactSyncMode,
      saveEventId: options.saveEventId,
    };

    let requiresFullReconcileFromDelta = false;
    const deltaCompletion = await this.readCompletedCheckpointOnce(deltaKey);
    if (deltaCompletion.completed) {
      requiresFullReconcileFromDelta = Boolean(deltaCompletion.metadata.requiresFullReconcile);
    } else {
      const deltaClaimToken = crypto.randomUUID();
      const deltaReceipt = await this.claimStageCheckpoint({
        ...deltaKey,
        claimToken: deltaClaimToken,
        sideEffectFence: options.sideEffectFence,
        sourceType: "chapter_background_sync",
        sourceStage: "chapter_execution",
        metadata: {
          reason: "artifact_delta_started",
          contentProvenance: options.contentProvenance ?? "confirmed",
        },
      });
      if (deltaReceipt.status === "already_done") {
        const reloaded = await this.checkpointStore.readCompletedCheckpoint(deltaKey);
        if (!reloaded.completed) {
          throw new Error("章节资产同步检查点状态不一致，等待重试确认。");
        }
        requiresFullReconcileFromDelta = Boolean(reloaded.metadata.requiresFullReconcile);
      } else if (deltaReceipt.status === "running") {
        if (options.rethrowErrors) {
          throw new SideEffectDeferRetryError("章节资产同步正在由其他任务执行，等待稍后重试。", 15_000);
        }
        return;
      } else {
        const useReceiptToken = deltaReceipt.claimedMetadataJson !== undefined;
        let deltaMetadata: Record<string, unknown> = {};
        let deltaCheckpointCommittedInTx = false;
        try {
          await this.runTrackedActivity(novelId, context, "artifact_delta", async () => {
            const result = await this.getArtifactDeltaService().syncChapterArtifacts({
              novelId,
              chapterId,
              content,
              sourceType: "chapter_background_sync",
              sourceStage: "chapter_execution",
              provider: options.provider,
              model: options.model,
              temperature: options.temperature,
              contentProvenance: options.contentProvenance,
              signal: options.signal,
              sideEffectFence: options.sideEffectFence,
              onBeforeCommit: async (deltaResult) => {
                requiresFullReconcileFromDelta = deltaResult.requiresFullReconcile;
                deltaMetadata = this.buildDeltaCheckpointMetadata(deltaResult, options.contentProvenance);
                await this.markCheckpoint({
                  ...deltaKey,
                  ...(useReceiptToken
                    ? { claimToken: deltaClaimToken, expectedRunningMetadataJson: deltaReceipt.claimedMetadataJson }
                    : {}),
                  signal: options.signal,
                  sideEffectFence: options.sideEffectFence,
                  rethrowErrors: Boolean(options.rethrowErrors || options.sideEffectFence),
                  sourceType: "chapter_background_sync",
                  sourceStage: "chapter_execution",
                  metadata: deltaMetadata,
                });
                deltaCheckpointCommittedInTx = true;
              },
            });
            requiresFullReconcileFromDelta = result.requiresFullReconcile;
            deltaMetadata = this.buildDeltaCheckpointMetadata(result, options.contentProvenance);
          });
        } catch (error) {
          await this.markCheckpointFailed({
            ...deltaKey,
            ...(useReceiptToken
              ? { claimToken: deltaClaimToken, expectedRunningMetadataJson: deltaReceipt.claimedMetadataJson }
              : {}),
            sideEffectFence: options.sideEffectFence,
            sourceType: "chapter_background_sync",
            sourceStage: "chapter_execution",
            metadata: {
              reason: error instanceof Error ? error.message : String(error),
              superseded: error instanceof StaleChapterSourceError || error instanceof SideEffectLeaseLostError,
              contentProvenance: options.contentProvenance ?? "confirmed",
            },
          });
          throw error;
        }
        options.signal?.throwIfAborted();
        if (!deltaCheckpointCommittedInTx) {
          await this.markCheckpoint({
            ...deltaKey,
            ...(useReceiptToken
              ? { claimToken: deltaClaimToken, expectedRunningMetadataJson: deltaReceipt.claimedMetadataJson }
              : {}),
            signal: options.signal,
            sideEffectFence: options.sideEffectFence,
            rethrowErrors: Boolean(options.rethrowErrors || options.sideEffectFence),
            sourceType: "chapter_background_sync",
            sourceStage: "chapter_execution",
            metadata: deltaMetadata,
          });
        }
      }
    }

    // Re-read the chapter before Stage 2 so chapter-order moves between Stage 1 and Stage 2
    // cannot feed a stale chapterOrder into payoff reconciliation or trigger decisions.
    const latestChapter = await prisma.chapter.findFirst({
      where: { id: chapterId, novelId },
      select: { id: true, order: true, title: true, content: true },
    });
    if (!latestChapter || buildContentHash(latestChapter.content ?? "") !== contentHash) {
      return;
    }
    const stage2Context: ChapterBackgroundSyncContext = {
      chapterId,
      chapterOrder: latestChapter.order,
      chapterTitle: latestChapter.title,
    };

    const shouldReconcile = await this.shouldRunPayoffFullReconcile({
      novelId,
      chapterOrder: latestChapter.order,
      artifactSyncMode,
      requiresFullReconcileFromDelta,
    });
    if (!shouldReconcile) {
      return;
    }

    const payoffKey: ChapterArtifactCheckpointKey = {
      novelId,
      chapterId,
      contentHash,
      artifactType: "payoff_ledger_full_reconcile",
      syncMode: artifactSyncMode,
      saveEventId: options.saveEventId,
    };
    const payoffCompletion = await this.readCompletedCheckpointOnce(payoffKey);
    if (payoffCompletion.completed) {
      return;
    }

    const payoffClaimToken = crypto.randomUUID();
    const payoffReceipt = await this.claimStageCheckpoint({
      ...payoffKey,
      claimToken: payoffClaimToken,
      sideEffectFence: options.sideEffectFence,
      sourceType: "chapter_background_sync",
      sourceStage: "chapter_execution",
      metadata: {
        reason: "payoff_ledger_full_reconcile_started",
      },
    });
    if (payoffReceipt.status === "already_done") {
      return;
    }
    if (payoffReceipt.status === "running") {
      if (options.rethrowErrors) {
        throw new SideEffectDeferRetryError("章节伏笔全量对账正在由其他任务执行，等待稍后重试。", 15_000);
      }
      return;
    }

    const usePayoffReceiptToken = payoffReceipt.claimedMetadataJson !== undefined;
    let payoffCheckpointCommittedInTx = false;
    let trigger = "manual";
    try {
      options.signal?.throwIfAborted();
      trigger = this.describePayoffReconcileTrigger({
        chapterOrder: latestChapter.order,
        artifactSyncMode,
        requiresFullReconcileFromDelta,
        isVolumeTail: await this.isVolumeTail(novelId, latestChapter.order),
      });
      await this.runTrackedActivity(novelId, stage2Context, "payoff_ledger", async () => {
        await payoffLedgerSyncService.syncLedger(novelId, {
          chapterOrder: latestChapter.order,
          sourceChapterId: chapterId,
          expectedContentHash: contentHash,
          signal: options.signal,
          sideEffectFence: options.sideEffectFence,
          onBeforeCommit: async () => {
            await this.markCheckpoint({
              ...payoffKey,
              ...(usePayoffReceiptToken
                ? { claimToken: payoffClaimToken, expectedRunningMetadataJson: payoffReceipt.claimedMetadataJson }
                : {}),
              signal: options.signal,
              sideEffectFence: options.sideEffectFence,
              rethrowErrors: Boolean(options.rethrowErrors || options.sideEffectFence),
              sourceType: "chapter_background_sync",
              sourceStage: "chapter_execution",
              metadata: { trigger },
            });
            payoffCheckpointCommittedInTx = true;
          },
        });
      });
    } catch (error) {
      await this.markCheckpointFailed({
        ...payoffKey,
        ...(usePayoffReceiptToken
          ? { claimToken: payoffClaimToken, expectedRunningMetadataJson: payoffReceipt.claimedMetadataJson }
          : {}),
        sideEffectFence: options.sideEffectFence,
        sourceType: "chapter_background_sync",
        sourceStage: "chapter_execution",
        metadata: {
          reason: error instanceof Error ? error.message : String(error),
          superseded: error instanceof StaleChapterSourceError || error instanceof SideEffectLeaseLostError,
        },
      });
      throw error;
    }
    options.signal?.throwIfAborted();
    if (!payoffCheckpointCommittedInTx) {
      await this.markCheckpoint({
        ...payoffKey,
        ...(usePayoffReceiptToken
          ? { claimToken: payoffClaimToken, expectedRunningMetadataJson: payoffReceipt.claimedMetadataJson }
          : {}),
        signal: options.signal,
        sideEffectFence: options.sideEffectFence,
        rethrowErrors: Boolean(options.rethrowErrors || options.sideEffectFence),
        sourceType: "chapter_background_sync",
        sourceStage: "chapter_execution",
        metadata: { trigger },
      });
    }
  }

  private buildDeltaCheckpointMetadata(
    result: Awaited<ReturnType<ChapterArtifactDeltaService["syncChapterArtifacts"]>>,
    contentProvenance?: ContentProvenance,
  ): Record<string, unknown> {
    return {
      stateSnapshotId: result.stateSnapshotId,
      characterResourceProposalCount: result.characterResourceProposalCount,
      characterDynamicsCount: result.characterDynamicsCount,
      characterKnowledgeStateCount: result.characterKnowledgeStateCount,
      payoffDeltaCount: result.payoffDeltaCount,
      canonicalCommittedCount: result.canonicalCommittedCount,
      concreteFactCount: result.concreteFactCount,
      syncPlan: result.output.syncPlan,
      confidence: result.output.confidence,
      contentProvenance: result.contentProvenance ?? contentProvenance ?? "confirmed",
      requiresFullReconcile: Boolean(result.requiresFullReconcile),
    };
  }

  private getArtifactDeltaService(): ChapterArtifactDeltaService {
    this.artifactDeltaService ??= new ChapterArtifactDeltaService();
    return this.artifactDeltaService;
  }

  private async shouldRunPayoffFullReconcile(input: {
    novelId: string;
    chapterOrder: number;
    artifactSyncMode: ArtifactSyncMode;
    requiresFullReconcileFromDelta: boolean;
  }): Promise<boolean> {
    if (input.artifactSyncMode === "strict") {
      return true;
    }
    if (input.requiresFullReconcileFromDelta) {
      return true;
    }
    if (input.artifactSyncMode === "deferred") {
      return false;
    }
    if (input.chapterOrder > 0 && input.chapterOrder % 3 === 0) {
      return true;
    }
    return this.isVolumeTail(input.novelId, input.chapterOrder);
  }

  private describePayoffReconcileTrigger(input: {
    chapterOrder: number;
    artifactSyncMode: ArtifactSyncMode;
    requiresFullReconcileFromDelta: boolean;
    isVolumeTail: boolean;
  }): string {
    if (input.artifactSyncMode === "strict") {
      return "strict_mode";
    }
    if (input.requiresFullReconcileFromDelta) {
      return "artifact_delta_risk";
    }
    if (input.chapterOrder > 0 && input.chapterOrder % 3 === 0) {
      return "adaptive_three_chapter_checkpoint";
    }
    if (input.isVolumeTail) {
      return "adaptive_volume_tail";
    }
    return "manual";
  }

  private async isVolumeTail(novelId: string, chapterOrder: number): Promise<boolean> {
    const volume = await prisma.volumePlan.findFirst({
      where: {
        novelId,
        chapters: {
          some: { chapterOrder },
        },
      },
      include: {
        chapters: {
          select: { chapterOrder: true },
        },
      },
    });
    if (!volume || volume.chapters.length === 0) {
      return false;
    }
    const maxChapterOrder = Math.max(...volume.chapters.map((item) => item.chapterOrder));
    return chapterOrder === maxChapterOrder;
  }

  private async hasCompletedCheckpoint(input: ChapterArtifactCheckpointKey): Promise<boolean> {
    return this.checkpointStore.hasCompletedCheckpoint(input);
  }

  private async claimCheckpoint(input: ChapterArtifactCheckpointMutationInput): Promise<ArtifactSyncClaimStatus> {
    return this.checkpointStore.claimCheckpoint(input);
  }

  private async markCheckpoint(input: ChapterArtifactCheckpointMutationInput): Promise<void> {
    return this.checkpointStore.markCheckpoint(input);
  }

  private async markCheckpointFailed(input: ChapterArtifactCheckpointMutationInput): Promise<void> {
    return this.checkpointStore.markCheckpointFailed(input);
  }

  private async runTrackedActivity(
    novelId: string,
    chapter: ChapterBackgroundSyncContext,
    kind: PipelineBackgroundSyncKind,
    runner: () => Promise<void>,
  ): Promise<void> {
    await this.updateBackgroundActivity(novelId, chapter, kind, "running");
    try {
      await runner();
      await this.clearBackgroundActivity(novelId, chapter.chapterId, kind);
    } catch (error) {
      await this.clearBackgroundActivity(novelId, chapter.chapterId, kind);
      throw error;
    }
  }

  private async updateBackgroundActivity(
    novelId: string,
    chapter: ChapterBackgroundSyncContext,
    kind: PipelineBackgroundSyncKind,
    status: PipelineBackgroundSyncActivity["status"],
  ): Promise<void> {
    const jobRows = await this.findActiveJobsForChapter(novelId, chapter.chapterOrder);
    if (jobRows.length === 0) {
      return;
    }

    await Promise.all(jobRows.map(async (job) => {
      const payload = parsePipelinePayload(job.payload);
      const nextActivities = (payload.backgroundSync?.activities ?? [])
        .filter((item) => item.kind !== kind)
        .concat({
          kind,
          status,
          chapterId: chapter.chapterId,
          chapterOrder: chapter.chapterOrder,
          chapterTitle: chapter.chapterTitle,
          updatedAt: new Date().toISOString(),
        })
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
      await this.persistJobPayload(job.id, job.payload, payload, nextActivities);
    }));
  }

  private async clearBackgroundActivity(
    novelId: string,
    chapterId: string,
    kind: PipelineBackgroundSyncKind,
  ): Promise<void> {
    const jobRows = await prisma.generationJob.findMany({
      where: {
        novelId,
        status: { in: ["queued", "running"] },
      },
      select: {
        id: true,
        payload: true,
      },
    });
    if (jobRows.length === 0) {
      return;
    }

    await Promise.all(jobRows.map(async (job) => {
      const payload = parsePipelinePayload(job.payload);
      const nextActivities = (payload.backgroundSync?.activities ?? [])
        .filter((item) => !(item.kind === kind && item.chapterId === chapterId));
      if (nextActivities.length === (payload.backgroundSync?.activities ?? []).length) {
        const unchanged = nextActivities.every((item, index) => {
          const previous = (payload.backgroundSync?.activities ?? [])[index];
          return previous
            && previous.kind === item.kind
            && previous.chapterId === item.chapterId
            && previous.status === item.status;
        });
        if (unchanged) {
          return;
        }
      }
      await this.persistJobPayload(job.id, job.payload, payload, nextActivities);
    }));
  }

  private async persistJobPayload(
    jobId: string,
    currentPayloadString: string | null,
    payload: PipelinePayload,
    activities: PipelineBackgroundSyncActivity[],
  ): Promise<void> {
    const nextPayload: PipelinePayload = {
      ...payload,
      backgroundSync: activities.length > 0 ? { activities } : undefined,
    };
    const nextPayloadString = stringifyPipelinePayload(nextPayload);
    if ((currentPayloadString ?? "") === nextPayloadString) {
      return;
    }
    await prisma.generationJob.update({
      where: { id: jobId },
      data: {
        payload: nextPayloadString,
        heartbeatAt: new Date(),
      },
    }).catch(() => null);
  }

  private async findActiveJobsForChapter(novelId: string, chapterOrder: number) {
    return prisma.generationJob.findMany({
      where: {
        novelId,
        status: { in: ["queued", "running"] },
        startOrder: { lte: chapterOrder },
        endOrder: { gte: chapterOrder },
      },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
      select: {
        id: true,
        payload: true,
      },
    });
  }
}

export const chapterArtifactBackgroundSyncService = new ChapterArtifactBackgroundSyncService();
