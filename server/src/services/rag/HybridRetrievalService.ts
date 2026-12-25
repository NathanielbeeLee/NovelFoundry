import { filterCurrentRagChunks } from "./retrieval";
import { prisma } from "../../db/prisma";
import { ragConfig } from "../../config/rag";
import { compactSnippet, normalizeRagText, runWithConcurrency } from "./utils";
import { extractLexicalQueryTerms, scoreLexicalCandidates } from "./lexical/ChineseLexicalSearch";
import { buildActiveVectorConfigFingerprint } from "./indexing/sourceIdentity";
import { EmbeddingService } from "./EmbeddingService";
import { VectorStoreService } from "./VectorStoreService";
import { resolveKnowledgeDocumentIds } from "../knowledge/common";
import { RAG_OWNER_TYPES, type RagOwnerType, type RagSearchOptions, type RetrievedChunk } from "./types";
import { hasRagFacets, normalizeRagFacets, type RagChunkFacets } from "./chunkFacets";
import { RagRetrievalTracer } from "./RagRetrievalTracer";
import { RagRerankerService, resolveRerankerCandidateLimit } from "./RagRerankerService";

const RRF_K = 60;
const LEXICAL_STRENGTH_WEIGHT = 0.035;
const VECTOR_STRENGTH_WEIGHT = 0.015;
const MAX_RECENCY_BOOST = 0.15;
const KEYWORD_TERM_CONCURRENCY = 4;
const MAX_TEMPORAL_CHAPTER_PREFILTER = 500;
const MAX_TEMPORAL_PROJECTION_PREFILTER = 200;

const NON_KNOWLEDGE_OWNER_TYPES = RAG_OWNER_TYPES.filter((item) => item !== "knowledge_document");
const TEMPORAL_RETRIEVAL_PURPOSES = new Set(["chapter_writing", "chapter_planning", "chapter_audit"]);
const TEMPORAL_SAFE_BASE_OWNER_TYPES: RagOwnerType[] = [
  "chapter",
  "chapter_summary",
  "consistency_fact",
  "character_timeline",
  "world",
  "bible",
];

function toOwnerTypes(raw?: RagOwnerType[]): RagOwnerType[] | undefined {
  if (!raw || raw.length === 0) {
    return undefined;
  }
  return Array.from(new Set(raw));
}

function toOwnerIds(raw?: string[]): string[] | undefined {
  if (!raw || raw.length === 0) {
    return undefined;
  }
  return Array.from(new Set(raw.map((item) => item.trim()).filter(Boolean)));
}

interface SearchScopeOptions {
  tenantId: string;
  novelId?: string;
  worldId?: string;
  ownerTypes?: RagOwnerType[];
  ownerIds?: string[];
  facets?: RagChunkFacets;
  vectorCandidates?: number;
  keywordCandidates?: number;
  maxChapterOrder?: number;
}

export interface RagFacetRetrievalOptions extends Omit<RagSearchOptions, "facets"> {
  query: string;
  facets: RagChunkFacets;
}

interface VectorSearchOutcome {
  rows: RetrievedChunk[];
  vectorConfigFingerprint?: string;
  vectorConfig?: {
    provider: string;
    model: string;
    embedVersion: number;
  };
}

function buildFacetWhere(facets?: RagChunkFacets) {
  if (!hasRagFacets(facets)) {
    return [];
  }
  return Object.entries(facets ?? {}).flatMap(([key, values]) => {
    const normalizedValues = Array.from(new Set((values ?? []).map((item) => item.trim()).filter(Boolean)));
    if (normalizedValues.length === 0) {
      return [];
    }
    return [{
      OR: normalizedValues.map((value) => ({
        facetKeys: { contains: `|${key}=${value}|` },
      })),
    }];
  });
}

export class HybridRetrievalService {
  constructor(
    private readonly embeddingService: EmbeddingService,
    private readonly vectorStoreService: VectorStoreService,
    private readonly rerankerService: RagRerankerService = new RagRerankerService(),
  ) {}

