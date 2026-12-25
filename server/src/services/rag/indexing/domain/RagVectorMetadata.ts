import { createHash } from "node:crypto";
import { ragConfig } from "../../../../config/rag";

export type RagVectorStatus = "local_only" | "ready" | "failed";

export const LOCAL_EMBED_PROVIDER = "local";
export const LOCAL_EMBED_MODEL = "lexical";
export const LOCAL_EMBED_VERSION = 0;

export interface RagVectorConfigIdentity {
  provider: string;
  model: string;
  embedVersion: number;
  qdrantUrl: string;
  qdrantCollection: string;
}

export interface ChunkVectorMetadata {
  vectorStatus?: RagVectorStatus;
  vectorConfigFingerprint?: string | null;
  vectorSyncedAt?: string | null;
  vectorErrorCode?: string | null;
}

export interface ChunkVectorMetadataPatch {
  vectorStatus: RagVectorStatus;
  vectorConfigFingerprint: string | null;
  vectorSyncedAt?: string | null;
  vectorErrorCode?: string | null;
}

export function normalizeQdrantUrlForFingerprint(url: string | undefined | null): string {
  return (url ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

export function buildVectorConfigFingerprint(identity: RagVectorConfigIdentity): string {
  const payload = JSON.stringify({
    provider: (identity.provider ?? "").trim().toLowerCase(),
    model: (identity.model ?? "").trim(),
    embedVersion: Number.isFinite(identity.embedVersion) ? Math.floor(identity.embedVersion) : 1,
    qdrantUrl: normalizeQdrantUrlForFingerprint(identity.qdrantUrl),
    qdrantCollection: (identity.qdrantCollection ?? "").trim().toLowerCase(),
  });
  const digest = createHash("sha256").update(payload).digest("hex").slice(0, 24);
  return `vf1:${digest}`;
}

export function buildActiveVectorConfigIdentity(overrides?: Partial<RagVectorConfigIdentity>): RagVectorConfigIdentity {
  return {
    provider: overrides?.provider ?? ragConfig.embeddingProvider ?? "",
    model: overrides?.model ?? ragConfig.embeddingModel ?? "",
    embedVersion: overrides?.embedVersion ?? ragConfig.embeddingVersion ?? 1,
    qdrantUrl: overrides?.qdrantUrl ?? ragConfig.qdrantUrl ?? "",
    qdrantCollection: overrides?.qdrantCollection ?? ragConfig.qdrantCollection ?? "",
  };
}

export function buildActiveVectorConfigFingerprint(overrides?: Partial<RagVectorConfigIdentity>): string {
  return buildVectorConfigFingerprint(buildActiveVectorConfigIdentity(overrides));
}

export function parseChunkMetadataRecord(metadataJson: string | null | undefined): Record<string, unknown> {
  if (!metadataJson) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export function readChunkVectorMetadata(metadataJson: string | null | undefined): ChunkVectorMetadata {
  const record = parseChunkMetadataRecord(metadataJson);
  const rawStatus = record.vectorStatus;
  const vectorStatus: RagVectorStatus | undefined = rawStatus === "local_only"
    || rawStatus === "ready"
    || rawStatus === "failed"
    ? rawStatus
    : undefined;
  const vectorConfigFingerprint = typeof record.vectorConfigFingerprint === "string"
    ? record.vectorConfigFingerprint
    : record.vectorConfigFingerprint === null
      ? null
      : undefined;
  const vectorSyncedAt = typeof record.vectorSyncedAt === "string"
    ? record.vectorSyncedAt
    : record.vectorSyncedAt === null
      ? null
      : undefined;
  const vectorErrorCode = typeof record.vectorErrorCode === "string"
    ? record.vectorErrorCode
    : record.vectorErrorCode === null
      ? null
      : undefined;
  return {
    ...(vectorStatus !== undefined ? { vectorStatus } : {}),
    ...(vectorConfigFingerprint !== undefined ? { vectorConfigFingerprint } : {}),
    ...(vectorSyncedAt !== undefined ? { vectorSyncedAt } : {}),
    ...(vectorErrorCode !== undefined ? { vectorErrorCode } : {}),
  };
}

export function mergeChunkVectorMetadata(
  metadataJson: string | null | undefined,
  patch: ChunkVectorMetadataPatch,
): string {
  const base = parseChunkMetadataRecord(metadataJson);
  return JSON.stringify({
    ...base,
    vectorStatus: patch.vectorStatus,
    vectorConfigFingerprint: patch.vectorConfigFingerprint,
    vectorSyncedAt: patch.vectorSyncedAt ?? null,
    vectorErrorCode: patch.vectorErrorCode ?? null,
  });
}

export function classifyVectorErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/维度不匹配|dimension/i.test(message)) {
    return "collection_dimension_mismatch";
  }
  if (/API key is not configured|API URL is not configured|model is not configured/i.test(message)) {
    return "embedding_unconfigured";
  }
  if (/Qdrant.*超时|Qdrant.*timeout/i.test(message)) {
    return "qdrant_timeout";
  }
  if (/Qdrant/i.test(message)) {
    return "qdrant_unavailable";
  }
  if (/Embedding.*timed out|Embedding.*timeout/i.test(message)) {
    return "embedding_timeout";
  }
  if (/Embedding/i.test(message)) {
    return "embedding_failed";
  }
  if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed/i.test(message)) {
    return "network_unavailable";
  }
  return "vector_sync_failed";
}

export function isVectorChunkReadyForConfig(
  record: {
    metadataJson?: string | null;
    embedProvider?: string | null;
    embedModel?: string | null;
    embedVersion?: number | null;
  },
  activeFingerprint?: string,
  activeVectorConfig?: { provider: string; model: string; embedVersion: number },
): boolean {
  const meta = readChunkVectorMetadata(record.metadataJson);
  if (meta.vectorStatus !== undefined) {
    if (meta.vectorStatus !== "ready") {
      return false;
    }
    if (activeFingerprint && meta.vectorConfigFingerprint !== activeFingerprint) {
      return false;
    }
    return true;
  }
  // Legacy pre-P1.3 rows without explicit vectorStatus: reject local placeholders and mismatched embed configs.
  if (record.embedProvider === LOCAL_EMBED_PROVIDER) {
    return false;
  }
  if (
    activeVectorConfig
    && typeof record.embedProvider === "string" && record.embedProvider.trim().length > 0
    && typeof record.embedModel === "string" && record.embedModel.trim().length > 0
  ) {
    if (
      record.embedProvider.trim().toLowerCase() !== activeVectorConfig.provider.trim().toLowerCase()
      || record.embedModel.trim() !== activeVectorConfig.model.trim()
    ) {
      return false;
    }
    if (
      typeof record.embedVersion === "number"
      && Number.isFinite(record.embedVersion)
      && record.embedVersion !== activeVectorConfig.embedVersion
    ) {
      return false;
    }
  }
  return true;
}

export function isChunkNeedsVectorBackfill(
  record: {
    metadataJson?: string | null;
    embedProvider?: string | null;
    embedModel?: string | null;
    embedVersion?: number | null;
  },
  activeFingerprint: string,
): boolean {
  const meta = readChunkVectorMetadata(record.metadataJson);
  if (meta.vectorStatus !== "ready") {
    return true;
  }
  if (meta.vectorConfigFingerprint !== activeFingerprint) {
    return true;
  }
  if (record.embedProvider === LOCAL_EMBED_PROVIDER) {
    return true;
  }
  return false;
}
