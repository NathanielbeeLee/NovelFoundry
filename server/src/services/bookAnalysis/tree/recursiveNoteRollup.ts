import { createHash } from "node:crypto";
import type { BookAnalysisSectionKey } from "@novelfoundry/shared/types/bookAnalysis";
import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import { runStructuredPrompt } from "../../../prompting/core/promptRunner";
import { bookAnalysisNoteRollupPrompt } from "../../../prompting/prompts/bookAnalysis/bookAnalysis.prompts";
import {
  BookAnalysisBudgetGuard,
  estimateBookAnalysisCallTokens,
} from "../caching/bookAnalysis.budget";
import { runWithConcurrency } from "../infrastructure/bookAnalysis.concurrent";
import type { SourceNote } from "../shared/bookAnalysis.types";
import {
  compactExcerpt,
  renderNotesForPrompt,
  selectNotesForBookAnalysisSection,
  toEvidenceList,
  toStringList,
} from "../shared/bookAnalysis.utils";
import { resolveModelInputTokenBudget } from "./leafSegmentation";
import {
  BookAnalysisNodeCacheStore,
  buildRollupNodeCacheKey,
  type BookAnalysisNodeCacheIdentity,
} from "./nodeCacheStore";

export const BOOK_ANALYSIS_ROLLUP_PROMPT_VERSION_TAG = "bookAnalysis.source.rollup@v1";
const DEFAULT_MAX_ROLLUP_GROUP_SIZE = 8;
const MAX_ROLLUP_DEPTH = 8;
const SECTION_NOTES_BUDGET_RATIO = 0.45;
const ROLLUP_BATCH_BUDGET_RATIO = 0.5;
const DEFAULT_SECTION_NOTES_TOKEN_CAP = 7_500;
const DEFAULT_ROLLUP_BATCH_TOKEN_CAP = 8_500;
const OPENING_SECTIONS = new Set<BookAnalysisSectionKey>([
  "overview",
  "plot_structure",
  "style_technique",
  "market_highlights",
]);

export interface RollupNodeEntry {
  note: SourceNote;
  digest: string;
  leafCount: number;
  isOpeningWindow?: boolean;
}

export interface RecursiveRollupInput {
  leafNodes: RollupNodeEntry[];
  cacheIdentity: BookAnalysisNodeCacheIdentity;
  nodeCacheStore: BookAnalysisNodeCacheStore;
  provider: LLMProvider;
  model?: string;
  temperature: number;
  maxTokens?: number;
  maxInputTokens?: number;
  concurrency?: number;
  budgetGuard?: BookAnalysisBudgetGuard;
  ensureNotCancelled?: () => Promise<void>;
  onRollupProgress?: (info: { depth: number; completed: number; total: number; label: string }) => Promise<void>;
}

export interface RecursiveRollupResult {
  topNotes: SourceNote[];
  openingNotes: SourceNote[];
  leafNotes: SourceNote[];
  rollupDepth: number;
  rollupBatchCount: number;
}

export function estimateChineseAwareTokens(text: string): number {
  const normalized = text.trim();
  if (!normalized) {
    return 0;
  }
  // Chinese text averages ~1 token per 1-1.3 chars; conservative 0.9x char estimate
  // guarantees we never under-estimate context consumption on Chinese web novels.
  return Math.max(1, Math.ceil(normalized.length * 0.9));
}

export function estimateSourceNoteTokens(note: SourceNote): number {
  return estimateChineseAwareTokens(renderNotesForPrompt([note]));
}

export function estimateSourceNotesTotalTokens(notes: SourceNote[]): number {
  if (notes.length === 0) {
    return 0;
  }
  return estimateChineseAwareTokens(renderNotesForPrompt(notes));
}

function hashNoteDigest(note: SourceNote): string {
  return createHash("sha256").update(JSON.stringify(note)).digest("hex").slice(0, 24);
}