  private fuseRrf(vectorResults: RetrievedChunk[], keywordResults: RetrievedChunk[], finalTopK: number): RetrievedChunk[] {
    const scoreMap = new Map<string, { item: RetrievedChunk; score: number }>();
    const maxKeywordScore = keywordResults.reduce((max, item) => Math.max(max, item.score), 0);

    vectorResults.forEach((item, index) => {
      const key = item.id;
      const current = scoreMap.get(key);
      const vectorStrength = item.score > 0
        ? VECTOR_STRENGTH_WEIGHT * Math.min(1, Math.max(0, item.score))
        : 0;
      const nextScore = (current?.score ?? 0) + 1 / (RRF_K + index + 1) + vectorStrength;
      scoreMap.set(key, {
        item: current?.item ?? item,
        score: nextScore,
      });
    });

    keywordResults.forEach((item, index) => {
      const key = item.id;
      const current = scoreMap.get(key);
      const lexicalStrength = maxKeywordScore > 0 && item.score > 0
        ? LEXICAL_STRENGTH_WEIGHT * (item.score / maxKeywordScore)
        : 0;
      const nextScore = (current?.score ?? 0) + 1 / (RRF_K + index + 1) + lexicalStrength;
      const baseItem = current?.item ?? item;
      scoreMap.set(key, {
        item: {
          ...baseItem,
          matchedKeyword: true,
        },
        score: nextScore,
      });
    });

    return Array.from(scoreMap.values())
      .sort((a, b) => b.score - a.score || a.item.chunkOrder - b.item.chunkOrder)
      .slice(0, finalTopK)
      .map((entry) => ({
        ...entry.item,
        score: entry.score,
      }));
  }

  /**
   * Bounded narrative recency boost: rewards nearby chapters by up to +15% as a relevance-preserving
   * tie-breaker instead of applying destructive exponential decay that crushes distant exact evidence.
   */
  private applyNarrativeDecay(
    chunks: RetrievedChunk[],
    currentChapterOrder: number,
    decayRate: number,
  ): RetrievedChunk[] {
    if (!Number.isFinite(decayRate) || decayRate <= 0) {
      return chunks;
    }
    return chunks.map((chunk) => {
      let chapterOrder: number | undefined;
      let importance: string | undefined;
      if (chunk.metadataJson) {
        try {
          const meta = JSON.parse(chunk.metadataJson) as Record<string, unknown>;
          chapterOrder = typeof meta.chapterOrder === "number"
            ? meta.chapterOrder
            : typeof meta.order === "number"
              ? meta.order
              : undefined;
          importance = typeof meta.importance === "string" ? meta.importance : undefined;
        } catch {
          // ignore
        }
      }
      if (chapterOrder == null) return chunk;
      const isCritical = importance === "critical";
      const distance = Math.abs(currentChapterOrder - chapterOrder);
      const recencyFactor = isCritical ? 1 : Math.exp(-decayRate * distance);
      const multiplier = 1 + MAX_RECENCY_BOOST * recencyFactor;
      return { ...chunk, score: chunk.score * multiplier };
    });
  }

  private extractContextPrefix(metadataJson: string | null | undefined): string | undefined {
    if (!metadataJson) {
      return undefined;
    }
    try {
      const metadata = JSON.parse(metadataJson) as Record<string, unknown>;
      return typeof metadata.contextPrefix === "string" && metadata.contextPrefix.trim()
        ? metadata.contextPrefix.trim()
        : undefined;
    } catch {
      return undefined;
    }
  }

