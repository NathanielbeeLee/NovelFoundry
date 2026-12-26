import type {
  ReferenceBlueprintMetric,
  ReferenceCraftBlueprint,
} from "@novelfoundry/shared/types/creationStudio";
import type {
  OriginalReferenceBrief,
  ReferenceMechanisms,
  ReferenceSourceSnapshot,
} from "./referenceStartContract";

export interface ReferenceSourceCoverage {
  coversOpeningChapters: boolean;
  analyzedChapterRange: string;
  startChapterIndex?: number | null;
  endChapterIndex?: number | null;
}

export interface RawReferenceCraftBlueprintInput {
  opening?: {
    hookPattern?: unknown;
    firstRewardByChapter?: unknown;
  };
  rhythm?: {
    chapter10RewardCount?: unknown;
    chapter30MajorReversalCount?: unknown;
    escalationCadence?: unknown;
    endingHookPattern?: unknown;
  };
}

export interface ReferenceCraftIsolationViolation {
  layer: "proper_noun" | "text_overlap";
  reason: string;
}

const OVERLAP_NGRAM_LENGTH = 16;
const GENERIC_TITLE_STOPWORDS = new Set([
  "小说", "全本", "完结", "精校", "未删减", "参考", "拆书", "分析", "正文", "长篇", "原创",
]);

function normalizeMetricString(value: unknown, maxLen = 120): ReferenceBlueprintMetric<string> {
  if (typeof value !== "string") {
    return "unknown";
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown" || trimmed === "未知" || trimmed === "无") {
    return "unknown";
  }
  return trimmed.slice(0, maxLen);
}

function normalizeMetricPositiveInt(
  value: unknown,
  min: number,
  max: number,
): ReferenceBlueprintMetric<number> {
  if (value === "unknown" || value === null || value === undefined) {
    return "unknown";
  }
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : NaN;
  if (!Number.isFinite(num)) {
    return "unknown";
  }
  const intVal = Math.round(num);
  if (intVal < min || intVal > max) {
    return "unknown";
  }
  return intVal;
}

function sanitizeAnalyzedRangeLabel(coverage?: ReferenceSourceCoverage | null): string {
  const start = coverage?.startChapterIndex ?? null;
  const end = coverage?.endChapterIndex ?? null;
  if (typeof start === "number" && typeof end === "number" && start >= 0 && end >= start) {
    return `第 ${start + 1}-${end + 1} 章`;
  }
  const raw = coverage?.analyzedChapterRange?.trim();
  if (!raw) {
    return "全本";
  }
  // Keep only pure numeric chapter range expressions; never pass raw chapter titles through.
  const numericMatch = raw.match(/第\s*(\d+)\s*[-~至]\s*(\d+)\s*章/);
  if (numericMatch) {
    return `第 ${numericMatch[1]}-${numericMatch[2]} 章`;
  }
  if (raw === "全本") {
    return "全本";
  }
  return "指定章节区间";
}

function resolveOpeningWindowCoverage(coverage?: ReferenceSourceCoverage | null): {
  coversCh1To3: boolean;
  coversCh1To10: boolean;
  coversCh1To30: boolean;
  maxEligibleFirstRewardChapter: number;
} {
  const start = coverage?.startChapterIndex ?? null;
  const end = coverage?.endChapterIndex ?? null;
  if (typeof start === "number" && typeof end === "number") {
    const startsAtBeginning = start === 0;
    return {
      coversCh1To3: startsAtBeginning && end >= 2,
      coversCh1To10: startsAtBeginning && end >= 9,
      coversCh1To30: startsAtBeginning && end >= 29,
      maxEligibleFirstRewardChapter: Math.min(30, end + 1),
    };
  }
  const fullOpening = coverage?.coversOpeningChapters !== false;
  return {
    coversCh1To3: fullOpening,
    coversCh1To10: fullOpening,
    coversCh1To30: fullOpening,
    maxEligibleFirstRewardChapter: 30,
  };
}

/**
 * Normalizes a structured craft blueprint and enforces per-metric absolute
 * chapter coverage honesty:
 * - Opening hook / first reward require absolute Ch. 1-3 (0..2+);
 * - Chapter-10 reward count requires absolute Ch. 1-10 (0..9+);
 * - Chapter-30 major reversal count requires absolute Ch. 1-30 (0..29+);
 * - Ranges like Ch. 20-80 or Ch. 51-80 force all opening fields to "unknown";
 * - Ranges like Ch. 1-3 keep hook/firstReward (<= 3) while forcing Ch. 10 & Ch. 30 to "unknown".
 */
