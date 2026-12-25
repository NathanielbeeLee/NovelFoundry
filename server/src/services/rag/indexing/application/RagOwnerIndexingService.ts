import {
  buildQdrantPointsForCandidates,
  RagIndexStore,
  StaleVectorCommitError,
} from "../infrastructure/RagIndexStore";
import { prisma } from "../../../../db/prisma";
import { ragConfig } from "../../../../config/rag";
import { StaleChapterSourceError } from "../../../novel/artifacts/persistence";
import { getRagEmbeddingSettings } from "../../../settings/RagSettingsService";
import { EmbeddingService } from "../../EmbeddingService";
import { VectorStoreService } from "../../VectorStoreService";
import { RagContextualChunkService, type RagContextualChunkDocument } from "../../RagContextualChunkService";
import { resolveEmbeddingChunkTokenBudget } from "../../embeddingModelLimits";
import type { RagChunkCandidate, RagOwnerType, RagSourceDocument } from "../../types";
import type { RagPreChunk } from "../../chunkFacets";
import { estimateTokenCount, runWithConcurrency } from "../../utils";
import type { RagJobProgressSnapshot } from "../../RagIndexService";
import { RagSourceDocumentLoader } from "../infrastructure/RagSourceDocumentLoader";
import { buildChunkCandidates, rehydrateCommittedChunkCandidates } from "../domain/RagChunkPreparation";
import {
  buildActiveVectorConfigFingerprint,
  buildVectorConfigFingerprint,
  classifyVectorErrorCode,
  isChunkNeedsVectorBackfill,
  LOCAL_EMBED_MODEL,
  LOCAL_EMBED_PROVIDER,
  type RagVectorStatus,
} from "../domain/RagVectorMetadata";

interface RagIndexJobPorts {
  parseJobPayload(payload: string | null): { preChunks?: RagPreChunk[] };
  assertJobNotCancelled(jobId: string): Promise<void>;
  updateJobProgress(jobId: string, progress: Omit<RagJobProgressSnapshot, "updatedAt">): Promise<void>;
}

export interface RagOwnerIndexResult {
  chunks: number;
  vectorStatus: RagVectorStatus;
  vectorErrorCode?: string;
  skipped?: boolean;
}

function isStaleSourceError(error: unknown): boolean {
  if (error instanceof StaleVectorCommitError || error instanceof StaleChapterSourceError) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /changed before index commit|changed while its index was being prepared|archived before index commit/i.test(message);
}

export class RagOwnerIndexingService {
  private readonly indexStore: RagIndexStore;
  private readonly sourceLoader = new RagSourceDocumentLoader();

  constructor(
    private readonly embeddingService: EmbeddingService,
    private readonly vectorStoreService: VectorStoreService,
    private readonly contextualChunkService: RagContextualChunkService,
    private readonly jobs: RagIndexJobPorts,
  ) {
    this.indexStore = new RagIndexStore(vectorStoreService);
  }

  private async embedTextsInBatches(
    texts: string[],
    onProgress?: (payload: { processed: number; total: number }) => Promise<void>,
  ): Promise<{ vectors: number[][]; provider: string; model: string }> {
    if (texts.length === 0) {
      return { vectors: [], provider: ragConfig.embeddingProvider, model: ragConfig.embeddingModel };
    }
    const batchSize = ragConfig.embeddingBatchSize;
    const concurrency = ragConfig.embeddingConcurrency;
    const vectors: number[][] = new Array(texts.length);
    let provider = ragConfig.embeddingProvider;
    let model = ragConfig.embeddingModel;
    let processed = 0;
    let lastReportPercent = 0;

    const batches: { start: number; texts: string[] }[] = [];
    for (let cursor = 0; cursor < texts.length; cursor += batchSize) {
      batches.push({ start: cursor, texts: texts.slice(cursor, cursor + batchSize) });
    }

    await runWithConcurrency(batches, concurrency, async (batch) => {
      const result = await this.embeddingService.embedTexts(batch.texts);
      provider = result.provider;
      model = result.model;
      for (let i = 0; i < result.vectors.length; i += 1) {
        vectors[batch.start + i] = result.vectors[i];
      }
      processed += batch.texts.length;

      if (onProgress) {
        const percent = texts.length > 0 ? processed / texts.length : 1;
        if (percent - lastReportPercent >= 0.03 || processed >= texts.length) {
          lastReportPercent = percent;
          await onProgress({ processed: Math.min(processed, texts.length), total: texts.length });
        }
      }
    });

    return { vectors, provider, model };
  }

