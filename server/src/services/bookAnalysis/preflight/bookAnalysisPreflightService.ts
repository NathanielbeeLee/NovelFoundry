import type {
  BookAnalysisPreflightEstimate,
  BookAnalysisPreflightPreset,
  BookAnalysisPreflightRequest,
  BookAnalysisPreflightResult,
  BookAnalysisSectionKey,
} from "@novelfoundry/shared/types/bookAnalysis";
import { BOOK_ANALYSIS_PRESETS } from "@novelfoundry/shared/types/bookAnalysis";
import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import { prisma } from "../../../db/prisma";
import { AppError } from "../../../middleware/errorHandler";
import { estimateBookAnalysisCallTokens } from "../caching/bookAnalysis.budget";
import {
  CHAPTER_HEADING_REGEX,
  MIN_CHAPTER_DETECTION_COUNT,
  MIN_SEGMENT_BODY_LENGTH,
} from "../shared/bookAnalysis.constants";
import { getNotesMaxTokens, normalizeMaxTokens } from "../shared/bookAnalysis.utils";
import {
  buildBoundedLeafSegments,
  OPENING_CHAPTER_WINDOW_COUNT,
  resolveEffectiveLeafCharBudget,
} from "../tree/leafSegmentation";

const QUICK_PRESET_KEYS: BookAnalysisSectionKey[] =
  BOOK_ANALYSIS_PRESETS.find((preset) => preset.key === "quick")?.sectionKeys
  ?? ["overview", "plot_structure", "character_system", "style_technique"];
const STANDARD_PRESET_KEYS: BookAnalysisSectionKey[] =
  BOOK_ANALYSIS_PRESETS.find((preset) => preset.key === "standard")?.sectionKeys
  ?? ["overview", "plot_structure", "character_system", "worldbuilding", "themes", "style_technique", "market_highlights"];
const COMPLETE_PRESET_KEYS: BookAnalysisSectionKey[] =
  BOOK_ANALYSIS_PRESETS.find((preset) => preset.key === "complete")?.sectionKeys
  ?? ["overview", "plot_structure", "timeline", "character_system", "worldbuilding", "themes", "style_technique", "market_highlights"];

const ROLLUP_FAN_IN = 8;
const GOLDEN_OPENING_RECOMMEND_CHAR_THRESHOLD = 120_000;

interface DetectedChapterBoundary {
  chapterIndex: number;
  title: string;
  startOffset: number;
  endOffset: number;
}

/**
 * Pure regex chapter detection for zero-LLM preflight.
 * NEVER triggers DocumentChapterService's LLM splitter or any external call.
 */
export function detectChaptersRuleOnly(rawContent: string): DetectedChapterBoundary[] {
  const normalized = rawContent.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const headings: Array<{ title: string; startOffset: number }> = [];
  let cursor = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && trimmed.length <= 80 && CHAPTER_HEADING_REGEX.test(trimmed)) {
      headings.push({ title: trimmed, startOffset: cursor });
    }
    cursor += line.length + 1;
  }
  if (headings.length < MIN_CHAPTER_DETECTION_COUNT) {
    return [];
  }

  const chapters: DetectedChapterBoundary[] = [];
  for (let index = 0; index < headings.length; index += 1) {
    const startOffset = headings[index].startOffset;
    const endOffset = index + 1 < headings.length ? headings[index + 1].startOffset : normalized.length;
    if (endOffset <= startOffset) {
      continue;
    }
    if (normalized.slice(startOffset, endOffset).trim().length < MIN_SEGMENT_BODY_LENGTH) {
      continue;
    }
    chapters.push({
      chapterIndex: chapters.length,
      title: headings[index].title,
      startOffset,
      endOffset,
    });
  }
  return chapters;
}

function estimateRollupShape(leafCount: number): { depth: number; calls: number } {
  if (leafCount <= 8) {
    return { depth: 0, calls: 0 };
  }
  let current = leafCount;
  let depth = 0;
  let calls = 0;
  while (current > 8 && depth < 8) {
    const batches = Math.ceil(current / ROLLUP_FAN_IN);
    depth += 1;
    calls += batches;
    current = batches;
  }
  return { depth, calls };
}

function roundBudgetRecommendation(tokens: number): number {
  const padded = Math.ceil(tokens * 1.25);
  return Math.min(10_000_000, Math.max(10_000, Math.ceil(padded / 5_000) * 5_000));
}

