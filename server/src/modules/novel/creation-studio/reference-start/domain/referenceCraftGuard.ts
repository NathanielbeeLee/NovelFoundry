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
const MAX_SOURCE_NGRAMS = 8_000;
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

/**
 * Normalizes a structured craft blueprint and enforces coverage honesty:
 * when the analyzed chapter range does NOT cover absolute Ch. 1-30, all
 * opening-window metrics MUST be forced to "unknown" rather than fabricated.
 */
export function normalizeReferenceCraftBlueprint(
  raw: RawReferenceCraftBlueprintInput | ReferenceCraftBlueprint | null | undefined,
  coverage?: ReferenceSourceCoverage | null,
): ReferenceCraftBlueprint {
  const effectiveCoverage: ReferenceSourceCoverage = {
    coversOpeningChapters: coverage?.coversOpeningChapters !== false,
    analyzedChapterRange: coverage?.analyzedChapterRange?.trim() || "全本",
  };
  const coversOpening = effectiveCoverage.coversOpeningChapters;

  return {
    schemaVersion: 1,
    kind: "reference_craft",
    opening: {
      hookPattern: coversOpening ? normalizeMetricString(raw?.opening?.hookPattern) : "unknown",
      firstRewardByChapter: coversOpening
        ? normalizeMetricPositiveInt(raw?.opening?.firstRewardByChapter, 1, 30)
        : "unknown",
    },
    rhythm: {
      chapter10RewardCount: coversOpening
        ? normalizeMetricPositiveInt(raw?.rhythm?.chapter10RewardCount, 1, 20)
        : "unknown",
      chapter30MajorReversalCount: coversOpening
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

  // Strip trailing analysis suffixes like " v1（第 1-30 章）" to recover bare reference title.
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

  // Extract explicit book/place/artifact proper terms enclosed in 《...》 or 「...」 inside source sections.
  const bracketPattern = /[《「【]([^》」】]{2,14})[》」】]/g;
  for (const section of source.sections) {
    let match: RegExpExecArray | null;
    while ((match = bracketPattern.exec(section.content)) !== null) {
      addTerm(match[1]);
    }
  }

  return Array.from(terms);
}

function buildSourceNgramSet(source: ReferenceSourceSnapshot): Set<string> {
  const ngrams = new Set<string>();
  for (const section of source.sections) {
    const normalized = normalizeForOverlap(section.content);
    if (normalized.length < OVERLAP_NGRAM_LENGTH) {
      continue;
    }
    const step = normalized.length > 6_000 ? 4 : 2;
    for (let index = 0; index <= normalized.length - OVERLAP_NGRAM_LENGTH; index += step) {
      ngrams.add(normalized.slice(index, index + OVERLAP_NGRAM_LENGTH));
      if (ngrams.size >= MAX_SOURCE_NGRAMS) {
        return ngrams;
      }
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
 * Rejects any reference proper-noun leakage (source title, known character names,
 * bracketed world/artifact entities) or verbatim 16-char contiguous text overlap
 * from reference analysis sections BEFORE semantic review or user confirmation.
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
    const sourceNgrams = buildSourceNgramSet(source);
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
  if (blueprint.coverage.coversOpeningChapters) {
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
