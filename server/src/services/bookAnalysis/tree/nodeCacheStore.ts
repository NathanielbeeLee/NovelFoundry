import { createHash } from "node:crypto";
import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import { prisma } from "../../../db/prisma";
import type { SourceNote } from "../shared/bookAnalysis.types";
import { safeParseJSON } from "../shared/bookAnalysis.utils";

export interface BookAnalysisNodeCacheIdentity {
  documentVersionId: string;
  provider: LLMProvider;
  model: string;
  temperature: number;
  notesMaxTokens: number;
  segmentVersion: number;
}

export interface PersistedScopeCachePayload {
  notes: SourceNote[];
  openingNotes?: SourceNote[];
  leafNotes?: SourceNote[];
  rollupDepth: number;
  coversOpeningChapters: boolean;
  segmentCount: number;
}

interface ScopeCacheEnvelopeV3 {
  version: 3;
  notes: SourceNote[];
  openingNotes: SourceNote[];
  leafNotes: SourceNote[];
  rollupDepth: number;
  coversOpeningChapters: boolean;
}

const NODE_LOOKUP_BATCH_SIZE = 100;

export function buildLeafNodeCacheKey(contentHash: string): string {
  return `v3/leaf/${contentHash.slice(0, 32)}`;
}

export function buildRollupNodeCacheKey(input: {
  depth: number;
  promptVersionTag: string;
  rangeLabel: string;
  childDigests: string[];
}): string {
  const hash = createHash("sha256")
    .update(input.promptVersionTag)
    .update("\0")
    .update(`d${input.depth}`)
    .update("\0")
    .update(input.rangeLabel)
    .update("\0")
    .update(input.childDigests.join("|"))
    .digest("hex");
  return `v3/rollup/d${input.depth}/${hash.slice(0, 32)}`;
}

function isValidSourceNote(value: unknown): value is SourceNote {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const row = value as Record<string, unknown>;
  return typeof row.sourceLabel === "string" && typeof row.summary === "string" && row.summary.trim().length > 0;
}

function parseSingleNodeCacheJson(notesJson: string | null | undefined): SourceNote | null {
  if (!notesJson) {
    return null;
  }
  const parsed = safeParseJSON<unknown>(notesJson, null);
  if (Array.isArray(parsed)) {
    return parsed.length > 0 && isValidSourceNote(parsed[0]) ? parsed[0] : null;
  }
  return isValidSourceNote(parsed) ? parsed : null;
}

function parseScopeCacheJson(
  notesJson: string | null | undefined,
  segmentCount: number,
): PersistedScopeCachePayload | null {
  if (!notesJson) {
    return null;
  }
  const parsed = safeParseJSON<unknown>(notesJson, null);
  if (Array.isArray(parsed)) {
    const notes = parsed.filter(isValidSourceNote);
    if (notes.length !== parsed.length || notes.length === 0) {
      return null;
    }
    return {
      notes,
      rollupDepth: 0,
      coversOpeningChapters: true,
      segmentCount,
    };
  }
  if (parsed && typeof parsed === "object") {
    const env = parsed as Partial<ScopeCacheEnvelopeV3>;
    if (env.version === 3 && Array.isArray(env.notes) && env.notes.every(isValidSourceNote) && env.notes.length > 0) {
      return {
        notes: env.notes,
        openingNotes: Array.isArray(env.openingNotes) ? env.openingNotes.filter(isValidSourceNote) : [],
        leafNotes: Array.isArray(env.leafNotes) ? env.leafNotes.filter(isValidSourceNote) : env.notes,
        rollupDepth: typeof env.rollupDepth === "number" && Number.isFinite(env.rollupDepth) ? env.rollupDepth : 0,
        coversOpeningChapters: env.coversOpeningChapters !== false,
        segmentCount,
      };
    }
  }
  return null;
}

function buildWhereKey(identity: BookAnalysisNodeCacheIdentity, sourceScopeKey: string) {
  return {
    documentVersionId_sourceScopeKey_provider_model_temperature_notesMaxTokens_segmentVersion: {
      documentVersionId: identity.documentVersionId,
      sourceScopeKey,
      provider: identity.provider,
      model: identity.model,
      temperature: identity.temperature,
      notesMaxTokens: identity.notesMaxTokens,
      segmentVersion: identity.segmentVersion,
    },
  };
}