export function estimateBookAnalysisScopeCost(input: {
  content: string;
  provider?: LLMProvider;
  model?: string;
  maxTokens?: number;
  startChapterIndex?: number | null;
  endChapterIndex?: number | null;
  sectionCount: number;
}): BookAnalysisPreflightEstimate {
  const normalizedMaxTokens = normalizeMaxTokens(input.maxTokens);
  const notesMaxTokens = getNotesMaxTokens(normalizedMaxTokens) ?? 1_500;
  const leafCharCap = resolveEffectiveLeafCharBudget({
    provider: input.provider,
    model: input.model,
  });
  const leaves = buildBoundedLeafSegments(input.content, {
    provider: input.provider,
    model: input.model,
    startChapterIndex: input.startChapterIndex ?? null,
    endChapterIndex: input.endChapterIndex ?? null,
  });
  const leafCount = leaves.length;
  const rollup = estimateRollupShape(leafCount);
  const estimatedLeafTokens = leaves.reduce(
    (sum, leaf) => sum + estimateBookAnalysisCallTokens(leaf.content.length, notesMaxTokens),
    0,
  );
  const estimatedRollupTokens = rollup.calls * estimateBookAnalysisCallTokens(5_000, notesMaxTokens);
  const estimatedSectionCalls = Math.max(1, input.sectionCount);
  const estimatedSectionTokens = estimatedSectionCalls * estimateBookAnalysisCallTokens(4_500, normalizedMaxTokens ?? 3_000);
  const estimatedTotalTokens = estimatedLeafTokens + estimatedRollupTokens + estimatedSectionTokens;

  return {
    scopeChars: input.content.length,
    leafCharCap,
    leafCount,
    estimatedRollupDepth: rollup.depth,
    estimatedRollupCalls: rollup.calls,
    estimatedSectionCalls,
    estimatedTotalCalls: leafCount + rollup.calls + estimatedSectionCalls,
    estimatedTotalTokens,
    recommendedBudgetTokens: roundBudgetRecommendation(estimatedTotalTokens),
    coversOpeningChapters:
      input.startChapterIndex == null
        ? true
        : input.startChapterIndex === 0
          && (input.endChapterIndex == null || input.endChapterIndex >= OPENING_CHAPTER_WINDOW_COUNT - 1),
  };
}