  private buildContextualDocumentMap(documents: RagSourceDocument[]): Map<string, RagContextualChunkDocument> {
    return new Map(documents.map((document) => [
      `${document.ownerType}:${document.ownerId}`,
      {
        ownerType: document.ownerType,
        ownerId: document.ownerId,
        title: document.title,
        novelId: document.novelId,
        worldId: document.worldId,
        metadata: document.metadata,
      },
    ]));
  }

  /**
   * Local-first offline delete: removes committed local KnowledgeChunk rows immediately
   * (scoped strictly to the captured IDs so concurrent newer commits are never erased),
   * then performs best-effort Qdrant cleanup without failing offline deletes.
   */
  async deleteOwnerChunks(
    ownerType: RagOwnerType,
    ownerId: string,
    tenantId: string,
    jobId?: string,
  ): Promise<{ deleted: number }> {
    if (jobId) {
      await this.jobs.assertJobNotCancelled(jobId);
    }
    const existing = await prisma.knowledgeChunk.findMany({
      where: { tenantId, ownerType, ownerId },
      select: { id: true },
    });
    if (existing.length === 0) {
      return { deleted: 0 };
    }
    if (jobId) {
      await this.jobs.updateJobProgress(jobId, {
        stage: "deleting_existing",
        label: "清理旧索引",
        detail: `正在删除 ${existing.length} 条旧分块。`,
        current: existing.length,
        total: existing.length,
        documents: 0,
        chunks: existing.length,
        percent: 0.8,
      });
    }
    const ids = existing.map((item) => item.id);
    await prisma.knowledgeChunk.deleteMany({
      where: { tenantId, ownerType, ownerId, id: { in: ids } },
    });
    if (typeof this.vectorStoreService?.deletePoints === "function") {
      await this.vectorStoreService.deletePoints(ids).catch(() => {});
    }
    return { deleted: existing.length };
  }

  private async isVectorEnhancementConfigured(): Promise<{
    configured: boolean;
    provider: string;
    model: string;
  }> {
    if (!ragConfig.qdrantUrl?.trim()) {
      return {
        configured: false,
        provider: ragConfig.embeddingProvider,
        model: ragConfig.embeddingModel,
      };
    }
    if (typeof this.embeddingService?.isConfiguredForCurrentSettings === "function") {
      const check = await this.embeddingService.isConfiguredForCurrentSettings();
      return {
        configured: check.configured,
        provider: check.provider,
        model: check.model,
      };
    }
    return {
      configured: typeof this.embeddingService?.embedTexts === "function",
      provider: ragConfig.embeddingProvider,
      model: ragConfig.embeddingModel,
    };
  }