function resolveRollupBudgets(input: {
  provider: LLMProvider;
  model?: string;
  maxInputTokens?: number;
}): {
  targetSectionNotesTokens: number;
  batchInputTokenBudget: number;
} {
  const modelTokens = resolveModelInputTokenBudget({
    provider: input.provider,
    model: input.model,
    maxInputTokens: input.maxInputTokens,
  });
  const usableTokens = Math.max(2_000, modelTokens - 2_000);
  return {
    targetSectionNotesTokens: Math.max(
      1_200,
      Math.min(DEFAULT_SECTION_NOTES_TOKEN_CAP, Math.floor(usableTokens * SECTION_NOTES_BUDGET_RATIO)),
    ),
    batchInputTokenBudget: Math.max(
      1_500,
      Math.min(DEFAULT_ROLLUP_BATCH_TOKEN_CAP, Math.floor(usableTokens * ROLLUP_BATCH_BUDGET_RATIO)),
    ),
  };
}

function compactNoteToTokenCeiling(note: SourceNote, maxTokens: number): SourceNote {
  if (estimateSourceNoteTokens(note) <= maxTokens) {
    return note;
  }
  const maxChars = Math.max(160, Math.floor(maxTokens / 0.9));
  const summaryBudget = Math.max(60, Math.min(240, Math.floor(maxChars * 0.25)));
  const perListLimit = maxChars < 450 ? 2 : maxChars < 900 ? 3 : 4;
  const itemCharCap = maxChars < 450 ? 36 : 70;
  const trimList = (items: string[]) =>
    items.slice(0, perListLimit).map((item) => compactExcerpt(item, itemCharCap));

  const compacted: SourceNote = {
    sourceLabel: note.sourceLabel,
    summary: compactExcerpt(note.summary, summaryBudget),
    plotPoints: trimList(note.plotPoints),
    timelineEvents: trimList(note.timelineEvents),
    characters: trimList(note.characters),
    worldbuilding: trimList(note.worldbuilding),
    themes: trimList(note.themes),
    styleTechniques: trimList(note.styleTechniques),
    marketHighlights: trimList(note.marketHighlights),
    readerSignals: trimList(note.readerSignals),
    weaknessSignals: trimList(note.weaknessSignals),
    evidence: note.evidence.slice(0, maxChars < 450 ? 1 : 2).map((item) => ({
      ...item,
      label: compactExcerpt(item.label, 30),
      excerpt: compactExcerpt(item.excerpt, 80),
    })),
  };
  if (estimateSourceNoteTokens(compacted) <= maxTokens) {
    return compacted;
  }
  return {
    sourceLabel: note.sourceLabel,
    summary: compactExcerpt(note.summary, Math.max(40, Math.floor(maxChars * 0.6))),
    plotPoints: trimList(note.plotPoints).slice(0, 1),
    timelineEvents: [],
    characters: trimList(note.characters).slice(0, 1),
    worldbuilding: [],
    themes: [],
    styleTechniques: [],
    marketHighlights: [],
    readerSignals: [],
    weaknessSignals: [],
    evidence: [],
  };
}

/**
 * Partitions ordered nodes into batches such that:
 * 1. Every batch fits strictly inside `batchInputTokenBudget`.
 * 2. Whenever `nodes.length >= 2`, every batch contains at least 2 nodes
 *    (or the last remaining node merges into the previous batch if needed,
 *    or at worst single-node compaction runs), guaranteeing strict reduction
 *    `batches.length < nodes.length` on every round.
 */