export class BookAnalysisPreflightService {
  /**
   * Zero-LLM preflight inspection: reads existing document version & cached chapters
   * (or pure regex chapter detection), returning exact bounded-leaf cost estimates
   * and executable beginner presets aligned 1:1 with BOOK_ANALYSIS_PRESETS.
   */
  async inspect(input: BookAnalysisPreflightRequest): Promise<BookAnalysisPreflightResult> {
    const document = await prisma.knowledgeDocument.findUnique({
      where: { id: input.documentId },
      include: {
        versions: {
          select: {
            id: true,
            versionNumber: true,
            content: true,
          },
          orderBy: [{ versionNumber: "desc" }],
        },
      },
    });
    if (!document) {
      throw new AppError("Knowledge document not found.", 404);
    }
    const version = input.versionId
      ? document.versions.find((item) => item.id === input.versionId)
      : document.versions.find((item) => item.id === document.activeVersionId) ?? document.versions[0];
    if (!version) {
      throw new AppError("Knowledge document version not found.", 400);
    }

    const cachedRows = await prisma.documentChapter.findMany({
      where: { documentVersionId: version.id },
      orderBy: [{ chapterIndex: "asc" }],
      select: {
        chapterIndex: true,
        title: true,
        startOffset: true,
        endOffset: true,
      },
    });

    const normalizedContent = version.content.replace(/\r\n?/g, "\n");
    let chapters: DetectedChapterBoundary[];
    let chapterDetectionMode: "cached" | "rule" | "none";
    if (cachedRows.length > 0) {
      chapters = cachedRows;
      chapterDetectionMode = "cached";
    } else {
      const ruleChapters = detectChaptersRuleOnly(normalizedContent);
      if (ruleChapters.length > 0) {
        chapters = ruleChapters;
        chapterDetectionMode = "rule";
      } else {
        chapters = [];
        chapterDetectionMode = "none";
      }
    }

    const totalChars = normalizedContent.length;
    const provider: LLMProvider = input.provider ?? "deepseek";
    const hasExecutableChapterRange = chapters.length > 0;
    const openingEndChapterIndex = hasExecutableChapterRange
      ? Math.min(OPENING_CHAPTER_WINDOW_COUNT - 1, chapters.length - 1)
      : null;
    const openingSourceRange = openingEndChapterIndex !== null
      ? { startChapterIndex: 0, endChapterIndex: openingEndChapterIndex }
      : null;

    const shouldRecommendOpening =
      Boolean(openingSourceRange)
      && (totalChars > GOLDEN_OPENING_RECOMMEND_CHAR_THRESHOLD || chapters.length > OPENING_CHAPTER_WINDOW_COUNT);
    const recommendedPresetId: BookAnalysisPreflightPreset["id"] = shouldRecommendOpening
      ? "golden_opening"
      : totalChars > GOLDEN_OPENING_RECOMMEND_CHAR_THRESHOLD
        ? "quick_full"
        : "standard_full";

    const quickEstimate = estimateBookAnalysisScopeCost({
      content: normalizedContent,
      provider,
      model: input.model,
      maxTokens: input.maxTokens,
      startChapterIndex: null,
      endChapterIndex: null,
      sectionCount: QUICK_PRESET_KEYS.length,
    });
    const standardEstimate = estimateBookAnalysisScopeCost({
      content: normalizedContent,
      provider,
      model: input.model,
      maxTokens: input.maxTokens,
      startChapterIndex: null,
      endChapterIndex: null,
      sectionCount: STANDARD_PRESET_KEYS.length,
    });
    const completeEstimate = estimateBookAnalysisScopeCost({
      content: normalizedContent,
      provider,
      model: input.model,
      maxTokens: input.maxTokens,
      startChapterIndex: null,
      endChapterIndex: null,
      sectionCount: COMPLETE_PRESET_KEYS.length,
    });

    const presets: BookAnalysisPreflightPreset[] = [];
    if (openingSourceRange) {
      const openingContent = normalizedContent.slice(
        chapters[0].startOffset,
        chapters[openingSourceRange.endChapterIndex].endOffset,
      );
      const goldenEstimate = estimateBookAnalysisScopeCost({
        content: openingContent,
        provider,
        model: input.model,
        maxTokens: input.maxTokens,
        startChapterIndex: openingSourceRange.startChapterIndex,
        endChapterIndex: openingSourceRange.endChapterIndex,
        sectionCount: STANDARD_PRESET_KEYS.length,
      });
      presets.push({
        id: "golden_opening",
        presetKey: "standard",
        label: `黄金前 ${openingSourceRange.endChapterIndex + 1} 章标准拆书`,
        description: "聚焦开篇留存钩子、前 10 章爽点节奏与前 30 章大转折，成本低、速度快，适合大多数百万字参考书。",
        recommended: recommendedPresetId === "golden_opening",
        sourceRange: openingSourceRange,
        enabledSectionKeys: STANDARD_PRESET_KEYS,
        estimate: goldenEstimate,
      });
    } else {
      presets.push({
        id: "quick_full",
        presetKey: "quick",
        label: "全本快速 4 维拆书",
        description: "未检测到标准章节标题，按有界叶分段覆盖全本，输出总览、剧情结构、人物系统与文风技法 4 项核心结论。",
        recommended: recommendedPresetId === "quick_full",
        sourceRange: null,
        enabledSectionKeys: QUICK_PRESET_KEYS,
        estimate: quickEstimate,
      });
    }

    presets.push(
      {
        id: "standard_full",
        presetKey: "standard",
        label: "全本标准 7 维拆书",
        description: "按安全叶窗口与树状归并覆盖全本，输出除时间线外的全部 7 项核心分析结论。",
        recommended: recommendedPresetId === "standard_full",
        sourceRange: null,
        enabledSectionKeys: STANDARD_PRESET_KEYS,
        estimate: standardEstimate,
      },
      {
        id: "complete_full",
        presetKey: "complete",
        label: "全本完整 8 维拆书",
        description: "覆盖全本全部 8 个维度（含时间线、世界观与主题表达），适合深度研究整书架构。",
        recommended: false,
        sourceRange: null,
        enabledSectionKeys: COMPLETE_PRESET_KEYS,
        estimate: completeEstimate,
      },
    );

    let selectedContent = normalizedContent;
    let selectedStartChapter: number | null = null;
    let selectedEndChapter: number | null = null;
    if (input.sourceRange) {
      const startRow = chapters.find((ch) => ch.chapterIndex === input.sourceRange!.startChapterIndex);
      const endRow = chapters.find((ch) => ch.chapterIndex === input.sourceRange!.endChapterIndex);
      if (!startRow || !endRow || endRow.endOffset <= startRow.startOffset) {
        throw new AppError("Selected chapter range is not available for preflight.", 400);
      }
      selectedContent = normalizedContent.slice(startRow.startOffset, endRow.endOffset);
      selectedStartChapter = startRow.chapterIndex;
      selectedEndChapter = endRow.chapterIndex;
    }

    const selectedSections = input.enabledSectionKeys?.length
      ? Array.from(new Set<BookAnalysisSectionKey>(["overview", ...input.enabledSectionKeys]))
      : STANDARD_PRESET_KEYS;
    const selectedEstimate = input.sourceRange || input.enabledSectionKeys?.length
      ? estimateBookAnalysisScopeCost({
          content: selectedContent,
          provider,
          model: input.model,
          maxTokens: input.maxTokens,
          startChapterIndex: selectedStartChapter,
          endChapterIndex: selectedEndChapter,
          sectionCount: selectedSections.length,
        })
      : (presets.find((preset) => preset.id === recommendedPresetId)?.estimate ?? standardEstimate);

    return {
      documentId: document.id,
      documentVersionId: version.id,
      documentTitle: document.title,
      totalChars,
      detectedChapterCount: chapters.length,
      chapterDetectionMode,
      recommendedPresetId,
      presets,
      selectedEstimate,
    };
  }
}

export const bookAnalysisPreflightService = new BookAnalysisPreflightService();