  private async syncVectorsForCommittedChunks(input: {
    ownerType: RagOwnerType;
    ownerId: string;
    tenantId: string;
    candidates: RagChunkCandidate[];
    documentCount: number;
    jobId?: string;
  }): Promise<RagOwnerIndexResult> {
    const { ownerType, ownerId, tenantId, candidates, documentCount, jobId } = input;
    if (candidates.length === 0) {
      return { chunks: 0, vectorStatus: "local_only" };
    }

    const configState = await this.isVectorEnhancementConfigured();
    if (!configState.configured) {
      if (jobId) {
        await this.jobs.updateJobProgress(jobId, {
          stage: "completed",
          label: "本地索引完成",
          detail: `已完成 ${candidates.length} 个本地检索分块（向量增强暂未配置）。`,
          current: candidates.length,
          total: candidates.length,
          documents: documentCount,
          chunks: candidates.length,
          percent: 1,
        });
      }
      return { chunks: candidates.length, vectorStatus: "local_only" };
    }

    const pinnedQdrantUrl = ragConfig.qdrantUrl;
    const pinnedQdrantCollection = ragConfig.qdrantCollection;
    const pinnedEmbedVersion = ragConfig.embeddingVersion;
    const initialFingerprint = buildVectorConfigFingerprint({
      provider: configState.provider,
      model: configState.model,
      embedVersion: pinnedEmbedVersion,
      qdrantUrl: pinnedQdrantUrl,
      qdrantCollection: pinnedQdrantCollection,
    });
    const chunkIds = candidates.map((item) => item.id);
    let pointsUpserted = false;

    try {
      const splitTexts = candidates.map((item) => item.searchText ?? item.chunkText);
      if (jobId) {
        await this.jobs.assertJobNotCancelled(jobId);
      }
      const embedding = await this.embedTextsInBatches(splitTexts, async ({ processed, total }) => {
        if (!jobId) {
          return;
        }
        await this.jobs.updateJobProgress(jobId, {
          stage: "embedding",
          label: "生成向量",
          detail: `本地分块已就绪，已生成 ${processed}/${total} 个向量（${ragConfig.embeddingConcurrency} 并发）。`,
          current: processed,
          total,
          documents: documentCount,
          chunks: total,
          percent: 0.45 + (total > 0 ? (processed / total) * 0.35 : 0),
        });
      });
      if (jobId) {
        await this.jobs.assertJobNotCancelled(jobId);
      }
      if (embedding.vectors.length !== candidates.length) {
        throw new Error("RAG embedding 数量与 chunk 数量不一致。");
      }

      if (
        ragConfig.qdrantUrl !== pinnedQdrantUrl
        || ragConfig.qdrantCollection !== pinnedQdrantCollection
        || ragConfig.embeddingVersion !== pinnedEmbedVersion
      ) {
        throw new StaleVectorCommitError("Vector target configuration changed during embedding.");
      }

      const stillCurrent = await this.indexStore.areCommittedChunksCurrent({
        tenantId,
        ownerType,
        ownerId,
        chunks: candidates,
      });
      if (!stillCurrent) {
        throw new StaleVectorCommitError("Local chunks were replaced before vector upsert.");
      }

      const actualFingerprint = buildVectorConfigFingerprint({
        provider: embedding.provider,
        model: embedding.model,
        embedVersion: pinnedEmbedVersion,
        qdrantUrl: pinnedQdrantUrl,
        qdrantCollection: pinnedQdrantCollection,
      });

      const vectorSize = embedding.vectors[0]?.length ?? 0;
      if (jobId) {
        await this.jobs.updateJobProgress(jobId, {
          stage: "ensuring_collection",
          label: "校验集合",
          detail: `正在校验向量集合，目标维度 ${vectorSize}。`,
          current: candidates.length,
          total: candidates.length,
          documents: documentCount,
          chunks: candidates.length,
          percent: 0.85,
        });
        await this.jobs.assertJobNotCancelled(jobId);
      }
      await this.vectorStoreService.ensureCollection(vectorSize);

      if (jobId) {
        await this.jobs.updateJobProgress(jobId, {
          stage: "upserting_vectors",
          label: "写入向量索引",
          documents: documentCount,
          chunks: candidates.length,
          percent: 0.92,
        });
        await this.jobs.assertJobNotCancelled(jobId);
      }

      const points = buildQdrantPointsForCandidates(candidates, embedding.vectors);
      await this.vectorStoreService.upsertPoints(points);
      pointsUpserted = true;

      await this.indexStore.markChunksVectorReady({
        tenantId,
        ownerType,
        ownerId,
        chunks: candidates,
        provider: embedding.provider,
        model: embedding.model,
        embedVersion: pinnedEmbedVersion,
        vectorConfigFingerprint: actualFingerprint,
      });

      if (jobId) {
        await this.jobs.updateJobProgress(jobId, {
          stage: "completed",
          label: "索引完成",
          detail: `本地与向量索引均已完成，共 ${candidates.length} 个分块。`,
          current: candidates.length,
          total: candidates.length,
          documents: documentCount,
          chunks: candidates.length,
          percent: 1,
        });
      }
      return { chunks: candidates.length, vectorStatus: "ready" };
    } catch (error) {
      if (error instanceof Error && error.name === "RagJobCancelledError") {
        if (pointsUpserted && typeof this.vectorStoreService?.deletePoints === "function") {
          await this.vectorStoreService.deletePoints(chunkIds).catch(() => {});
        }
        throw error;
      }

      if (pointsUpserted && typeof this.vectorStoreService?.deletePoints === "function") {
        await this.vectorStoreService.deletePoints(chunkIds).catch(() => {});
      }

      if (isStaleSourceError(error)) {
        if (jobId) {
          await this.jobs.updateJobProgress(jobId, {
            stage: "completed",
            label: "本地索引已更新",
            detail: "向量发布前检测到正文或配置已变更，已跳过旧向量发布。",
            current: candidates.length,
            total: candidates.length,
            documents: documentCount,
            chunks: candidates.length,
            percent: 1,
          });
        }
        return { chunks: candidates.length, vectorStatus: "local_only", skipped: true };
      }

      const vectorErrorCode = classifyVectorErrorCode(error);
      await this.indexStore.markChunksVectorFailed({
        tenantId,
        ownerType,
        ownerId,
        chunkIds,
        activeFingerprint: initialFingerprint,
        errorCode: vectorErrorCode,
      }).catch(() => {});

      if (jobId) {
        await this.jobs.updateJobProgress(jobId, {
          stage: "completed",
          label: "本地索引完成（向量待补建）",
          detail: `本地检索分块已就绪（${candidates.length} 个），向量同步暂未完成（${vectorErrorCode}），稍后可自动或手动补建。`,
          current: candidates.length,
          total: candidates.length,
          documents: documentCount,
          chunks: candidates.length,
          percent: 1,
        });
      }
      return {
        chunks: candidates.length,
        vectorStatus: "failed",
        vectorErrorCode,
      };
    }
  }