  private async buildTemporalPrefilterClauses(
    options: SearchScopeOptions,
    ownerTypes?: RagOwnerType[],
  ): Promise<Array<Record<string, unknown>>> {
    if (
      !options.novelId
      || typeof options.maxChapterOrder !== "number"
      || !Number.isFinite(options.maxChapterOrder)
      || options.maxChapterOrder <= 0
      || typeof prisma.chapter?.findMany !== "function"
    ) {
      return [];
    }
    const wantsChapter = !ownerTypes || ownerTypes.includes("chapter") || ownerTypes.includes("chapter_summary");
    const wantsFact = !ownerTypes || ownerTypes.includes("consistency_fact");
    const wantsTimeline = !ownerTypes || ownerTypes.includes("character_timeline");
    if (!wantsChapter && !wantsFact && !wantsTimeline) {
      return [];
    }

    const eligibleChapters = await prisma.chapter.findMany({
      where: {
        novelId: options.novelId,
        order: { lte: options.maxChapterOrder },
      },
      select: { id: true },
      take: MAX_TEMPORAL_CHAPTER_PREFILTER + 1,
    });
    if (!Array.isArray(eligibleChapters) || eligibleChapters.length > MAX_TEMPORAL_CHAPTER_PREFILTER) {
      return [];
    }
    const eligibleChapterIds = eligibleChapters.map((row) => row.id);
    const clauses: Array<Record<string, unknown>> = [];

    if (wantsChapter) {
      clauses.push(
        eligibleChapterIds.length > 0
          ? {
            OR: [
              { ownerType: { notIn: ["chapter", "chapter_summary"] } },
              { ownerId: { in: eligibleChapterIds } },
            ],
          }
          : { ownerType: { notIn: ["chapter", "chapter_summary"] } },
      );
    }

    if (eligibleChapterIds.length <= MAX_TEMPORAL_PROJECTION_PREFILTER) {
      if (wantsFact && typeof prisma.consistencyFact?.findMany === "function") {
        const facts = eligibleChapterIds.length > 0
          ? await prisma.consistencyFact.findMany({
            where: { novelId: options.novelId, chapterId: { in: eligibleChapterIds } },
            select: { id: true },
            take: MAX_TEMPORAL_CHAPTER_PREFILTER + 1,
          })
          : [];
        if (Array.isArray(facts) && facts.length <= MAX_TEMPORAL_CHAPTER_PREFILTER) {
          const factIds = facts.map((row) => row.id);
          clauses.push(
            factIds.length > 0
              ? {
                OR: [
                  { ownerType: { not: "consistency_fact" } },
                  { ownerId: { in: factIds } },
                ],
              }
              : { ownerType: { not: "consistency_fact" } },
          );
        }
      }
      if (wantsTimeline && typeof prisma.characterTimeline?.findMany === "function") {
        const timelines = eligibleChapterIds.length > 0
          ? await prisma.characterTimeline.findMany({
            where: { novelId: options.novelId, chapterId: { in: eligibleChapterIds } },
            select: { id: true },
            take: MAX_TEMPORAL_CHAPTER_PREFILTER + 1,
          })
          : [];
        if (Array.isArray(timelines) && timelines.length <= MAX_TEMPORAL_CHAPTER_PREFILTER) {
          const timelineIds = timelines.map((row) => row.id);
          clauses.push(
            timelineIds.length > 0
              ? {
                OR: [
                  { ownerType: { not: "character_timeline" } },
                  { ownerId: { in: timelineIds } },
                ],
              }
              : { ownerType: { not: "character_timeline" } },
          );
        }
      }
    }

    return clauses;
  }

