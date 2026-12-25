import type { Prisma } from "@prisma/client";
import { artifactPrisma as prisma, buildContentHash, runWithChapterSource } from "../../../novel/artifacts/persistence";
import { VectorStoreService } from "../../VectorStoreService";
import type { RagChunkCandidate, RagOwnerType } from "../../types";
import { buildSummarySourceHash } from "../domain/RagSummarySourceIdentity";
import {
  buildActiveVectorConfigFingerprint,
  LOCAL_EMBED_MODEL,
  LOCAL_EMBED_PROVIDER,
  LOCAL_EMBED_VERSION,
  mergeChunkVectorMetadata,
  parseChunkMetadataRecord,
  readChunkVectorMetadata,
} from "../domain/RagVectorMetadata";
import { lockRagProjectionSource } from "./RagProjectionSourceLock";
import { lockProjectionSourceRow } from "../../../../modules/novel/quality/sourceRowLock";

export class StaleVectorCommitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleVectorCommitError";
  }
}

export interface LocalCommitResult {
  committedIds: string[];
  oldIds: string[];
}

export interface CommittedChunkVerificationItem {
  id: string;
  chunkHash: string;
  metadataJson?: string | null;
  novelId?: string | null;
}

export function buildQdrantPointsForCandidates(
  candidates: RagChunkCandidate[],
  vectors: number[][],
) {
  return candidates.map((item, index) => ({
    id: item.id,
    vector: vectors[index],
    payload: {
      tenantId: item.tenantId,
      ownerType: item.ownerType,
      ownerId: item.ownerId,
      novelId: item.novelId,
      worldId: item.worldId,
      title: item.title,
      chunkText: item.chunkText,
      contextPrefix: item.contextPrefix,
      contextVersion: item.contextVersion,
      contextSourceHash: item.contextSourceHash,
      searchText: item.searchText,
      chunkHash: item.chunkHash,
      chunkOrder: item.chunkOrder,
      metadataJson: item.metadataJson,
      facetKeys: item.facetKeys,
      chapterAnchor: item.chapterAnchor,
      ...(item.facets ?? {}),
    },
  }));
}

export class RagIndexStore {
  constructor(private readonly vectorStoreService: VectorStoreService) {}

  private async runWithOwnerSourceLock<T>(
    ownerType: RagOwnerType,
    ownerId: string,
    candidates: Array<{ novelId?: string | null; metadataJson?: string | null }>,
    run: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    const wrapped = () => prisma.$transaction(async (tx) => {
      await lockRagProjectionSource(tx, ownerType, ownerId, candidates as RagChunkCandidate[]);
      if (ownerType === "chapter_summary") {
        const novelId = candidates[0]?.novelId;
        if (!novelId) {
          throw new Error("Chapter summary indexing requires its novel identity.");
        }
        const locked = await lockProjectionSourceRow(tx, "chapterSummary", ownerId, novelId);
        if (locked !== 1) {
          throw new Error("Chapter summary changed before index commit.");
        }
        const hashes = new Set(candidates.map((item) => parseChunkMetadataRecord(item.metadataJson).sourceSummaryHash));
        const expectedContentHash = parseChunkMetadataRecord(candidates[0]?.metadataJson).sourceContentHash;
        const summary = await tx.chapterSummary.findUnique({ where: { chapterId: ownerId } });
        if (
          !summary
          || summary.novelId !== novelId
          || hashes.size !== 1
          || !hashes.has(buildSummarySourceHash(summary))
          || summary.sourceContentHash !== expectedContentHash
        ) {
          throw new Error("Chapter summary changed while its index was being prepared.");
        }
      }
      if (ownerType === "knowledge_document" && typeof tx.knowledgeDocument?.findUnique === "function") {
        const expectedVersionId = parseChunkMetadataRecord(candidates[0]?.metadataJson).activeVersionId;
        const doc = await tx.knowledgeDocument.findUnique({
          where: { id: ownerId },
          select: { id: true, status: true, activeVersionId: true },
        });
        if (
          !doc
          || doc.status === "archived"
          || (typeof expectedVersionId === "string" && doc.activeVersionId && doc.activeVersionId !== expectedVersionId)
        ) {
          throw new StaleVectorCommitError("Knowledge document changed or was archived before index commit.");
        }
      }
      return run(tx);
    });

    if (ownerType === "chapter" || ownerType === "chapter_summary") {
      const hashes = new Set(candidates.map((item) => parseChunkMetadataRecord(item.metadataJson).sourceContentHash));
      const contentHash = hashes.values().next().value;
      const novelId = candidates[0]?.novelId;
      if (hashes.size !== 1 || typeof contentHash !== "string" || !contentHash || !novelId) {
        throw new Error("Chapter indexing requires one verified source content hash.");
      }
      const metadata = parseChunkMetadataRecord(candidates[0]?.metadataJson);
      const updatedAt = ownerType === "chapter" && typeof metadata.updatedAt === "string"
        ? new Date(metadata.updatedAt)
        : undefined;
      return runWithChapterSource(
        { novelId, chapterId: ownerId, contentHash, expectedUpdatedAt: updatedAt },
        wrapped,
      );
    }

    return wrapped();
  }