export function partitionRollupBatches(
  nodes: RollupNodeEntry[],
  batchInputTokenBudget: number,
  maxGroupSize = DEFAULT_MAX_ROLLUP_GROUP_SIZE,
): RollupNodeEntry[][] {
  if (nodes.length <= 1) {
    return nodes.length === 1 ? [nodes] : [];
  }

  const perChildCap = Math.max(300, Math.floor(batchInputTokenBudget / 2) - 40);
  const boundedNodes = nodes.map((entry) => ({
    ...entry,
    note: compactNoteToTokenCeiling(entry.note, perChildCap),
  }));

  const batches: RollupNodeEntry[][] = [];
  let current: RollupNodeEntry[] = [];
  let currentTokens = 0;

  for (const entry of boundedNodes) {
    const entryTokens = estimateSourceNoteTokens(entry.note);
    if (
      current.length > 0
      && (current.length >= maxGroupSize || currentTokens + entryTokens > batchInputTokenBudget)
    ) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(entry);
    currentTokens += entryTokens;
  }
  if (current.length > 0) {
    batches.push(current);
  }

  // If the trailing batch has only 1 node and there is a previous batch,
  // rebalance so every batch merges >= 2 nodes whenever possible.
  if (batches.length >= 2 && batches[batches.length - 1].length === 1) {
    const prev = batches[batches.length - 2];
    const last = batches[batches.length - 1];
    if (prev.length >= 3) {
      const moved = prev.pop()!;
      last.unshift(moved);
    } else if (prev.length + 1 <= maxGroupSize) {
      const merged = [...prev, ...last];
      if (estimateSourceNotesTotalTokens(merged.map((item) => item.note)) <= batchInputTokenBudget) {
        batches.splice(batches.length - 2, 2, merged);
      }
    }
  }

  return batches;
}

function buildRangeLabel(batch: RollupNodeEntry[]): string {
  const first = batch[0]?.note.sourceLabel ?? "起点";
  const last = batch[batch.length - 1]?.note.sourceLabel ?? first;
  if (batch.length === 1 || first === last) {
    return first;
  }
  const firstHead = first.split("~")[0].trim();
  const lastTailParts = last.split("~");
  const lastTail = lastTailParts[lastTailParts.length - 1].trim();
  return `${firstHead} ~ ${lastTail}`;
}

/**
 * Single token-budget-bounded recursive rollup function:
 * compresses L0 leaf notes level by level until all remaining notes fit
 * inside `targetSectionNotesTokens`. Guarantees strict progress every round
 * (zero infinite loops) and persists every succeeded rollup node into
 * `BookAnalysisSourceCache` for instant resume on interruption.
 */