  private async keywordSearch(query: string, options: SearchScopeOptions): Promise<RetrievedChunk[]> {
    const extracted = extractLexicalQueryTerms(query);
    if (extracted.dbTerms.length === 0) {
      return [];
    }
    const ownerTypes = toOwnerTypes(options.ownerTypes);
    const ownerIds = toOwnerIds(options.ownerIds);
    const keywordLimit = options.keywordCandidates ?? ragConfig.keywordCandidates;
    const perTermLimit = Math.max(keywordLimit, 40);

    const facetClauses = buildFacetWhere(options.facets);
    const temporalClauses = await this.buildTemporalPrefilterClauses(options, ownerTypes);
    const andClauses = [...facetClauses, ...temporalClauses];

    const baseWhere = {
      tenantId: options.tenantId,
      ...(options.novelId ? { novelId: options.novelId } : {}),
      ...(options.worldId ? { worldId: options.worldId } : {}),
      ...(ownerTypes ? { ownerType: { in: ownerTypes } } : {}),
      ...(ownerIds ? { ownerId: { in: ownerIds } } : {}),
      ...(andClauses.length > 0 ? { AND: andClauses } : {}),
    };

    const rowMap = new Map<string, {
      id: string;
      ownerType: RagOwnerType;
      ownerId: string;
      title: string | null;
      chunkText: string;
      chunkOrder: number;
      novelId: string | null;
      worldId: string | null;
      metadataJson: string | null;
      contextPrefix?: string;
    }>();
    const termFetchCounts = new Map<string, number>();

    await runWithConcurrency(extracted.dbTerms, KEYWORD_TERM_CONCURRENCY, async (term) => {
      const rows = await prisma.knowledgeChunk.findMany({
        where: {
          ...baseWhere,
          OR: [
            { chunkText: { contains: term.text } },
            { title: { contains: term.text } },
            { metadataJson: { contains: term.text } },
          ],
        },
        orderBy: [{ updatedAt: "desc" }, { chunkOrder: "asc" }],
        take: perTermLimit,
      });
      termFetchCounts.set(term.text, rows.length);
      for (const row of rows) {
        if (!rowMap.has(row.id)) {
          rowMap.set(row.id, {
            id: row.id,
            ownerType: row.ownerType as RagOwnerType,
            ownerId: row.ownerId,
            title: row.title ?? null,
            chunkText: row.chunkText,
            chunkOrder: row.chunkOrder,
            novelId: row.novelId ?? null,
            worldId: row.worldId ?? null,
            metadataJson: row.metadataJson ?? null,
            contextPrefix: this.extractContextPrefix(row.metadataJson),
          });
        }
      }
    });

    const scored = scoreLexicalCandidates(
      Array.from(rowMap.values()),
      extracted.scoringTerms,
      termFetchCounts,
      perTermLimit,
    );

    return scored.slice(0, keywordLimit).map((row) => ({
      id: row.id,
      ownerType: row.ownerType,
      ownerId: row.ownerId,
      score: row.lexicalScore,
      title: row.title ?? undefined,
      chunkText: row.chunkText,
      chunkOrder: row.chunkOrder,
      novelId: row.novelId ?? undefined,
      worldId: row.worldId ?? undefined,
      metadataJson: row.metadataJson ?? undefined,
      contextPrefix: row.contextPrefix,
      matchedKeyword: true,
      source: "keyword" as const,
      retrievalSource: "keyword" as const,
    }));
  }

  private async vectorSearch(query: string, options: SearchScopeOptions): Promise<VectorSearchOutcome> {
    try {
      const embedding = await this.embeddingService.embedTexts([query]);
      const queryVector = embedding.vectors[0];
      if (!queryVector || queryVector.length === 0) {
        return { rows: [] };
      }
      const vectorConfig = {
        provider: embedding.provider,
        model: embedding.model,
        embedVersion: ragConfig.embeddingVersion,
      };
      const vectorConfigFingerprint = buildActiveVectorConfigFingerprint(vectorConfig);
      await this.vectorStoreService.ensureCollection(queryVector.length);
      const searchRows = await this.vectorStoreService.search(
        queryVector,
        options.vectorCandidates ?? ragConfig.vectorCandidates,
        {
          tenantId: options.tenantId,
          novelId: options.novelId,
          worldId: options.worldId,
          ownerTypes: toOwnerTypes(options.ownerTypes),
          ownerIds: toOwnerIds(options.ownerIds),
          facets: options.facets,
        },
      );
      return {
        vectorConfigFingerprint,
        vectorConfig,
        rows: searchRows.map((row) => ({
          id: row.id,
          ownerType: row.payload.ownerType,
          ownerId: row.payload.ownerId,
          score: row.score,
          title: row.payload.title,
          chunkText: row.payload.chunkText,
          chunkOrder: row.payload.chunkOrder,
          novelId: row.payload.novelId,
          worldId: row.payload.worldId,
          metadataJson: row.payload.metadataJson,
          contextPrefix: row.payload.contextPrefix ?? this.extractContextPrefix(row.payload.metadataJson),
          source: "vector" as const,
          retrievalSource: "vector" as const,
        })),
      };
    } catch {
      return { rows: [] };
    }
  }