  async upsertOwnerChunks(
    ownerType: RagOwnerType,
    ownerId: string,
    tenantId: string,
    jobId: string,
  ): Promise<RagOwnerIndexResult> {
    await this.jobs.assertJobNotCancelled(jobId);
    await this.jobs.updateJobProgress(jobId, {
      stage: "loading_source",
      label: "读取文档",
      detail: "正在读取知识库文档内容。",
      documents: 0,
      chunks: 0,
      percent: 0.05,
    });
    const jobPayload = this.jobs.parseJobPayload((await prisma.ragIndexJob.findUnique({
      where: { id: jobId },
      select: { payloadJson: true },
    }))?.payloadJson ?? null);
    const docs = await this.sourceLoader.loadSourceDocuments(ownerType, ownerId, tenantId, jobPayload);
    await this.jobs.assertJobNotCancelled(jobId);

    if (docs.length === 0 && (ownerType === "chapter" || ownerType === "chapter_summary")) {
      // A stale/missing chapter source must not erase a concurrently committed newer index.
      await this.jobs.updateJobProgress(jobId, {
        stage: "completed",
        label: "等待有效章节内容",
        documents: 0,
        chunks: 0,
        percent: 1,
      });
      return { chunks: 0, vectorStatus: "local_only", skipped: true };
    }
    if (docs.length === 0) {
      await this.jobs.updateJobProgress(jobId, {
        stage: "deleting_existing",
        label: "清理旧索引",
        detail: "当前没有可索引内容，正在清理旧索引。",
        documents: 0,
        chunks: 0,
        percent: 0.3,
      });
      await this.deleteOwnerChunks(ownerType, ownerId, tenantId, jobId);
      await this.jobs.updateJobProgress(jobId, {
        stage: "completed",
        label: "索引完成",
        detail: "没有可索引内容，旧索引已清理。",
        documents: 0,
        chunks: 0,
        percent: 1,
      });
      return { chunks: 0, vectorStatus: "local_only" };
    }

    const embeddingSettings = await getRagEmbeddingSettings();
    const embeddingTokenBudget = resolveEmbeddingChunkTokenBudget(
      embeddingSettings.embeddingProvider,
      embeddingSettings.embeddingModel,
    );

    let knownCharacterNames: string[] = [];
    if (ownerType === "knowledge_document") {
      const chars = await prisma.character.findMany({
        select: { name: true },
        take: 300,
        orderBy: { updatedAt: "desc" },
      });
      knownCharacterNames = chars.map((c) => c.name).filter((n) => n.length >= 2);
    }

    const candidates = buildChunkCandidates(docs, LOCAL_EMBED_PROVIDER, LOCAL_EMBED_MODEL, {
      maxTokens: embeddingTokenBudget,
      knownCharacterNames,
    });
    await this.jobs.updateJobProgress(jobId, {
      stage: "chunking",
      label: "切分分块",
      detail: `已读取 ${docs.length} 份文档，生成 ${candidates.length} 个分块。`,
      current: candidates.length,
      total: candidates.length,
      documents: docs.length,
      chunks: candidates.length,
      percent: 0.15,
    });
    await this.contextualChunkService.applyToCandidates({
      candidates,
      documentsByOwner: this.buildContextualDocumentMap(docs),
    });
    await this.jobs.assertJobNotCancelled(jobId);

    if (candidates.length === 0 && (ownerType === "chapter" || ownerType === "chapter_summary")) {
      await this.jobs.updateJobProgress(jobId, {
        stage: "completed",
        label: "没有可索引分块",
        documents: docs.length,
        chunks: 0,
        percent: 1,
      });
      return { chunks: 0, vectorStatus: "local_only", skipped: true };
    }
    if (candidates.length === 0) {
      await this.jobs.updateJobProgress(jobId, {
        stage: "deleting_existing",
        label: "清理旧索引",
        detail: "切分后没有可写入的分块，正在清理旧索引。",
        documents: docs.length,
        chunks: 0,
        percent: 0.3,
      });
      await this.deleteOwnerChunks(ownerType, ownerId, tenantId, jobId);
      await this.jobs.updateJobProgress(jobId, {
        stage: "completed",
        label: "索引完成",
        detail: "切分后没有可写入的分块。",
        documents: docs.length,
        chunks: 0,
        percent: 1,
      });
      return { chunks: 0, vectorStatus: "local_only" };
    }

    // Stage A: Local source-locked commit FIRST (lexical search ready immediately).
    await this.jobs.updateJobProgress(jobId, {
      stage: "writing_metadata",
      label: "写入本地检索索引",
      detail: `正在提交 ${candidates.length} 个本地检索分块。`,
      current: candidates.length,
      total: candidates.length,
      documents: docs.length,
      chunks: candidates.length,
      percent: 0.35,
    });
    await this.indexStore.replaceLocalOwnerChunks({
      ownerType,
      ownerId,
      tenantId,
      candidates,
    });

    // Stage B: Optional vector enhancement (fail-open; never rolls back Stage A).
    return this.syncVectorsForCommittedChunks({
      ownerType,
      ownerId,
      tenantId,
      candidates,
      documentCount: docs.length,
      jobId,
    });
  }

