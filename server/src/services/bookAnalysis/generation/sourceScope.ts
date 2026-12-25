import { AppError } from "../../../middleware/errorHandler";
import { OPENING_CHAPTER_WINDOW_COUNT } from "../tree/leafSegmentation";

export interface BookAnalysisSourceScope {
  content: string;
  sourceScopeKey: string;
  label: string | null;
  startOffset: number;
  endOffset: number;
  startChapterIndex: number | null;
  endChapterIndex: number | null;
  coversOpeningChapters: boolean;
}

export function buildBookAnalysisSourceScope(analysis: {
  documentVersion: { content: string };
  sourceStartChapterIndex?: number | null;
  sourceEndChapterIndex?: number | null;
  sourceStartOffset?: number | null;
  sourceEndOffset?: number | null;
  sourceScopeLabel?: string | null;
}): BookAnalysisSourceScope {
  const fullContent = analysis.documentVersion.content.replace(/\r\n?/g, "\n");
  const startChapterIndex = analysis.sourceStartChapterIndex ?? null;
  const endChapterIndex = analysis.sourceEndChapterIndex ?? null;
  const startOffset = analysis.sourceStartOffset ?? null;
  const endOffset = analysis.sourceEndOffset ?? null;
  const label = analysis.sourceScopeLabel ?? null;

  const hasChapterRange = startChapterIndex !== null || endChapterIndex !== null;
  const hasExplicitOffsets = startOffset !== null || endOffset !== null;
  if (!hasChapterRange && !hasExplicitOffsets) {
    return {
      content: fullContent,
      sourceScopeKey: "full",
      label: null,
      startOffset: 0,
      endOffset: fullContent.length,
      startChapterIndex: null,
      endChapterIndex: null,
      coversOpeningChapters: true,
    };
  }

  const validChapterIndices =
    startChapterIndex !== null
    && endChapterIndex !== null
    && Number.isInteger(startChapterIndex)
    && Number.isInteger(endChapterIndex)
    && startChapterIndex >= 0
    && endChapterIndex >= startChapterIndex;

  const validOffsets =
    startOffset !== null
    && endOffset !== null
    && Number.isInteger(startOffset)
    && Number.isInteger(endOffset)
    && startOffset >= 0
    && endOffset > startOffset
    && endOffset <= fullContent.length;

  if (!validChapterIndices || !validOffsets) {
    throw new AppError(
      `Invalid book analysis source scope range (chapters=${startChapterIndex}-${endChapterIndex}, offsets=${startOffset}-${endOffset}, contentLen=${fullContent.length}).`,
      400,
    );
  }

  return {
    content: fullContent.slice(startOffset, endOffset),
    sourceScopeKey: `chapters:${startChapterIndex}-${endChapterIndex}:${startOffset}-${endOffset}`,
    label,
    startOffset,
    endOffset,
    startChapterIndex,
    endChapterIndex,
    coversOpeningChapters: startChapterIndex < OPENING_CHAPTER_WINDOW_COUNT,
  };
}