  async retrieve(query: string, options: RagSearchOptions = {}): Promise<RetrievedChunk[]> {
    if (!ragConfig.enabled) {
      return [];
    }
    const normalizedQuery = normalizeRagText(query);
    if (!normalizedQuery) {
      return [];
    }
    const tenantId = options.tenantId ?? ragConfig.defaultTenantId;
    const tracer = new RagRetrievalTracer({
      query: normalizedQuery,
      tenantId,
      novelId: options.novelId,
      worldId: options.worldId,
      options,
    });

    try {
      const finalTopK = options.finalTopK ?? ragConfig.finalTopK;
      const rerankerCandidateLimit = resolveRerankerCandidateLimit(finalTopK, options.rerankerCandidateLimit);
      const fusionTopK = (options.rerankerEnabled ?? ragConfig.rerankerEnabled)
        ? Math.max(finalTopK, rerankerCandidateLimit)
        : finalTopK;
      const facets = normalizeRagFacets(options.facets);
      const isTemporalPurpose = Boolean(options.purpose && TEMPORAL_RETRIEVAL_PURPOSES.has(options.purpose));
      const strictKnowledgeBindings = options.strictKnowledgeBindings ?? isTemporalPurpose;
      const originalGenerationOnly = options.originalGenerationOnly ?? isTemporalPurpose;
      const effectiveMaxChapterOrder = typeof options.maxChapterOrder === "number" && Number.isFinite(options.maxChapterOrder)
        ? options.maxChapterOrder
        : (isTemporalPurpose && typeof options.currentChapterOrder === "number" && Number.isFinite(options.currentChapterOrder)
          ? Math.max(0, options.currentChapterOrder - 1)
          : undefined);
      const excludeChapterScopedOwners = (isTemporalPurpose && effectiveMaxChapterOrder === undefined)
        || (typeof effectiveMaxChapterOrder === "number" && effectiveMaxChapterOrder <= 0);
      const chapterScopedSet = new Set<RagOwnerType>(["chapter", "chapter_summary", "consistency_fact", "character_timeline"]);
      const basePool = isTemporalPurpose ? TEMPORAL_SAFE_BASE_OWNER_TYPES : NON_KNOWLEDGE_OWNER_TYPES;
      const allowedBasePool = excludeChapterScopedOwners
        ? basePool.filter((item) => !chapterScopedSet.has(item))
        : basePool;
      const filteredBaseOwnerTypes = (options.ownerTypes ?? allowedBasePool)
        .filter((item) => item !== "knowledge_document" && allowedBasePool.includes(item));
      const baseOwnerTypes = options.ownerTypes
        ? toOwnerTypes(filteredBaseOwnerTypes)
        : toOwnerTypes(allowedBasePool);
      const bindingTarget = options.novelId
        ? { targetType: "novel" as const, targetId: options.novelId }
        : options.worldId
          ? { targetType: "world" as const, targetId: options.worldId }
          : undefined;
      const shouldSearchKnowledgeDocuments = Array.isArray(options.knowledgeDocumentIds)
        || !options.ownerTypes
        || options.ownerTypes.includes("knowledge_document");
      const knowledgeDocumentIds = shouldSearchKnowledgeDocuments
        ? await resolveKnowledgeDocumentIds({
          targetType: bindingTarget?.targetType,
          targetId: bindingTarget?.targetId,
          knowledgeDocumentIds: options.knowledgeDocumentIds,
          allowGlobalFallback: !strictKnowledgeBindings && !originalGenerationOnly,
          originalGenerationOnly,
          allowContinuationMode: Boolean(options.novelId),
        })
        : [];
      let activeVectorConfigFingerprint = buildActiveVectorConfigFingerprint();
      let activeVectorConfig: { provider: string; model: string; embedVersion: number } = {
        provider: ragConfig.embeddingProvider,
        model: ragConfig.embeddingModel,
        embedVersion: ragConfig.embeddingVersion,
      };
      const buildChunkFilterOptions = () => ({
        maxChapterOrder: effectiveMaxChapterOrder,
        purpose: options.purpose,
        strictKnowledgeBindings,
        originalGenerationOnly,
        bindingTarget,
        vectorConfigFingerprint: activeVectorConfigFingerprint,
        vectorConfig: activeVectorConfig,
      });

      const baseScope: SearchScopeOptions | null = options.ownerTypes && filteredBaseOwnerTypes.length === 0
        ? null
        : {
          tenantId,
          novelId: options.novelId,
          worldId: options.worldId,
          ownerTypes: baseOwnerTypes,
          facets,
          vectorCandidates: options.vectorCandidates,
          keywordCandidates: options.keywordCandidates,
          maxChapterOrder: effectiveMaxChapterOrder,
        };
      const knowledgeScope: SearchScopeOptions | null = knowledgeDocumentIds.length > 0
        ? {
          tenantId,
          ownerTypes: ["knowledge_document"],
          ownerIds: knowledgeDocumentIds,
          facets,
          vectorCandidates: options.vectorCandidates,
          keywordCandidates: options.keywordCandidates,
        }
        : null;
      tracer.setScope({
        resolvedKnowledgeDocumentIds: knowledgeDocumentIds,
        baseOwnerTypes,
        shouldSearchKnowledgeDocuments,
      });

      const runSearches = async (scopes: {
        baseScope: SearchScopeOptions | null;
        knowledgeScope: SearchScopeOptions | null;
      }) => {
        const traceVectorSearch = async (scope: SearchScopeOptions): Promise<VectorSearchOutcome> => {
          const startedAt = Date.now();
          const outcome = await this.vectorSearch(normalizedQuery, scope);
          const rows = Array.isArray(outcome) ? outcome : outcome.rows;
          tracer.record("vector", {
            elapsedMs: Date.now() - startedAt,
            count: rows.length,
          });
          return Array.isArray(outcome) ? { rows } : outcome;
        };
        const traceKeywordSearch = async (scope: SearchScopeOptions): Promise<RetrievedChunk[]> => {
          const startedAt = Date.now();
          const rows = await this.keywordSearch(normalizedQuery, scope);
          tracer.record("keyword", {
            elapsedMs: Date.now() - startedAt,
            count: rows.length,
          });
          return rows;
        };
        const [
          baseVectorOutcome,
          baseKeywordRows,
          knowledgeVectorOutcome,
          knowledgeKeywordRows,
        ] = await Promise.all([
          scopes.baseScope ? traceVectorSearch(scopes.baseScope) : Promise.resolve({ rows: [] } as VectorSearchOutcome),
          scopes.baseScope ? traceKeywordSearch(scopes.baseScope) : Promise.resolve([] as RetrievedChunk[]),
          scopes.knowledgeScope ? traceVectorSearch(scopes.knowledgeScope) : Promise.resolve({ rows: [] } as VectorSearchOutcome),
          scopes.knowledgeScope ? traceKeywordSearch(scopes.knowledgeScope) : Promise.resolve([] as RetrievedChunk[]),
        ]);
        const resolvedVectorMeta = baseVectorOutcome.vectorConfigFingerprint
          ? baseVectorOutcome
          : knowledgeVectorOutcome;
        if (resolvedVectorMeta.vectorConfigFingerprint && resolvedVectorMeta.vectorConfig) {
          activeVectorConfigFingerprint = resolvedVectorMeta.vectorConfigFingerprint;
          activeVectorConfig = resolvedVectorMeta.vectorConfig;
        }
        const fusionStartedAt = Date.now();
        const currentRows = await filterCurrentRagChunks([
          ...baseVectorOutcome.rows,
          ...knowledgeVectorOutcome.rows,
          ...baseKeywordRows,
          ...knowledgeKeywordRows,
        ], tenantId, buildChunkFilterOptions());
        const excludedChapterIdSet = Array.isArray(options.excludeChapterIds) && options.excludeChapterIds.length > 0
          ? new Set(options.excludeChapterIds.map((id) => id.trim()).filter(Boolean))
          : null;
        const dedupedRows = excludedChapterIdSet
          ? currentRows.filter((row) => !(
            (row.ownerType === "chapter" || row.ownerType === "chapter_summary")
            && excludedChapterIdSet.has(row.ownerId)
          ))
          : currentRows;
        const fusedRows = this.fuseRrf(
          dedupedRows.filter((row) => row.source === "vector"),
          dedupedRows.filter((row) => row.source === "keyword"),
          fusionTopK,
        );
        tracer.record("fusion", {
          elapsedMs: Date.now() - fusionStartedAt,
          count: fusedRows.length,
        });
        return fusedRows;
      };

      let fused = await runSearches({ baseScope, knowledgeScope });
      if (fused.length === 0 && hasRagFacets(facets)) {
        tracer.record("fallback", { triggered: true });
        fused = await runSearches({
          baseScope: baseScope ? { ...baseScope, facets: undefined } : null,
          knowledgeScope: knowledgeScope ? { ...knowledgeScope, facets: undefined } : null,
        });
      }

      if ((options.rerankerEnabled ?? ragConfig.rerankerEnabled) && fused.length > 0) {
        const rerankerStartedAt = Date.now();
        const candidates = fused.slice(0, rerankerCandidateLimit);
        const rerankerOutput = await this.rerankerService.rerank({
          query: normalizedQuery,
          topK: Math.min(finalTopK, candidates.length),
          documents: candidates.map((item) => ({
            id: item.id,
            title: item.title,
            text: [item.contextPrefix, item.chunkText].filter(Boolean).join("\n\n"),
            ownerType: item.ownerType,
            ownerId: item.ownerId,
          })),
        });
        tracer.record("reranker", {
          elapsedMs: Date.now() - rerankerStartedAt,
          used: rerankerOutput.used,
          inputCount: candidates.length,
          outputCount: rerankerOutput.results.length,
          error: rerankerOutput.error,
        });
        if (rerankerOutput.used && rerankerOutput.results.length > 0) {
          fused = this.rerankerService.applyResults(candidates, rerankerOutput.results);
        }
      }

      const currentChapterOrder = options.currentChapterOrder;
      const decayRate = options.narrativeDecayRate ?? 0.05;
      if (currentChapterOrder != null && Number.isFinite(currentChapterOrder)) {
        const decayStartedAt = Date.now();
        fused = this.applyNarrativeDecay(fused, currentChapterOrder, decayRate);
        fused = fused
          .sort((a, b) => b.score - a.score || a.chunkOrder - b.chunkOrder)
          .slice(0, finalTopK);
        tracer.record("decay", { elapsedMs: Date.now() - decayStartedAt });
      } else {
        fused = fused.slice(0, finalTopK);
      }

      // Reranking may await external work; recheck source freshness and vector config at the return boundary.
      fused = await filterCurrentRagChunks(fused, tenantId, buildChunkFilterOptions());
      tracer.record("hits", { rows: fused });
      return fused;
    } finally {
      tracer.flushAsync();
    }
  }

  async retrieveByFacet(input: RagFacetRetrievalOptions): Promise<RetrievedChunk[]> {
    const { query, facets, ...options } = input;
    return this.retrieve(query, {
      ...options,
      facets,
    });
  }

  async buildContextBlock(query: string, options: RagSearchOptions = {}): Promise<string> {
    const rows = await this.retrieve(query, options);
    if (rows.length === 0) {
      return "";
    }
    return rows
      .map((item, index) => {
        const sourceLabel = item.source === "reranked" ? "reranked" : item.source === "vector" ? "vector" : "keyword";
        const title = item.title?.trim() ? ` | ${item.title.trim()}` : "";
        const contextPrefix = item.contextPrefix?.trim() ? `${item.contextPrefix.trim()}\n` : "";
        return `[RAG-${index + 1}] (${sourceLabel}) ${item.ownerType}:${item.ownerId}${title}\n${contextPrefix}${compactSnippet(item.chunkText)}`;
      })
      .join("\n\n");
  }
}