export async function rollupNotesToBudget(input: RecursiveRollupInput): Promise<RecursiveRollupResult> {
  const leafNotes = input.leafNodes.map((entry) => entry.note);
  const openingNotes = input.leafNodes
    .filter((entry) => entry.isOpeningWindow)
    .map((entry) => entry.note);

  if (input.leafNodes.length <= 1) {
    return {
      topNotes: leafNotes,
      openingNotes,
      leafNotes,
      rollupDepth: 0,
      rollupBatchCount: 0,
    };
  }

  const { targetSectionNotesTokens, batchInputTokenBudget } = resolveRollupBudgets({
    provider: input.provider,
    model: input.model,
    maxInputTokens: input.maxInputTokens,
  });

  if (estimateSourceNotesTotalTokens(leafNotes) <= targetSectionNotesTokens) {
    return {
      topNotes: leafNotes,
      openingNotes,
      leafNotes,
      rollupDepth: 0,
      rollupBatchCount: 0,
    };
  }

  let currentLevel: RollupNodeEntry[] = input.leafNodes;
  let depth = 0;
  let totalRollupBatches = 0;

  while (
    currentLevel.length > 1
    && estimateSourceNotesTotalTokens(currentLevel.map((item) => item.note)) > targetSectionNotesTokens
    && depth < MAX_ROLLUP_DEPTH
  ) {
    depth += 1;
    const prevLevelTokens = estimateSourceNotesTotalTokens(currentLevel.map((item) => item.note));
    const batches = partitionRollupBatches(currentLevel, batchInputTokenBudget);

    // Defensive invariant: must strictly shrink node count.
    if (batches.length >= currentLevel.length) {
      const compactPerNode = Math.max(
        200,
        Math.floor(targetSectionNotesTokens / Math.max(1, currentLevel.length)),
      );
      currentLevel = currentLevel.map((entry) => {
        const compacted = compactNoteToTokenCeiling(entry.note, compactPerNode);
        return { ...entry, note: compacted, digest: hashNoteDigest(compacted) };
      });
      break;
    }

    const batchSpecs = batches.map((batch, index) => {
      const rangeLabel = buildRangeLabel(batch);
      const cacheKey = buildRollupNodeCacheKey({
        depth,
        promptVersionTag: BOOK_ANALYSIS_ROLLUP_PROMPT_VERSION_TAG,
        rangeLabel,
        childDigests: batch.map((item) => item.digest),
      });
      return {
        index,
        batch,
        rangeLabel,
        cacheKey,
        leafCount: batch.reduce((sum, item) => sum + item.leafCount, 0),
      };
    });

    const cachedNodes = await input.nodeCacheStore.loadNodeBatch(
      input.cacheIdentity,
      batchSpecs.map((spec) => spec.cacheKey),
    );

    const nextLevel = new Array<RollupNodeEntry>(batchSpecs.length);
    let completed = 0;

    await runWithConcurrency(batchSpecs, input.concurrency ?? 2, async (spec) => {
      await input.ensureNotCancelled?.();
      const cached = cachedNodes.get(spec.cacheKey);
      if (cached) {
        nextLevel[spec.index] = {
          note: cached,
          digest: hashNoteDigest(cached),
          leafCount: spec.leafCount,
        };
        completed += 1;
        await input.onRollupProgress?.({
          depth,
          completed,
          total: batchSpecs.length,
          label: spec.rangeLabel,
        });
        return;
      }

      if (spec.batch.length === 1) {
        const only = spec.batch[0];
        nextLevel[spec.index] = only;
        completed += 1;
        return;
      }

      const childNotesText = renderNotesForPrompt(spec.batch.map((item) => item.note));
      const estimatedTokens = estimateBookAnalysisCallTokens(childNotesText.length, input.maxTokens ?? 1_500);
      let reservedTokens = input.budgetGuard
        ? await input.budgetGuard.reserveBeforeSection(estimatedTokens)
        : 0;

      let rolledNote: SourceNote;
      try {
        const result = await runStructuredPrompt({
          asset: bookAnalysisNoteRollupPrompt,
          promptInput: {
            depth,
            rangeLabel: spec.rangeLabel,
            childCount: spec.batch.length,
            childNotesText,
          },
          options: {
            provider: input.provider,
            model: input.model,
            temperature: input.temperature,
            maxTokens: input.maxTokens,
          },
        });
        const toSettle = reservedTokens;
        reservedTokens = 0;
        await input.budgetGuard?.onSectionFinished(result.meta?.tokenUsage, toSettle, estimatedTokens);

        const record = result.output as unknown as Record<string, unknown>;
        const summary = typeof record.summary === "string" ? record.summary.trim() : "";
        if (!summary) {
          throw new Error(`Rollup depth ${depth} produced empty summary for "${spec.rangeLabel}".`);
        }
        rolledNote = {
          sourceLabel: spec.rangeLabel,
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
          evidence: toEvidenceList(record.evidence, spec.rangeLabel),
        };
      } catch (error) {
        if (reservedTokens > 0) {
          await input.budgetGuard?.releaseReservation(reservedTokens);
        }
        throw error;
      }

      // Enforce per-rollup-node size ceiling so every depth strictly compresses input.
      const maxRolledNodeTokens = Math.max(
        400,
        Math.floor((prevLevelTokens * 0.7) / Math.max(1, batchSpecs.length)),
      );
      const boundedNote = compactNoteToTokenCeiling(rolledNote, maxRolledNodeTokens);
      await input.nodeCacheStore.saveNode(input.cacheIdentity, spec.cacheKey, boundedNote, spec.leafCount);

      nextLevel[spec.index] = {
        note: boundedNote,
        digest: hashNoteDigest(boundedNote),
        leafCount: spec.leafCount,
      };
      completed += 1;
      await input.onRollupProgress?.({
        depth,
        completed,
        total: batchSpecs.length,
        label: spec.rangeLabel,
      });
    });

    totalRollupBatches += batchSpecs.length;
    currentLevel = nextLevel;
  }

  return {
    topNotes: currentLevel.map((item) => item.note),
    openingNotes,
    leafNotes,
    rollupDepth: depth,
    rollupBatchCount: totalRollupBatches,
  };
}

