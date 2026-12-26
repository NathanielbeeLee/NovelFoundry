import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import { isBuiltInProvider, PROVIDERS } from "../../../llm/providers";
import { AppError } from "../../../middleware/errorHandler";
import { runStructuredPrompt } from "../../../prompting/core/promptRunner";
import { bookAnalysisSourceNotePrompt } from "../../../prompting/prompts/bookAnalysis/bookAnalysis.prompts";
import {
  BookAnalysisBudgetGuard,
  estimateBookAnalysisCallTokens,
} from "./bookAnalysis.budget";
import {
  getBookAnalysisCacheSegmentVersion,
  getBookAnalysisNotesConcurrency,
} from "../shared/bookAnalysis.config";
import { runWithConcurrency } from "../infrastructure/bookAnalysis.concurrent";
import {
  formatCacheHitLabel,
  formatCacheLookupLabel,
  formatSegmentProgressLabel,
  getCacheHitProgress,
  getLoadingCacheProgress,
  getNotesStageProgress,
} from "../infrastructure/bookAnalysis.progress";
import type {
  BookAnalysisProgressUpdate,
  SourceNote,
  SourceNotesResult,
} from "../shared/bookAnalysis.types";
import {
  getNotesMaxTokens,
  getNotesMaxTokensCacheKey,
  normalizeMaxTokens,
  normalizeTemperature,
  toEvidenceList,
  toStringList,
} from "../shared/bookAnalysis.utils";
import {
  buildBoundedLeafSegments,
  OPENING_CHAPTER_WINDOW_COUNT,
  type BoundedLeafSegment,
} from "../tree/leafSegmentation";
import {
  BookAnalysisNodeCacheStore,
  buildLeafNodeCacheKey,
  type BookAnalysisNodeCacheIdentity,
} from "../tree/nodeCacheStore";
import {
  rollupNotesToBudget,
  type RollupNodeEntry,
} from "../tree/recursiveNoteRollup";

const SOURCE_NOTE_PROMPT_VERSION_TAG = "bookAnalysis.source.note@v1";

export interface GetOrBuildSourceNotesInput {
  analysisId?: string;
  documentVersionId: string;
  content: string;
  provider: LLMProvider;
  model?: string;
  temperature?: number;
  sectionMaxTokens?: number;
  maxInputTokens?: number;
  sourceScopeKey?: string;
  startChapterIndex?: number | null;
  endChapterIndex?: number | null;
  budgetGuard?: BookAnalysisBudgetGuard;
  ensureNotCancelled?: () => Promise<void>;
  onProgress?: (update: BookAnalysisProgressUpdate) => Promise<void>;
}

export class BookAnalysisSourceCacheService {
  constructor(private readonly nodeCacheStore = new BookAnalysisNodeCacheStore()) {}

