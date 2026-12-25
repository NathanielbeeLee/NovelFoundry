import { createHash } from "node:crypto";
import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import {
  CHAPTER_HEADING_REGEX,
  CHUNK_OVERLAP_CHARS,
  MIN_CHAPTER_DETECTION_COUNT,
  MIN_SEGMENT_BODY_LENGTH,
  TARGET_SEGMENT_CHARS,
} from "../shared/bookAnalysis.constants";

export const BOOK_ANALYSIS_TREE_SEGMENT_VERSION = 3;
export const DEFAULT_MAX_LEAF_CHARS = 14_000;
export const MIN_SAFE_LEAF_CHARS = 2_000;
export const OPENING_CHAPTER_WINDOW_COUNT = 30;
export const ESTIMATED_CHARS_PER_CHAPTER = 3_000;
const LEGACY_SINGLE_CHAPTER_PASSTHROUGH_LIMIT = 12;

export interface KnownDocumentChapterRange {
  chapterIndex: number;
  title: string;
  startOffset: number;
  endOffset: number;
}

export interface BoundedLeafSegment {
  index: number;
  label: string;
  content: string;
  coreContent: string;
  coreStartOffset: number;
  coreEndOffset: number;
  overlapPrefixChars: number;
  chapterStartIndex: number | null;
  chapterEndIndex: number | null;
  isOpeningWindow: boolean;
  contentHash: string;
}

export interface LeafSegmentationOptions {
  provider?: LLMProvider;
  model?: string;
  maxInputTokens?: number;
  maxLeafChars?: number;
  overlapChars?: number;
  startChapterIndex?: number | null;
  endChapterIndex?: number | null;
  knownChapters?: KnownDocumentChapterRange[];
  promptVersionTag?: string;
}

interface RawChapterBlock {
  label: string;
  content: string;
  coreStartOffset: number;
  coreEndOffset: number;
  chapterIndex: number | null;
}

function normalizeLineEndings(source: string): string {
  return source.replace(/\r\n?/g, "\n");
}

function inferModelSafeInputTokens(provider?: LLMProvider, model?: string): number {
  const normalizedModel = (model ?? "").trim().toLowerCase();
  if (normalizedModel.includes("8k")) {
    return 4_800;
  }
  if (normalizedModel.includes("16k")) {
    return 10_000;
  }
  if (normalizedModel.includes("32k")) {
    return 18_000;
  }
  if (
    normalizedModel.includes("128k")
    || normalizedModel.includes("200k")
    || normalizedModel.includes("gemini")
    || normalizedModel.includes("claude")
    || normalizedModel.includes("gpt-5")
    || normalizedModel.includes("gpt-4o")
    || normalizedModel.includes("deepseek")
    || normalizedModel.includes("qwen")
    || normalizedModel.includes("glm")
    || normalizedModel.includes("minimax")
    || normalizedModel.includes("grok")
  ) {
    return 24_000;
  }
  if (provider === "ollama") {
    return 6_000;
  }
  return 16_000;
}

/**
 * Resolves the safe character cap for a single leaf segment as
 * `min(maxLeafChars, model available input token budget)`.
 * Chinese prose averages ~1 token per 1-1.3 chars, so we apply a conservative
 * 0.9 chars/token budget ratio to stay strictly inside model input limits.
 */
export function resolveEffectiveLeafCharBudget(input: {
  provider?: LLMProvider;
  model?: string;
  maxInputTokens?: number;
  maxLeafChars?: number;
} = {}): number {
  const configuredLeafCap = typeof input.maxLeafChars === "number" && Number.isFinite(input.maxLeafChars) && input.maxLeafChars > 0
    ? Math.floor(input.maxLeafChars)
    : DEFAULT_MAX_LEAF_CHARS;
  const safeInputTokens = typeof input.maxInputTokens === "number" && Number.isFinite(input.maxInputTokens) && input.maxInputTokens > 0
    ? Math.floor(input.maxInputTokens)
    : inferModelSafeInputTokens(input.provider, input.model);
  // Reserve headroom for system instructions + structured schema (~1,600 tokens).
  const usableContentTokens = Math.max(800, safeInputTokens - 1_600);
  const tokenBoundedChars = Math.max(MIN_SAFE_LEAF_CHARS, Math.floor(usableContentTokens * 0.9));
  return Math.max(500, Math.min(configuredLeafCap, tokenBoundedChars));
}

