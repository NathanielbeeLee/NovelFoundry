import type { BookAnalysisSectionKey } from "@novelfoundry/shared/types/bookAnalysis";
import { parseCommercialTagsJson } from "@novelfoundry/shared/types/novelFraming";
import { normalizeStoryModeOutput } from "../../storyMode/storyModeProfile";

const CONTINUATION_ANALYSIS_SECTION_KEYS: BookAnalysisSectionKey[] = [
  "overview",
  "plot_structure",
  "timeline",
  "character_system",
  "worldbuilding",
  "themes",
  "style_technique",
  "market_highlights",
];

const CONTINUATION_ANALYSIS_SECTION_KEY_SET = new Set<BookAnalysisSectionKey>(CONTINUATION_ANALYSIS_SECTION_KEYS);

export function normalizeNovelOutput<T extends {
  continuationBookAnalysisSections?: string | null;
  commercialTagsJson?: string | null;
  bookContract?: {
    id: string;
    novelId: string;
    readingPromise: string;
    protagonistFantasy: string;
    coreSellingPoint: string;
    chapter3Payoff: string;
    chapter10Payoff: string;
    chapter30Payoff: string;
    escalationLadder: string;
    relationshipMainline: string;
    absoluteRedLinesJson: string;
    createdAt: Date | string;
    updatedAt: Date | string;
  } | null;
  primaryStoryMode?: {
    id: string;
    name: string;
    description?: string | null;
    template?: string | null;
    parentId?: string | null;
    profileJson?: string | null;
    createdAt: Date | string;
    updatedAt: Date | string;
  } | null;
  secondaryStoryMode?: {
    id: string;
    name: string;
    description?: string | null;
    template?: string | null;
    parentId?: string | null;
    profileJson?: string | null;
    createdAt: Date | string;
    updatedAt: Date | string;
  } | null;
}>(
  novel: T,
): Omit<T, "continuationBookAnalysisSections" | "commercialTagsJson"> & {
  continuationBookAnalysisSections: BookAnalysisSectionKey[] | null;
  commercialTags: string[];
} {
  const {
    continuationBookAnalysisSections,
    commercialTagsJson,
    ...rest
  } = novel;
  return {
    ...rest,
    continuationBookAnalysisSections: parseContinuationBookAnalysisSections(continuationBookAnalysisSections),
    commercialTags: parseCommercialTagsJson(commercialTagsJson),
    ...(rest.bookContract !== undefined
      ? {
        bookContract: rest.bookContract
          ? (() => {
            const {
              absoluteRedLinesJson,
              createdAt,
              updatedAt,
              ...bookContractRest
            } = rest.bookContract;
            return {
              ...bookContractRest,
              absoluteRedLines: (() => {
                try {
                  const parsed = JSON.parse(absoluteRedLinesJson) as unknown;
                  return Array.isArray(parsed)
                    ? parsed.filter((item): item is string => typeof item === "string")
                    : [];
                } catch {
                  return [];
                }
              })(),
              createdAt: new Date(createdAt).toISOString(),
              updatedAt: new Date(updatedAt).toISOString(),
            };
          })()
          : null,
      }
      : {}),
    ...(rest.primaryStoryMode !== undefined
      ? {
        primaryStoryMode: rest.primaryStoryMode ? normalizeStoryModeOutput(rest.primaryStoryMode) : null,
      }
      : {}),
    ...(rest.secondaryStoryMode !== undefined
      ? {
        secondaryStoryMode: rest.secondaryStoryMode ? normalizeStoryModeOutput(rest.secondaryStoryMode) : null,
      }
      : {}),
  };
}

export function parseContinuationBookAnalysisSections(raw: string | null | undefined): BookAnalysisSectionKey[] | null {
  if (!raw?.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return null;
    }
    const keys = parsed
      .map((item) => (typeof item === "string" ? item : ""))
      .filter((item): item is BookAnalysisSectionKey => CONTINUATION_ANALYSIS_SECTION_KEY_SET.has(item as BookAnalysisSectionKey));
    if (keys.length === 0) {
      return null;
    }
    return Array.from(new Set(keys));
  } catch {
    return null;
  }
}

export function serializeContinuationBookAnalysisSections(
  value: BookAnalysisSectionKey[] | null | undefined,
): string | null {
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  const normalized = value.filter((item) => CONTINUATION_ANALYSIS_SECTION_KEY_SET.has(item));
  if (normalized.length === 0) {
    return null;
  }
  return JSON.stringify(Array.from(new Set(normalized)));
}

export function normalizeOptionalTextForCreate(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  return normalized || null;
}

export function normalizeOptionalTextForUpdate(value: string | null | undefined): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  const normalized = value.trim();
  return normalized || null;
}