export class BookAnalysisNodeCacheStore {
  async loadScopeCache(
    identity: BookAnalysisNodeCacheIdentity,
    sourceScopeKey: string,
  ): Promise<PersistedScopeCachePayload | null> {
    const cached = await prisma.bookAnalysisSourceCache.findUnique({
      where: buildWhereKey(identity, sourceScopeKey),
    });
    if (!cached) {
      return null;
    }
    return parseScopeCacheJson(cached.notesJson, cached.segmentCount);
  }

  async saveScopeCache(
    identity: BookAnalysisNodeCacheIdentity,
    sourceScopeKey: string,
    payload: PersistedScopeCachePayload,
    options: { preferLegacyArrayFormat?: boolean } = {},
  ): Promise<void> {
    const notesJson = options.preferLegacyArrayFormat
      ? JSON.stringify(payload.notes)
      : JSON.stringify({
          version: 3,
          notes: payload.notes,
          openingNotes: payload.openingNotes ?? [],
          leafNotes: payload.leafNotes ?? payload.notes,
          rollupDepth: payload.rollupDepth,
          coversOpeningChapters: payload.coversOpeningChapters,
        } satisfies ScopeCacheEnvelopeV3);

    await prisma.bookAnalysisSourceCache.upsert({
      where: buildWhereKey(identity, sourceScopeKey),
      update: {
        segmentCount: payload.segmentCount,
        notesJson,
      },
      create: {
        documentVersionId: identity.documentVersionId,
        sourceScopeKey,
        provider: identity.provider,
        model: identity.model,
        temperature: identity.temperature,
        notesMaxTokens: identity.notesMaxTokens,
        segmentVersion: identity.segmentVersion,
        segmentCount: payload.segmentCount,
        notesJson,
      },
    });
  }

  async loadNodeBatch(
    identity: BookAnalysisNodeCacheIdentity,
    nodeKeys: string[],
  ): Promise<Map<string, SourceNote>> {
    const uniqueKeys = Array.from(new Set(nodeKeys.filter(Boolean)));
    const result = new Map<string, SourceNote>();
    if (uniqueKeys.length === 0) {
      return result;
    }

    const findMany = (prisma.bookAnalysisSourceCache as { findMany?: typeof prisma.bookAnalysisSourceCache.findMany }).findMany;
    if (typeof findMany === "function") {
      try {
        for (let offset = 0; offset < uniqueKeys.length; offset += NODE_LOOKUP_BATCH_SIZE) {
          const slice = uniqueKeys.slice(offset, offset + NODE_LOOKUP_BATCH_SIZE);
          const rows = await findMany({
            where: {
              documentVersionId: identity.documentVersionId,
              provider: identity.provider,
              model: identity.model,
              temperature: identity.temperature,
              notesMaxTokens: identity.notesMaxTokens,
              segmentVersion: identity.segmentVersion,
              sourceScopeKey: { in: slice },
            },
          });
          if (Array.isArray(rows)) {
            for (const row of rows) {
              const parsed = parseSingleNodeCacheJson(row.notesJson);
              if (parsed) {
                result.set(row.sourceScopeKey, parsed);
              }
            }
          }
        }
        return result;
      } catch {
        // Fall through to findUnique per key if findMany is unavailable in a minimal test mock.
      }
    }

    for (const key of uniqueKeys) {
      const row = await prisma.bookAnalysisSourceCache.findUnique({
        where: buildWhereKey(identity, key),
      });
      const parsed = parseSingleNodeCacheJson(row?.notesJson);
      if (parsed) {
        result.set(key, parsed);
      }
    }
    return result;
  }

  async saveNode(
    identity: BookAnalysisNodeCacheIdentity,
    nodeKey: string,
    note: SourceNote,
    segmentCount = 1,
  ): Promise<void> {
    const notesJson = JSON.stringify([note]);
    await prisma.bookAnalysisSourceCache.upsert({
      where: buildWhereKey(identity, nodeKey),
      update: {
        segmentCount,
        notesJson,
      },
      create: {
        documentVersionId: identity.documentVersionId,
        sourceScopeKey: nodeKey,
        provider: identity.provider,
        model: identity.model,
        temperature: identity.temperature,
        notesMaxTokens: identity.notesMaxTokens,
        segmentVersion: identity.segmentVersion,
        segmentCount,
        notesJson,
      },
    });
  }
}
