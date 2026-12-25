import type { RagIndexJob } from "@prisma/client";
import { prisma } from "../../../../db/prisma";
import { ragConfig } from "../../../../config/rag";
import { getRagEmbeddingSettings } from "../../../settings/RagSettingsService";
import { EmbeddingService } from "../../EmbeddingService";
import type { RagIndexExecutionMode, RagJobStatus, RagJobType, RagOwnerType } from "../../types";
import {
  buildActiveVectorConfigFingerprint,
  isChunkNeedsVectorBackfill,
  LOCAL_EMBED_PROVIDER,
} from "../domain/RagVectorMetadata";
import type { RagOwnerIndexingService } from "./RagOwnerIndexingService";

export type RagBackfillScope = "novel" | "world" | "all";

export interface BoundedVectorBackfillResult {
  processedOwners: number;
  vectorReadyOwners: number;
  vectorFailedOwners: number;
  failedOwnerKeys: string[];
  skippedOwnerKeys: string[];
  exhausted: boolean;
}

interface RagBackfillQueuePort {
  enqueueOwnerJob(
    jobType: RagJobType,
    ownerType: RagOwnerType,
    ownerId: string,
    options?: {
      tenantId?: string;
      payload?: Record<string, unknown>;
    },
  ): Promise<RagIndexJob>;
}

export class RagVectorBackfillService {
  constructor(
    private readonly embeddingService: EmbeddingService,
    private readonly ownerIndexing: RagOwnerIndexingService,
    private readonly queue: RagBackfillQueuePort,
  ) {}

  private async findOwnersNeedingVectorBackfill(options: {
    scope: RagBackfillScope;
    id?: string;
    tenantId: string;
    activeFingerprint: string;
    maxOwners: number;
    maxScanRows: number;
    skippedOwners?: ReadonlySet<string>;
  }): Promise<{ owners: Array<{ ownerType: RagOwnerType; ownerId: string; chunkCount: number }>; scannedCount: number }> {
    const { scope, id, tenantId, activeFingerprint, maxOwners, maxScanRows, skippedOwners } = options;
    const rows = await prisma.knowledgeChunk.findMany({
      where: {
        tenantId,
        ...(scope === "novel" && id ? { novelId: id } : {}),
        ...(scope === "world" && id ? { worldId: id } : {}),
        OR: [
          { embedProvider: LOCAL_EMBED_PROVIDER },
          { metadataJson: null },
          { NOT: { metadataJson: { contains: activeFingerprint } } },
        ],
      },
      select: {
        ownerType: true,
        ownerId: true,
        embedProvider: true,
        embedModel: true,
        embedVersion: true,
        metadataJson: true,
      },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: maxScanRows,
    });

    const grouped = new Map<string, { ownerType: RagOwnerType; ownerId: string; chunkCount: number }>();
    for (const row of rows) {
      if (!isChunkNeedsVectorBackfill(row, activeFingerprint)) {
        continue;
      }
      const ownerType = row.ownerType as RagOwnerType;
      const key = `${ownerType}:${row.ownerId}`;
      if (skippedOwners?.has(key)) {
        continue;
      }
      const current = grouped.get(key);
      if (current) {
        current.chunkCount += 1;
      } else if (grouped.size < maxOwners) {
        grouped.set(key, { ownerType, ownerId: row.ownerId, chunkCount: 1 });
      }
    }

    return {
      owners: Array.from(grouped.values()),
      scannedCount: rows.length,
    };
  }

  async enqueueVectorBackfill(options: {
    scope: RagBackfillScope;
    id?: string;
    tenantId?: string;
    limit?: number;
  }) {
    const tenantId = options.tenantId ?? ragConfig.defaultTenantId;
    const limit = Math.max(1, Math.min(options.limit ?? 200, 500));
    const embeddingSettings = await getRagEmbeddingSettings();
    const activeFingerprint = buildActiveVectorConfigFingerprint({
      provider: embeddingSettings.embeddingProvider,
      model: embeddingSettings.embeddingModel,
      embedVersion: embeddingSettings.collectionVersion,
      qdrantCollection: embeddingSettings.collectionName,
    });
    const { owners } = await this.findOwnersNeedingVectorBackfill({
      scope: options.scope,
      id: options.id,
      tenantId,
      activeFingerprint,
      maxOwners: limit,
      maxScanRows: Math.min(limit * 8, 2000),
    });
    const jobs: RagIndexJob[] = [];
    for (const owner of owners) {
      const existingActive = await prisma.ragIndexJob.findFirst({
        where: {
          tenantId,
          ownerType: owner.ownerType,
          ownerId: owner.ownerId,
          status: { in: ["queued", "running"] as RagJobStatus[] },
        },
        select: { id: true },
      });
      if (existingActive) {
        continue;
      }
      jobs.push(await this.queue.enqueueOwnerJob("rebuild", owner.ownerType, owner.ownerId, {
        tenantId,
        payload: { mode: "vector_backfill" satisfies RagIndexExecutionMode },
      }));
    }
    return {
      scope: options.scope,
      id: options.id ?? null,
      mode: "vector_backfill" as const,
      count: jobs.length,
      jobs,
    };
  }