  /**
   * Lightweight vector-only backfill for already-committed local chunks.
   * Re-chunks cleanly via full upsert if committed chunks exceed the active model's token budget.
   */
  async backfillOwnerVectors(
    ownerType: RagOwnerType,
    ownerId: string,
    tenantId: string,
    jobId?: string,
  ): Promise<RagOwnerIndexResult> {
    if (jobId) {
      await this.jobs.assertJobNotCancelled(jobId);
    }
    const embeddingSettings = await getRagEmbeddingSettings();
    const activeFingerprint = buildActiveVectorConfigFingerprint({
      provider: embeddingSettings.embeddingProvider,
      model: embeddingSettings.embeddingModel,
      embedVersion: embeddingSettings.collectionVersion,
      qdrantCollection: embeddingSettings.collectionName,
    });

    const existingRows = await prisma.knowledgeChunk.findMany({
      where: { tenantId, ownerType, ownerId },
      orderBy: { chunkOrder: "asc" },
    });
    if (existingRows.length === 0) {
      if (jobId) {
        return this.upsertOwnerChunks(ownerType, ownerId, tenantId, jobId);
      }
      return { chunks: 0, vectorStatus: "local_only", skipped: true };
    }

    const needsBackfill = existingRows.some((row) => isChunkNeedsVectorBackfill(row, activeFingerprint));
    if (!needsBackfill) {
      if (jobId) {
        await this.jobs.updateJobProgress(jobId, {
          stage: "completed",
          label: "向量索引已是最新",
          detail: `当前 ${existingRows.length} 个分块已匹配最新向量配置。`,
          current: existingRows.length,
          total: existingRows.length,
          documents: 1,
          chunks: existingRows.length,
          percent: 1,
        });
      }
      return { chunks: existingRows.length, vectorStatus: "ready", skipped: true };
    }

    const tokenBudget = resolveEmbeddingChunkTokenBudget(
      embeddingSettings.embeddingProvider,
      embeddingSettings.embeddingModel,
    );
    const candidates = rehydrateCommittedChunkCandidates(existingRows);

    if (
      tokenBudget
      && candidates.some((candidate) => estimateTokenCount(candidate.searchText ?? candidate.chunkText) > tokenBudget)
    ) {
      if (jobId) {
        return this.upsertOwnerChunks(ownerType, ownerId, tenantId, jobId);
      }
      // Without a jobId (opportunistic idle backfill), rebuild local+vector directly via loader + store.
      const docs = await this.sourceLoader.loadSourceDocuments(ownerType, ownerId, tenantId);
      if (docs.length === 0) {
        return { chunks: 0, vectorStatus: "local_only", skipped: true };
      }
      const rebuilt = buildChunkCandidates(docs, LOCAL_EMBED_PROVIDER, LOCAL_EMBED_MODEL, {
        maxTokens: tokenBudget,
      });
      if (rebuilt.length === 0) {
        return { chunks: 0, vectorStatus: "local_only", skipped: true };
      }
      await this.indexStore.replaceLocalOwnerChunks({
        ownerType,
        ownerId,
        tenantId,
        candidates: rebuilt,
      });
      return this.syncVectorsForCommittedChunks({
        ownerType,
        ownerId,
        tenantId,
        candidates: rebuilt,
        documentCount: docs.length,
      });
    }

    const isCurrentBeforeEmbed = await this.indexStore.areCommittedChunksCurrent({
      tenantId,
      ownerType,
      ownerId,
      chunks: candidates,
    });
    if (!isCurrentBeforeEmbed) {
      if (jobId) {
        await this.jobs.updateJobProgress(jobId, {
          stage: "completed",
          label: "已跳过过期分块",
          detail: "检测到源内容已变更，已跳过旧分块的向量补建。",
          current: 0,
          total: candidates.length,
          documents: 1,
          chunks: 0,
          percent: 1,
        });
      }
      return { chunks: 0, vectorStatus: "local_only", skipped: true };
    }

    return this.syncVectorsForCommittedChunks({
      ownerType,
      ownerId,
      tenantId,
      candidates,
      documentCount: 1,
      jobId,
    });
  }
}