  /**
   * Stage A (Local-First): Commit source-locked KnowledgeChunk rows locally with zero external
   * embedding/Qdrant dependency. Local lexical search becomes immediately consistent on commit.
   */
  async replaceLocalOwnerChunks(input: {
    ownerType: RagOwnerType;
    ownerId: string;
    tenantId: string;
    candidates: RagChunkCandidate[];
  }): Promise<LocalCommitResult> {
    const { ownerType, ownerId, tenantId, candidates } = input;
    const indexedAt = new Date();
    const preparedCandidates = candidates.map((item) => ({
      ...item,
      embedProvider: LOCAL_EMBED_PROVIDER,
      embedModel: LOCAL_EMBED_MODEL,
      embedVersion: LOCAL_EMBED_VERSION,
      metadataJson: mergeChunkVectorMetadata(item.metadataJson, {
        vectorStatus: "local_only",
        vectorConfigFingerprint: null,
        vectorSyncedAt: null,
        vectorErrorCode: null,
      }),
    }));

    let oldIds: string[] = [];
    await this.runWithOwnerSourceLock(ownerType, ownerId, preparedCandidates, async (tx) => {
      const oldChunks = await tx.knowledgeChunk.findMany({
        where: { tenantId, ownerType, ownerId },
        select: { id: true },
      });
      oldIds = oldChunks.map((item) => item.id);
      await tx.knowledgeChunk.createMany({
        data: preparedCandidates.map((item) => ({
          id: item.id,
          tenantId: item.tenantId,
          ownerType: item.ownerType,
          ownerId: item.ownerId,
          novelId: item.novelId ?? null,
          worldId: item.worldId ?? null,
          title: item.title ?? null,
          chunkText: item.chunkText,
          chunkHash: item.chunkHash,
          chunkOrder: item.chunkOrder,
          tokenEstimate: item.tokenEstimate,
          language: item.language,
          metadataJson: item.metadataJson,
          facetKeys: item.facetKeys ?? null,
          chapterAnchor: item.chapterAnchor ?? null,
          embedProvider: item.embedProvider,
          embedModel: item.embedModel,
          embedVersion: item.embedVersion,
          indexedAt,
        })),
      });
      if (oldIds.length > 0) {
        await tx.knowledgeChunk.deleteMany({ where: { id: { in: oldIds } } });
      }
    });

    // Mutate candidate metadata in place so Stage B payloads reflect committed local state.
    for (let i = 0; i < candidates.length; i += 1) {
      candidates[i].embedProvider = preparedCandidates[i].embedProvider;
      candidates[i].embedModel = preparedCandidates[i].embedModel;
      candidates[i].embedVersion = preparedCandidates[i].embedVersion;
      candidates[i].metadataJson = preparedCandidates[i].metadataJson;
    }

    if (oldIds.length > 0 && typeof this.vectorStoreService?.deletePoints === "function") {
      await this.vectorStoreService.deletePoints(oldIds).catch(() => {});
    }

    return {
      committedIds: preparedCandidates.map((item) => item.id),
      oldIds,
    };
  }