export function resolveModelInputTokenBudget(input: {
  provider?: LLMProvider;
  model?: string;
  maxInputTokens?: number;
} = {}): number {
  if (typeof input.maxInputTokens === "number" && Number.isFinite(input.maxInputTokens) && input.maxInputTokens > 0) {
    return Math.floor(input.maxInputTokens);
  }
  return inferModelSafeInputTokens(input.provider, input.model);
}

function hashLeafSegment(input: {
  promptVersionTag: string;
  label: string;
  coreStartOffset: number;
  coreEndOffset: number;
  overlapPrefixChars: number;
  content: string;
}): string {
  return createHash("sha256")
    .update(input.promptVersionTag)
    .update("\0")
    .update(input.label)
    .update("\0")
    .update(`${input.coreStartOffset}:${input.coreEndOffset}:${input.overlapPrefixChars}`)
    .update("\0")
    .update(input.content)
    .digest("hex");
}

function detectRawChapterBlocks(content: string, startChapterIndex: number | null): RawChapterBlock[] {
  const lines = content.split("\n");
  const lineStarts: number[] = [];
  let cursor = 0;
  for (const line of lines) {
    lineStarts.push(cursor);
    cursor += line.length + 1;
  }

  const headings: Array<{ lineIndex: number; heading: string; offset: number }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (!trimmed || trimmed.length > 80) {
      continue;
    }
    if (CHAPTER_HEADING_REGEX.test(trimmed)) {
      headings.push({ lineIndex: index, heading: trimmed, offset: lineStarts[index] });
    }
  }
  if (headings.length < MIN_CHAPTER_DETECTION_COUNT) {
    return [];
  }

  const baseChapterIndex = startChapterIndex ?? 0;
  const rawBlocks: RawChapterBlock[] = [];
  const prologueText = lines.slice(0, headings[0].lineIndex).join("\n").trim();
  if (prologueText) {
    rawBlocks.push({
      label: "开篇序文",
      content: prologueText,
      coreStartOffset: 0,
      coreEndOffset: headings[0].offset,
      chapterIndex: baseChapterIndex,
    });
  }

  let detectedChapterOffset = 0;
  for (let index = 0; index < headings.length; index += 1) {
    const startLine = headings[index].lineIndex;
    const endLine = index + 1 < headings.length ? headings[index + 1].lineIndex : lines.length;
    const startOffset = headings[index].offset;
    const endOffset = index + 1 < headings.length ? headings[index + 1].offset : content.length;
    const body = lines.slice(startLine, endLine).join("\n").trim();
    if (!body) {
      continue;
    }
    rawBlocks.push({
      label: headings[index].heading,
      content: body,
      coreStartOffset: startOffset,
      coreEndOffset: endOffset,
      chapterIndex: baseChapterIndex + detectedChapterOffset,
    });
    detectedChapterOffset += 1;
  }

  // Merge tiny preamble/chapter fragments into adjacent blocks without dropping text.
  const merged: RawChapterBlock[] = [];
  let pendingShort: RawChapterBlock[] = [];
  const mergeGroup = (items: RawChapterBlock[]): RawChapterBlock => {
    if (items.length === 1) {
      return items[0];
    }
    return {
      label: `${items[0].label} ~ ${items[items.length - 1].label}`,
      content: items.map((item) => item.content).join("\n\n"),
      coreStartOffset: items[0].coreStartOffset,
      coreEndOffset: items[items.length - 1].coreEndOffset,
      chapterIndex: items[0].chapterIndex,
    };
  };

  for (const block of rawBlocks) {
    if (block.content.length < MIN_SEGMENT_BODY_LENGTH) {
      if (merged.length > 0) {
        merged[merged.length - 1] = mergeGroup([merged[merged.length - 1], block]);
      } else {
        pendingShort.push(block);
      }
      continue;
    }
    if (pendingShort.length > 0) {
      merged.push(mergeGroup([...pendingShort, block]));
      pendingShort = [];
    } else {
      merged.push(block);
    }
  }
  if (pendingShort.length > 0) {
    merged.push(mergeGroup(pendingShort));
  }
  return merged;
}

function findSafeSplitPoint(text: string, start: number, maxCoreChars: number): number {
  const hardEnd = Math.min(start + maxCoreChars, text.length);
  if (hardEnd >= text.length) {
    return text.length;
  }
  const minPreferred = start + Math.max(1, Math.floor(maxCoreChars * 0.6));

  const paragraphBreak = text.lastIndexOf("\n\n", hardEnd);
  if (paragraphBreak >= minPreferred) {
    return paragraphBreak + 2;
  }
  const lineBreak = text.lastIndexOf("\n", hardEnd);
  if (lineBreak >= minPreferred) {
    return lineBreak + 1;
  }
  for (let cursor = hardEnd; cursor >= minPreferred; cursor -= 1) {
    const ch = text[cursor - 1];
    if (ch === "。" || ch === "！" || ch === "？" || ch === "." || ch === "!" || ch === "?") {
      return cursor;
    }
  }
  return hardEnd;
}