export function normalizeReferenceCraftBlueprint(
  raw: RawReferenceCraftBlueprintInput | ReferenceCraftBlueprint | null | undefined,
  coverage?: ReferenceSourceCoverage | null,
): ReferenceCraftBlueprint {
  const windowCoverage = resolveOpeningWindowCoverage(coverage);
  const effectiveCoverage = {
    coversOpeningChapters: windowCoverage.coversCh1To30,
    analyzedChapterRange: sanitizeAnalyzedRangeLabel(coverage),
  };

  return {
    schemaVersion: 1,
    kind: "reference_craft",
    opening: {
      hookPattern: windowCoverage.coversCh1To3 ? normalizeMetricString(raw?.opening?.hookPattern) : "unknown",
      firstRewardByChapter: windowCoverage.coversCh1To3
        ? normalizeMetricPositiveInt(raw?.opening?.firstRewardByChapter, 1, windowCoverage.maxEligibleFirstRewardChapter)
        : "unknown",
    },
    rhythm: {
      chapter10RewardCount: windowCoverage.coversCh1To10
        ? normalizeMetricPositiveInt(raw?.rhythm?.chapter10RewardCount, 1, 20)
        : "unknown",
      chapter30MajorReversalCount: windowCoverage.coversCh1To30
        ? normalizeMetricPositiveInt(raw?.rhythm?.chapter30MajorReversalCount, 1, 15)
        : "unknown",
      escalationCadence: normalizeMetricString(raw?.rhythm?.escalationCadence),
      endingHookPattern: normalizeMetricString(raw?.rhythm?.endingHookPattern),
    },
    coverage: effectiveCoverage,
  };
}

function normalizeForOverlap(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
}