  /** Fast pre-upsert verification so stale chunks do not waste embedding or Qdrant writes. */
  async areCommittedChunksCurrent(input: {
    tenantId: string;
    ownerType: RagOwnerType;
    ownerId: string;
    chunks: CommittedChunkVerificationItem[];
  }): Promise<boolean> {
    const { tenantId, ownerType, ownerId, chunks } = input;
    if (chunks.length === 0) {
      return false;
    }
    if (typeof prisma.knowledgeChunk?.findMany !== "function") {
      return true;
    }
    const ids = chunks.map((item) => item.id);
    const rows = await prisma.knowledgeChunk.findMany({
      where: { tenantId, ownerType, ownerId, id: { in: ids } },
      select: { id: true, chunkHash: true, metadataJson: true, novelId: true },
    });
    if (rows.length !== ids.length) {
      return false;
    }
    const hashById = new Map(rows.map((row) => [row.id, row.chunkHash]));
    if (!chunks.every((chunk) => hashById.get(chunk.id) === chunk.chunkHash)) {
      return false;
    }

    const firstMeta = parseChunkMetadataRecord(chunks[0]?.metadataJson);
    const novelId = chunks[0]?.novelId ?? rows[0]?.novelId ?? undefined;

    if (ownerType === "chapter" || ownerType === "chapter_summary") {
      const expectedContentHash = firstMeta.sourceContentHash;
      if (typeof expectedContentHash !== "string" || !expectedContentHash || !novelId) {
        return false;
      }
      if (typeof prisma.chapter?.findFirst === "function") {
        const chapter = await prisma.chapter.findFirst({
          where: { id: ownerId, novelId },
          select: { content: true, updatedAt: true },
        });
        if (!chapter || !chapter.content?.trim()) {
          return false;
        }
        if (buildContentHash(chapter.content) !== expectedContentHash) {
          return false;
        }
        if (
          ownerType === "chapter"
          && typeof firstMeta.updatedAt === "string"
          && chapter.updatedAt.toISOString() !== firstMeta.updatedAt
        ) {
          return false;
        }
      }
      if (ownerType === "chapter_summary" && typeof prisma.chapterSummary?.findUnique === "function") {
        const summary = await prisma.chapterSummary.findUnique({ where: { chapterId: ownerId } });
        if (
          !summary
          || summary.novelId !== novelId
          || summary.sourceContentHash !== expectedContentHash
          || buildSummarySourceHash(summary) !== firstMeta.sourceSummaryHash
        ) {
          return false;
        }
      }
    } else if (ownerType === "character_timeline" && typeof prisma.characterTimeline?.findUnique === "function") {
      const timeline = await prisma.characterTimeline.findUnique({ where: { id: ownerId } });
      if (!timeline || timeline.novelId !== novelId || timeline.updatedAt.toISOString() !== firstMeta.updatedAt) {
        return false;
      }
    } else if (ownerType === "consistency_fact" && typeof prisma.consistencyFact?.findUnique === "function") {
      const fact = await prisma.consistencyFact.findUnique({ where: { id: ownerId } });
      if (!fact || fact.novelId !== novelId || fact.updatedAt.toISOString() !== firstMeta.updatedAt) {
        return false;
      }
    } else if (ownerType === "knowledge_document" && typeof prisma.knowledgeDocument?.findUnique === "function") {
      const doc = await prisma.knowledgeDocument.findUnique({
        where: { id: ownerId },
        select: { id: true, status: true, activeVersionId: true },
      });
      if (
        !doc
        || doc.status === "archived"
        || (typeof firstMeta.activeVersionId === "string" && doc.activeVersionId && doc.activeVersionId !== firstMeta.activeVersionId)
      ) {
        return false;
      }
    }

    return true;
  }