  async getOrBuildSourceNotes(input: GetOrBuildSourceNotesInput): Promise<SourceNotesResult> {
    const cacheIdentity = this.buildCacheIdentity(
      input.documentVersionId,
      input.provider,
      input.model,
      input.temperature,
      input.sectionMaxTokens,
    );
    const sourceScopeKey = input.sourceScopeKey?.trim() || "full";
    const coversOpeningChapters =
      input.startChapterIndex == null || input.startChapterIndex < OPENING_CHAPTER_WINDOW_COUNT;

    await input.onProgress?.({
      stage: "loading_cache",
      progress: getLoadingCacheProgress(),
      itemKey: "source-notes-cache",
      itemLabel: formatCacheLookupLabel(),
    });

    const cachedScope = await this.nodeCacheStore.loadScopeCache(cacheIdentity.dbIdentity, sourceScopeKey);
    if (cachedScope) {
      await input.onProgress?.({
        stage: "preparing_notes",
        progress: getCacheHitProgress(),
        itemKey: "source-notes-cache-hit",
        itemLabel: formatCacheHitLabel(cachedScope.segmentCount),
      });
      return {
        notes: cachedScope.notes,
        openingNotes: cachedScope.openingNotes,
        leafNotes: cachedScope.leafNotes,
        rollupDepth: cachedScope.rollupDepth,
        coversOpeningChapters: cachedScope.coversOpeningChapters && coversOpeningChapters,
        segmentCount: cachedScope.segmentCount,
        cacheHit: true,
      };
    }

    const segments = buildBoundedLeafSegments(input.content, {
      provider: input.provider,
      model: cacheIdentity.dbIdentity.model,
      maxInputTokens: input.maxInputTokens,
      startChapterIndex: input.startChapterIndex ?? null,
      endChapterIndex: input.endChapterIndex ?? null,
      promptVersionTag: SOURCE_NOTE_PROMPT_VERSION_TAG,
    });
    if (segments.length === 0) {
      throw new AppError("Knowledge document version content is empty.", 400);
    }

    const usePerNodeCache = segments.length > 1;
    const leafNodeKeys = segments.map((segment) => buildLeafNodeCacheKey(segment.contentHash));
    const cachedLeafMap = usePerNodeCache
      ? await this.nodeCacheStore.loadNodeBatch(cacheIdentity.dbIdentity, leafNodeKeys)
      : new Map<string, SourceNote>();

    const leafEntries = new Array<RollupNodeEntry>(segments.length);
    let completedCount = 0;

    await runWithConcurrency(segments, getBookAnalysisNotesConcurrency(), async (segment, index) => {
      await input.ensureNotCancelled?.();
      const nodeKey = leafNodeKeys[index];
      const cachedLeaf = cachedLeafMap.get(nodeKey);
      if (cachedLeaf) {
        leafEntries[index] = {
          note: cachedLeaf,
          digest: segment.contentHash,
          leafCount: 1,
          isOpeningWindow: segment.isOpeningWindow,
        };
        completedCount += 1;
        await input.onProgress?.({
          stage: "preparing_notes",
          progress: getNotesStageProgress(completedCount, segments.length),
          itemKey: `segment-${index + 1}`,
          itemLabel: formatSegmentProgressLabel(index + 1, segments.length, segment.label),
        });
        return;
      }

      await input.onProgress?.({
        stage: "preparing_notes",
        progress: getNotesStageProgress(completedCount, segments.length),
        itemKey: `segment-${index + 1}`,
        itemLabel: formatSegmentProgressLabel(index + 1, segments.length, segment.label),
      });

      const note = await this.buildSingleSourceNote({
        provider: input.provider,
        model: input.model,
        temperature: cacheIdentity.dbIdentity.temperature,
        maxTokens: cacheIdentity.requestMaxTokens,
        segment,
        budgetGuard: input.budgetGuard,
      });

      if (usePerNodeCache) {
        await this.nodeCacheStore.saveNode(cacheIdentity.dbIdentity, nodeKey, note, 1);
      }

      leafEntries[index] = {
        note,
        digest: segment.contentHash,
        leafCount: 1,
        isOpeningWindow: segment.isOpeningWindow,
      };
      completedCount += 1;
      await input.onProgress?.({
        stage: "preparing_notes",
        progress: getNotesStageProgress(completedCount, segments.length),
        itemKey: `segment-${index + 1}`,
        itemLabel: formatSegmentProgressLabel(index + 1, segments.length, segment.label),
      });
    });

    const rollup = await rollupNotesToBudget({
      leafNodes: leafEntries,
      cacheIdentity: cacheIdentity.dbIdentity,
      nodeCacheStore: this.nodeCacheStore,
      provider: input.provider,
      model: input.model,
      temperature: cacheIdentity.dbIdentity.temperature,
      maxTokens: cacheIdentity.requestMaxTokens,
      maxInputTokens: input.maxInputTokens,
      concurrency: getBookAnalysisNotesConcurrency(),
      budgetGuard: input.budgetGuard,
      ensureNotCancelled: input.ensureNotCancelled,
      onRollupProgress: async (info) => {
        await input.onProgress?.({
          stage: "preparing_notes",
          progress: getCacheHitProgress(),
          itemKey: `rollup-d${info.depth}-${info.completed}`,
          itemLabel: `层级归并 L${info.depth} (${info.completed}/${info.total}) · ${info.label}`,
        });
      },
    });

    const effectiveOpeningNotes = coversOpeningChapters ? rollup.openingNotes : [];
    const preferLegacyArrayFormat = !usePerNodeCache && rollup.rollupDepth === 0;
    await this.nodeCacheStore.saveScopeCache(
      cacheIdentity.dbIdentity,
      sourceScopeKey,
      {
        notes: rollup.topNotes,
        openingNotes: effectiveOpeningNotes,
        leafNotes: rollup.leafNotes,
        rollupDepth: rollup.rollupDepth,
        coversOpeningChapters,
        segmentCount: segments.length,
      },
      { preferLegacyArrayFormat },
    );

    return {
      notes: rollup.topNotes,
      openingNotes: effectiveOpeningNotes,
      leafNotes: rollup.leafNotes,
      rollupDepth: rollup.rollupDepth,
      coversOpeningChapters,
      segmentCount: segments.length,
      cacheHit: false,
    };
  }