function extractProtectedProperNouns(source: ReferenceSourceSnapshot): string[] {
  const terms = new Set<string>();
  const addTerm = (raw: string) => {
    const cleaned = raw.replace(/[《》「」【】()（）"'“”‘’]/g, "").trim();
    if (!cleaned || GENERIC_TITLE_STOPWORDS.has(cleaned)) {
      return;
    }
    const isAscii = /^[\x00-\x7F]+$/.test(cleaned);
    if ((isAscii && cleaned.length >= 4) || (!isAscii && cleaned.length >= 2 && cleaned.length <= 16)) {
      terms.add(cleaned);
    }
  };

  const bareTitle = source.title
    .replace(/\s*v\d+.*$/i, "")
    .replace(/[（(][^）)]*[）)]/g, "")
    .trim();
  if (bareTitle.length >= 3) {
    addTerm(bareTitle);
  }

  for (const name of source.knownEntityNames ?? []) {
    if (typeof name === "string") {
      addTerm(name);
    }
  }

  const bracketPattern = /[《「【]([^》」】]{2,14})[》」】]/g;
  for (const section of source.sections) {
    let match: RegExpExecArray | null;
    while ((match = bracketPattern.exec(section.content)) !== null) {
      addTerm(match[1]);
    }
  }

  return Array.from(terms);
}

/**
 * Full-stride (step = 1, uncapped) 16-char normalized substring index over all
 * source sections (source sections are bounded <= 60,000 chars by reader),
 * eliminating any alignment miss regardless of character offset.
 */
function buildFullStrideSourceNgramSet(source: ReferenceSourceSnapshot): Set<string> {
  const ngrams = new Set<string>();
  for (const section of source.sections) {
    const normalized = normalizeForOverlap(section.content);
    if (normalized.length < OVERLAP_NGRAM_LENGTH) {
      continue;
    }
    for (let index = 0; index <= normalized.length - OVERLAP_NGRAM_LENGTH; index += 1) {
      ngrams.add(normalized.slice(index, index + OVERLAP_NGRAM_LENGTH));
    }
  }
  return ngrams;
}

function collectCandidateOutputStrings(
  abstract: ReferenceMechanisms,
  brief?: OriginalReferenceBrief | null,
): string[] {
  const parts: string[] = [
    ...abstract.mechanisms,
    abstract.creativeConstraints,
  ];
  if (abstract.craftBlueprint) {
    const bp = abstract.craftBlueprint;
    if (typeof bp.opening?.hookPattern === "string" && bp.opening.hookPattern !== "unknown") {
      parts.push(bp.opening.hookPattern);
    }
    if (typeof bp.rhythm?.escalationCadence === "string" && bp.rhythm.escalationCadence !== "unknown") {
      parts.push(bp.rhythm.escalationCadence);
    }
    if (typeof bp.rhythm?.endingHookPattern === "string" && bp.rhythm.endingHookPattern !== "unknown") {
      parts.push(bp.rhythm.endingHookPattern);
    }
  }
  if (brief) {
    parts.push(
      brief.originalIdea,
      brief.interpretation.understanding,
      brief.interpretation.recommendationReason,
      brief.interpretation.writingPlatformReason,
    );
    for (const dir of brief.interpretation.directions) {
      parts.push(
        dir.title,
        dir.premise,
        dir.coreExperience,
        dir.protagonist,
        dir.centralConflict,
        dir.endingPromise,
        ...dir.styleKeywords,
      );
      if (dir.referenceDesign) {
        parts.push(
          dir.referenceDesign.worldPremise,
          dir.referenceDesign.openingHook,
          dir.referenceDesign.progressionLoop,
          dir.referenceDesign.firstStagePromise,
        );
      }
    }
  }
  return parts.filter((item) => typeof item === "string" && item.trim().length > 0);
}

/**
 * Layer 2 deterministic anti-plagiarism guard:
 * Checks proper-noun leakage and full-stride 16-char verbatim text overlap
 * both BEFORE original brief generation (on `abstract`) and AFTER generation.
 */
export function validateReferenceCraftIsolation(
  source: ReferenceSourceSnapshot,
  abstract: ReferenceMechanisms,
  brief?: OriginalReferenceBrief | null,
): { passed: boolean; violations: ReferenceCraftIsolationViolation[] } {
  const violations: ReferenceCraftIsolationViolation[] = [];
  const candidateTexts = collectCandidateOutputStrings(abstract, brief);
  const combinedRaw = candidateTexts.join("\n");
  const combinedNormalized = normalizeForOverlap(combinedRaw);

  const properNouns = extractProtectedProperNouns(source);
  for (const noun of properNouns) {
    const normalizedNoun = normalizeForOverlap(noun);
    if (!normalizedNoun) {
      continue;
    }
    if (combinedNormalized.includes(normalizedNoun)) {
      violations.push({
        layer: "proper_noun",
        reason: "Detected reference proper-noun leakage in generated output.",
      });
      break;
    }
  }

  if (violations.length === 0) {
    const sourceNgrams = buildFullStrideSourceNgramSet(source);
    if (sourceNgrams.size > 0) {
      for (const text of candidateTexts) {
        const normalized = normalizeForOverlap(text);
        if (normalized.length < OVERLAP_NGRAM_LENGTH) {
          continue;
        }
        for (let index = 0; index <= normalized.length - OVERLAP_NGRAM_LENGTH; index += 1) {
          if (sourceNgrams.has(normalized.slice(index, index + OVERLAP_NGRAM_LENGTH))) {
            violations.push({
              layer: "text_overlap",
              reason: "Detected verbatim text overlap with reference analysis.",
            });
            break;
          }
        }
        if (violations.length > 0) {
          break;
        }
      }
    }
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}

/**
 * Formats ONLY allowlisted numeric/structural craft metrics for downstream
 * director planning (never emits source title, ID, character, or plot).
 */
export function formatSanitizedCraftBlueprintGuidance(
  blueprint: ReferenceCraftBlueprint | null | undefined,
): {
  openingGuidance: string | null;
  rhythmGuidance: string | null;
} {
  if (!blueprint || blueprint.kind !== "reference_craft") {
    return { openingGuidance: null, rhythmGuidance: null };
  }
  const openingParts: string[] = [];
  if (blueprint.opening.hookPattern !== "unknown") {
    openingParts.push(`开篇钩子模式：${blueprint.opening.hookPattern}`);
  }
  if (blueprint.opening.firstRewardByChapter !== "unknown") {
    openingParts.push(`首次爽点回报不晚于第 ${blueprint.opening.firstRewardByChapter} 章`);
  }
  if (blueprint.rhythm.chapter10RewardCount !== "unknown") {
    openingParts.push(`前 10 章小高潮约 ${blueprint.rhythm.chapter10RewardCount} 次`);
  }
  if (blueprint.rhythm.chapter30MajorReversalCount !== "unknown") {
    openingParts.push(`前 30 章大转折约 ${blueprint.rhythm.chapter30MajorReversalCount} 次`);
  }

  const rhythmParts: string[] = [];
  if (blueprint.rhythm.escalationCadence !== "unknown") {
    rhythmParts.push(`冲突升级节奏：${blueprint.rhythm.escalationCadence}`);
  }
  if (blueprint.rhythm.endingHookPattern !== "unknown") {
    rhythmParts.push(`章尾钩子方式：${blueprint.rhythm.endingHookPattern}`);
  }

  return {
    openingGuidance: openingParts.length > 0 ? openingParts.join("；") : null,
    rhythmGuidance: rhythmParts.length > 0 ? rhythmParts.join("；") : null,
  };
}