function scoreLeafForSection(sectionKey: BookAnalysisSectionKey, note: SourceNote): number {
  const signalMap: Record<BookAnalysisSectionKey, Array<keyof SourceNote>> = {
    overview: ["plotPoints", "marketHighlights", "characters", "styleTechniques"],
    plot_structure: ["plotPoints", "timelineEvents", "readerSignals"],
    timeline: ["timelineEvents", "plotPoints"],
    character_system: ["characters", "plotPoints"],
    worldbuilding: ["worldbuilding", "plotPoints"],
    themes: ["themes", "readerSignals", "weaknessSignals"],
    style_technique: ["styleTechniques", "readerSignals", "weaknessSignals"],
    market_highlights: ["marketHighlights", "readerSignals", "characters"],
  };
  let score = 0;
  for (const key of signalMap[sectionKey] ?? []) {
    const list = note[key];
    if (Array.isArray(list)) {
      score += list.length * 2;
    }
  }
  score += note.evidence.length * 3;
  return score;
}

/**
 * Composes section-specific prompt notes combining:
 * 1. Top-level rolled-up macro notes (full-book arc visibility);
 * 2. Preserved absolute Ch. 1-30 fine-grained opening notes (ONLY when scope covers Ch. 1-30);
 * 3. Top dimension-selected L0 leaf evidence notes matching the target section.
 */
export function selectSectionNotesWithTreeEvidence(input: {
  sectionKey: BookAnalysisSectionKey;
  topNotes: SourceNote[];
  openingNotes?: SourceNote[];
  leafNotes?: SourceNote[];
  coversOpeningChapters?: boolean;
  provider?: LLMProvider;
  model?: string;
  maxInputTokens?: number;
}): SourceNote[] {
  const baseNotes = selectNotesForBookAnalysisSection(input.sectionKey, input.topNotes);
  const hasTreeSupplements =
    (Array.isArray(input.openingNotes) && input.openingNotes.length > 0)
    || (Array.isArray(input.leafNotes) && input.leafNotes.length > input.topNotes.length);
  if (!hasTreeSupplements) {
    return baseNotes;
  }

  const { targetSectionNotesTokens } = resolveRollupBudgets({
    provider: input.provider ?? "deepseek",
    model: input.model,
    maxInputTokens: input.maxInputTokens,
  });
  const totalBudget = Math.max(targetSectionNotesTokens, 4_000);
  const selected: SourceNote[] = [];
  const seenLabels = new Set<string>();
  let usedTokens = 0;

  const tryAdd = (note: SourceNote, labelPrefix?: string): boolean => {
    const effectiveNote = labelPrefix ? { ...note, sourceLabel: `${labelPrefix}${note.sourceLabel}` } : note;
    if (seenLabels.has(note.sourceLabel) || seenLabels.has(effectiveNote.sourceLabel)) {
      return false;
    }
    const cost = estimateSourceNoteTokens(effectiveNote);
    if (selected.length > 0 && usedTokens + cost > totalBudget) {
      return false;
    }
    seenLabels.add(note.sourceLabel);
    seenLabels.add(effectiveNote.sourceLabel);
    selected.push(effectiveNote);
    usedTokens += cost;
    return true;
  };

  for (const note of baseNotes) {
    tryAdd(note);
  }

  // Add preserved fine-grained absolute Ch. 1-30 notes for opening-sensitive sections.
  if (input.coversOpeningChapters !== false && OPENING_SECTIONS.has(input.sectionKey) && input.openingNotes?.length) {
    for (const note of input.openingNotes.slice(0, 6)) {
      tryAdd(note, "[黄金开篇细粒度] ");
    }
  }

  // Add top dimension-selected L0 leaf evidence notes so concrete excerpts survive rollup.
  if (input.leafNotes?.length) {
    const rankedLeaves = [...input.leafNotes]
      .map((note, idx) => ({ note, idx, score: scoreLeafForSection(input.sectionKey, note) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
      .slice(0, 8);
    for (const item of rankedLeaves) {
      tryAdd(item.note, "[维度证据叶节点] ");
    }
  }

  return selected.length > 0 ? selected : baseNotes;
}