function splitSingleOversizedBlock(input: {
  label: string;
  text: string;
  baseOffset: number;
  chapterIndex: number | null;
  maxLeafChars: number;
  overlapChars: number;
  useIndexedLabel?: boolean;
}): Array<{
  label: string;
  content: string;
  coreContent: string;
  coreStartOffset: number;
  coreEndOffset: number;
  overlapPrefixChars: number;
  chapterStartIndex: number | null;
  chapterEndIndex: number | null;
}> {
  const normalized = input.text.trim();
  if (!normalized) {
    return [];
  }
  if (normalized.length <= input.maxLeafChars && !input.useIndexedLabel) {
    return [{
      label: input.label,
      content: normalized,
      coreContent: normalized,
      coreStartOffset: input.baseOffset,
      coreEndOffset: input.baseOffset + normalized.length,
      overlapPrefixChars: 0,
      chapterStartIndex: input.chapterIndex,
      chapterEndIndex: input.chapterIndex,
    }];
  }

  const targetPartChars = Math.min(TARGET_SEGMENT_CHARS, input.maxLeafChars);
  const safeOverlap = Math.min(
    Math.max(0, Math.floor(input.overlapChars)),
    Math.max(0, Math.floor(targetPartChars * 0.15)),
  );
  const rawParts: Array<{
    coreContent: string;
    coreStart: number;
    coreEnd: number;
    overlapPrefix: string;
  }> = [];

  let cursor = 0;
  while (cursor < normalized.length) {
    const hasPrefixOverlap = rawParts.length > 0 && safeOverlap > 0;
    const overlapPrefix = hasPrefixOverlap
      ? normalized.slice(Math.max(0, cursor - safeOverlap), cursor)
      : "";
    const coreBudget = Math.max(1, targetPartChars - overlapPrefix.length);
    const nextCursor = findSafeSplitPoint(normalized, cursor, coreBudget);
    const coreContent = normalized.slice(cursor, nextCursor);
    if (coreContent.trim()) {
      rawParts.push({
        coreContent,
        coreStart: cursor,
        coreEnd: nextCursor,
        overlapPrefix,
      });
    }
    if (nextCursor <= cursor) {
      cursor += coreBudget;
    } else {
      cursor = nextCursor;
    }
  }

  return rawParts.map((part, partIndex) => {
    const combined = `${part.overlapPrefix}${part.coreContent}`;
    const label = input.useIndexedLabel
      ? `片段 ${partIndex + 1}`
      : rawParts.length === 1
        ? input.label
        : `${input.label}（第 ${partIndex + 1}/${rawParts.length} 段）`;
    return {
      label,
      content: combined.length <= input.maxLeafChars ? combined : combined.slice(0, input.maxLeafChars),
      coreContent: part.coreContent,
      coreStartOffset: input.baseOffset + part.coreStart,
      coreEndOffset: input.baseOffset + part.coreEnd,
      overlapPrefixChars: part.overlapPrefix.length,
      chapterStartIndex: input.chapterIndex,
      chapterEndIndex: input.chapterIndex,
    };
  });
}

function isOpeningChapterIndex(chapterIndex: number | null): boolean {
  return chapterIndex !== null && chapterIndex >= 0 && chapterIndex < OPENING_CHAPTER_WINDOW_COUNT;
}

/**
 * Splits a document scope into strictly bounded leaf segments with NO hard
 * count cap (abolishing MAX_SEGMENT_COUNT = 12). Every leaf is guaranteed to
 * satisfy `content.length <= min(maxLeafChars, modelInputTokenBudget)`.
 */