  /**
   * Bounded idle backfill step invoked by RagWorker after healthy vector writes or config updates.
   * Strict per-tick caps prevent backfill from starving normal save/index traffic.
   */
  async runBoundedVectorBackfillStep(options?: {
    tenantId?: string;
    maxOwners?: number;
    maxChunks?: number;
    maxScanRows?: number;
    maxDurationMs?: number;
    skippedOwners?: ReadonlySet<string>;
  }): Promise<BoundedVectorBackfillResult> {
    const tenantId = options?.tenantId ?? ragConfig.defaultTenantId;
    const maxOwners = Math.max(1, options?.maxOwners ?? 1);
    const maxChunks = Math.max(1, options?.maxChunks ?? 32);
    const maxScanRows = Math.max(10, options?.maxScanRows ?? 200);
    const maxDurationMs = Math.max(200, options?.maxDurationMs ?? 3_000);
    const startedAt = Date.now();

    if (!ragConfig.qdrantUrl?.trim()) {
      return {
        processedOwners: 0,
        vectorReadyOwners: 0,
        vectorFailedOwners: 0,
        failedOwnerKeys: [],
        skippedOwnerKeys: [],
        exhausted: true,
      };
    }
    const embeddingSettings = await getRagEmbeddingSettings();
    if (typeof this.embeddingService?.isConfiguredForCurrentSettings === "function") {
      const check = await this.embeddingService.isConfiguredForCurrentSettings();
      if (!check.configured) {
        return {
          processedOwners: 0,
          vectorReadyOwners: 0,
          vectorFailedOwners: 0,
          failedOwnerKeys: [],
          skippedOwnerKeys: [],
          exhausted: true,
        };
      }
    }

    const activeFingerprint = buildActiveVectorConfigFingerprint({
      provider: embeddingSettings.embeddingProvider,
      model: embeddingSettings.embeddingModel,
      embedVersion: embeddingSettings.collectionVersion,
      qdrantCollection: embeddingSettings.collectionName,
    });

    const { owners, scannedCount } = await this.findOwnersNeedingVectorBackfill({
      scope: "all",
      tenantId,
      activeFingerprint,
      maxOwners: Math.max(maxOwners * 3, 6),
      maxScanRows,
      skippedOwners: options?.skippedOwners,
    });

    if (owners.length === 0) {
      return {
        processedOwners: 0,
        vectorReadyOwners: 0,
        vectorFailedOwners: 0,
        failedOwnerKeys: [],
        skippedOwnerKeys: [],
        exhausted: scannedCount < maxScanRows,
      };
    }

    let processedOwners = 0;
    let processedChunks = 0;
    let vectorReadyOwners = 0;
    let vectorFailedOwners = 0;
    const failedOwnerKeys: string[] = [];
    const skippedOwnerKeys: string[] = [];

    for (const owner of owners) {
      if (processedOwners >= maxOwners) {
        break;
      }
      if (
        processedOwners > 0
        && (processedChunks + owner.chunkCount > maxChunks || Date.now() - startedAt >= maxDurationMs)
      ) {
        break;
      }
      const activeJob = await prisma.ragIndexJob.findFirst({
        where: {
          tenantId,
          ownerType: owner.ownerType,
          ownerId: owner.ownerId,
          status: { in: ["queued", "running"] as RagJobStatus[] },
        },
        select: { id: true },
      });
      if (activeJob) {
        continue;
      }

      const ownerKey = `${owner.ownerType}:${owner.ownerId}`;
      const result = await this.ownerIndexing.backfillOwnerVectors(owner.ownerType, owner.ownerId, tenantId);
      processedOwners += 1;
      processedChunks += Math.max(1, result.chunks);
      if (result.vectorStatus === "ready") {
        vectorReadyOwners += 1;
      } else if (result.vectorStatus === "failed") {
        vectorFailedOwners += 1;
        failedOwnerKeys.push(ownerKey);
        break;
      } else if (result.skipped) {
        skippedOwnerKeys.push(ownerKey);
      }
    }

    return {
      processedOwners,
      vectorReadyOwners,
      vectorFailedOwners,
      failedOwnerKeys,
      skippedOwnerKeys,
      exhausted: processedOwners === 0 && scannedCount < maxScanRows,
    };
  }
}