  private buildCacheIdentity(
    documentVersionId: string,
    provider: LLMProvider,
    requestedModel: string | undefined,
    temperature: number | undefined,
    sectionMaxTokens: number | undefined,
  ): {
    dbIdentity: BookAnalysisNodeCacheIdentity;
    requestMaxTokens: number | undefined;
  } {
    const normalizedSectionMaxTokens = normalizeMaxTokens(sectionMaxTokens);
    const requestMaxTokens = getNotesMaxTokens(normalizedSectionMaxTokens);
    const resolvedModel = requestedModel?.trim()
      || (isBuiltInProvider(provider) ? PROVIDERS[provider].defaultModel : "");
    if (!resolvedModel) {
      throw new AppError("Custom provider requires an explicit model for book analysis.", 400);
    }
    return {
      dbIdentity: {
        documentVersionId,
        provider,
        model: resolvedModel,
        temperature: normalizeTemperature(temperature),
        notesMaxTokens: getNotesMaxTokensCacheKey(normalizedSectionMaxTokens),
        segmentVersion: getBookAnalysisCacheSegmentVersion(),
      },
      requestMaxTokens,
    };
  }

  private async buildSingleSourceNote(input: {
    provider: LLMProvider;
    model?: string;
    temperature: number;
    maxTokens?: number;
    segment: BoundedLeafSegment;
    budgetGuard?: BookAnalysisBudgetGuard;
  }): Promise<SourceNote> {
    const estimatedTokens = estimateBookAnalysisCallTokens(input.segment.content.length, input.maxTokens);
    let reservedTokens = input.budgetGuard
      ? await input.budgetGuard.reserveBeforeSection(estimatedTokens)
      : 0;

    try {
      const result = await runStructuredPrompt({
        asset: bookAnalysisSourceNotePrompt,
        promptInput: {
          segmentLabel: input.segment.label,
          segmentContent: input.segment.content,
        },
        options: {
          provider: input.provider,
          model: input.model,
          temperature: input.temperature,
          maxTokens: input.maxTokens,
        },
      });
      // Settle usage immediately upon model return BEFORE output validation so
      // invalid/empty responses are still billed against persistent budget.
      const toSettle = reservedTokens;
      reservedTokens = 0;
      await input.budgetGuard?.onSectionFinished(result.meta?.tokenUsage, toSettle, estimatedTokens);

      const record = result.output as unknown as Record<string, unknown>;
      const summary = typeof record?.summary === "string" ? record.summary.trim() : "";
      if (!summary) {
        throw new Error(`Source note extraction returned empty summary for segment "${input.segment.label}".`);
      }

      return {
        sourceLabel: input.segment.label,
        summary,
        plotPoints: toStringList(record.plotPoints),
        timelineEvents: toStringList(record.timelineEvents),
        characters: toStringList(record.characters),
        worldbuilding: toStringList(record.worldbuilding),
        themes: toStringList(record.themes),
        styleTechniques: toStringList(record.styleTechniques),
        marketHighlights: toStringList(record.marketHighlights),
        readerSignals: toStringList(record.readerSignals),
        weaknessSignals: toStringList(record.weaknessSignals),
        evidence: toEvidenceList(record.evidence, input.segment.label),
      };
    } catch (error) {
      if (reservedTokens > 0) {
        await input.budgetGuard?.releaseReservation(reservedTokens);
      }
      throw error;
    }
  }
}