export function buildBoundedLeafSegments(
  rawContent: string,
  options: LeafSegmentationOptions = {},
): BoundedLeafSegment[] {
  const content = normalizeLineEndings(rawContent).trim();
  if (!content) {
    return [];
  }

  const maxLeafChars = resolveEffectiveLeafCharBudget({
    provider: options.provider,
    model: options.model,
    maxInputTokens: options.maxInputTokens,
    maxLeafChars: options.maxLeafChars,
  });
  const overlapChars = options.overlapChars ?? CHUNK_OVERLAP_CHARS;
  const promptVersionTag = options.promptVersionTag ?? "bookAnalysis.source.note@v1";
  const startChapterIndex = options.startChapterIndex ?? null;
  const scopeCoversOpening = startChapterIndex === null || startChapterIndex < OPENING_CHAPTER_WINDOW_COUNT;

  const chapterBlocks = detectRawChapterBlocks(content, startChapterIndex);
  const rawLeaves: Array<{
    label: string;
    content: string;
    coreContent: string;
    coreStartOffset: number;
    coreEndOffset: number;
    overlapPrefixChars: number;
    chapterStartIndex: number | null;
    chapterEndIndex: number | null;
    isOpeningWindow: boolean;
  }> = [];

  if (chapterBlocks.length >= MIN_CHAPTER_DETECTION_COUNT) {
    const shouldPackConsecutive = chapterBlocks.length > LEGACY_SINGLE_CHAPTER_PASSTHROUGH_LIMIT;
    let packBuffer: RawChapterBlock[] = [];
    let packCharLength = 0;

    const flushPack = () => {
      if (packBuffer.length === 0) {
        return;
      }
      const first = packBuffer[0];
      const last = packBuffer[packBuffer.length - 1];
      const combinedContent = packBuffer.map((item) => item.content).join("\n\n");
      const label = packBuffer.length === 1 ? first.label : `${first.label} ~ ${last.label}`;
      const opening = scopeCoversOpening && isOpeningChapterIndex(first.chapterIndex);
      rawLeaves.push({
        label,
        content: combinedContent,
        coreContent: combinedContent,
        coreStartOffset: first.coreStartOffset,
        coreEndOffset: last.coreEndOffset,
        overlapPrefixChars: 0,
        chapterStartIndex: first.chapterIndex,
        chapterEndIndex: last.chapterIndex,
        isOpeningWindow: opening,
      });
      packBuffer = [];
      packCharLength = 0;
    };

    for (const block of chapterBlocks) {
      if (block.content.length > maxLeafChars) {
        flushPack();
        const splitParts = splitSingleOversizedBlock({
          label: block.label,
          text: block.content,
          baseOffset: block.coreStartOffset,
          chapterIndex: block.chapterIndex,
          maxLeafChars,
          overlapChars,
        });
        for (const part of splitParts) {
          rawLeaves.push({
            ...part,
            isOpeningWindow: scopeCoversOpening && isOpeningChapterIndex(part.chapterStartIndex),
          });
        }
        continue;
      }

      if (!shouldPackConsecutive) {
        rawLeaves.push({
          label: block.label,
          content: block.content,
          coreContent: block.content,
          coreStartOffset: block.coreStartOffset,
          coreEndOffset: block.coreEndOffset,
          overlapPrefixChars: 0,
          chapterStartIndex: block.chapterIndex,
          chapterEndIndex: block.chapterIndex,
          isOpeningWindow: scopeCoversOpening && isOpeningChapterIndex(block.chapterIndex),
        });
        continue;
      }

      const separatorLen = packBuffer.length > 0 ? 2 : 0;
      const prevOpening = packBuffer.length > 0 ? isOpeningChapterIndex(packBuffer[0].chapterIndex) : null;
      const curOpening = isOpeningChapterIndex(block.chapterIndex);
      const crossesOpeningBoundary = prevOpening !== null && prevOpening !== curOpening;

      if (crossesOpeningBoundary || packCharLength + separatorLen + block.content.length > maxLeafChars) {
        flushPack();
      }
      packBuffer.push(block);
      packCharLength += (packBuffer.length > 1 ? 2 : 0) + block.content.length;
    }
    flushPack();
  } else {
    const parts = splitSingleOversizedBlock({
      label: "片段",
      text: content,
      baseOffset: 0,
      chapterIndex: startChapterIndex,
      maxLeafChars,
      overlapChars,
      useIndexedLabel: true,
    });
    const openingCharHorizon = OPENING_CHAPTER_WINDOW_COUNT * ESTIMATED_CHARS_PER_CHAPTER;
    for (const part of parts) {
      const estimatedOpening = scopeCoversOpening
        && (startChapterIndex === null || startChapterIndex === 0)
        && part.coreStartOffset < openingCharHorizon;
      rawLeaves.push({
        ...part,
        isOpeningWindow: estimatedOpening,
      });
    }
  }

  return rawLeaves.map((leaf, index) => ({
    ...leaf,
    index,
    contentHash: hashLeafSegment({
      promptVersionTag,
      label: leaf.label,
      coreStartOffset: leaf.coreStartOffset,
      coreEndOffset: leaf.coreEndOffset,
      overlapPrefixChars: leaf.overlapPrefixChars,
      content: leaf.content,
    }),
  }));
}