  /**
   * Stage B Commit: Re-locks the live source row and verifies all committed chunk IDs + hashes
   * still match before marking vectorStatus = "ready" with the active vectorConfigFingerprint.
   */
  async markChunksVectorReady(input: {
    tenantId: string;
    ownerType: RagOwnerType;
    ownerId: string;
    chunks: CommittedChunkVerificationItem[];
    provider: string;
    model: string;
    embedVersion: number;
    vectorConfigFingerprint: string;
  }): Promise<void> {
    const {
      tenantId,
      ownerType,
      ownerId,
      chunks,
      provider,
      model,
      embedVersion,
      vectorConfigFingerprint,
    } = input;
    const ids = chunks.map((item) => item.id);
    const expectedHashById = new Map(chunks.map((item) => [item.id, item.chunkHash]));
    const syncedAt = new Date().toISOString();

    await this.runWithOwnerSourceLock(ownerType, ownerId, chunks, async (tx) => {
      const existing = await tx.knowledgeChunk.findMany({
        where: { tenantId, ownerType, ownerId, id: { in: ids } },
        select: { id: true, chunkHash: true, metadataJson: true },
      });
      if (existing.length !== ids.length) {
        throw new StaleVectorCommitError("Committed local chunks were replaced before vector publication.");
      }
      for (const row of existing) {
        if (expectedHashById.get(row.id) !== row.chunkHash) {
          throw new StaleVectorCommitError("Committed local chunk hash changed before vector publication.");
        }
      }
      for (const row of existing) {
        const nextMetadata = mergeChunkVectorMetadata(row.metadataJson, {
          vectorStatus: "ready",
          vectorConfigFingerprint,
          vectorSyncedAt: syncedAt,
          vectorErrorCode: null,
        });
        await tx.knowledgeChunk.update({
          where: { id: row.id },
          data: {
            embedProvider: provider,
            embedModel: model,
            embedVersion,
            metadataJson: nextMetadata,
          },
        });
      }
    });
  }

  /**
   * Best-effort failure marker for Stage B. Never deletes local chunks and never downgrades
   * a chunk that is already marked ready for the same active config fingerprint.
   */
  async markChunksVectorFailed(input: {
    tenantId: string;
    ownerType: RagOwnerType;
    ownerId: string;
    chunkIds: string[];
    activeFingerprint: string;
    errorCode: string;
  }): Promise<void> {
    const { tenantId, ownerType, ownerId, chunkIds, activeFingerprint, errorCode } = input;
    if (chunkIds.length === 0) {
      return;
    }
    await prisma.$transaction(async (tx) => {
      if (typeof tx.knowledgeChunk?.findMany !== "function" || typeof tx.knowledgeChunk?.update !== "function") {
        return;
      }
      const existing = await tx.knowledgeChunk.findMany({
        where: { tenantId, ownerType, ownerId, id: { in: chunkIds } },
        select: { id: true, metadataJson: true },
      });
      for (const row of existing) {
        const currentMeta = readChunkVectorMetadata(row.metadataJson);
        if (currentMeta.vectorStatus === "ready" && currentMeta.vectorConfigFingerprint === activeFingerprint) {
          continue;
        }
        await tx.knowledgeChunk.update({
          where: { id: row.id },
          data: {
            metadataJson: mergeChunkVectorMetadata(row.metadataJson, {
              vectorStatus: "failed",
              vectorConfigFingerprint: null,
              vectorSyncedAt: null,
              vectorErrorCode: errorCode,
            }),
          },
        });
      }
    });
  }

  /**
   * Backward-compatible two-stage facade: commits local source-locked chunks FIRST, then publishes
   * vectors and marks them ready under a second source lock (cleaning up Qdrant on race failure).
   */
  async replaceOwnerChunks(input: {
    ownerType: RagOwnerType;
    ownerId: string;
    tenantId: string;
    candidates: RagChunkCandidate[];
    vectors: number[][];
    vectorConfigFingerprint?: string;
  }): Promise<void> {
    const { ownerType, ownerId, tenantId, candidates, vectors } = input;
    const provider = candidates[0]?.embedProvider || LOCAL_EMBED_PROVIDER;
    const model = candidates[0]?.embedModel || LOCAL_EMBED_MODEL;
    const embedVersion = candidates[0]?.embedVersion ?? 1;

    await this.replaceLocalOwnerChunks({ ownerType, ownerId, tenantId, candidates });

    if (vectors.length !== candidates.length || vectors.length === 0) {
      return;
    }

    const vectorConfigFingerprint = input.vectorConfigFingerprint ?? buildActiveVectorConfigFingerprint({
      provider,
      model,
      embedVersion,
    });
    const newPoints = buildQdrantPointsForCandidates(candidates, vectors);
    await this.vectorStoreService.upsertPoints(newPoints);

    try {
      await this.markChunksVectorReady({
        tenantId,
        ownerType,
        ownerId,
        chunks: candidates,
        provider,
        model,
        embedVersion,
        vectorConfigFingerprint,
      });
    } catch (error) {
      await this.vectorStoreService.deletePoints(candidates.map((item) => item.id)).catch(() => {});
      throw error;
    }
  }
}
