import type {
  BookAnalysisCharacterDimension,
  BookAnalysisCharacterEvidenceItem,
} from "@novelfoundry/shared/types/bookAnalysisCharacter";
import { BOOK_ANALYSIS_CHARACTER_DIMENSION_LABELS } from "@novelfoundry/shared/types/bookAnalysisCharacter";
import { ragServices } from "../../rag";
import { compactSnippet } from "../../rag/utils";
import type { RetrievedChunk } from "../../rag/types";

export interface CharacterDimensionRetrievalInput {
  documentId: string;
  documentVersionId?: string;
  sourceStartChapterIndex?: number | null;
  sourceEndChapterIndex?: number | null;
  sourceStartOffset?: number | null;
  sourceEndOffset?: number | null;
  characterName: string;
  dimensions: BookAnalysisCharacterDimension[];
  occurringChapters?: string[];
}

export interface CharacterDimensionRetrievalResult {
  promptBlock: string;
  evidence: BookAnalysisCharacterEvidenceItem[];
  chunkIds: string[];
}

function parseChunkMetadata(chunk: RetrievedChunk): Record<string, unknown> | null {
  if (!chunk.metadataJson) {
    return null;
  }
  try {
    const parsed = JSON.parse(chunk.metadataJson) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readChapterIndex(chunk: RetrievedChunk): number | undefined {
  const metadata = parseChunkMetadata(chunk);
  if (!metadata) {
    return undefined;
  }
  if (typeof metadata.chapterIndex === "number" && Number.isInteger(metadata.chapterIndex)) {
    return metadata.chapterIndex;
  }
  if (typeof metadata.chapterOrder === "number" && Number.isInteger(metadata.chapterOrder)) {
    return metadata.chapterOrder - 1;
  }
  return undefined;
}

/**
 * Enforces version and chapter-range isolation for deep/exhaustive character RAG:
 * chunks whose documentVersionId or chapter/offset placement cannot be verified
 * within the analysis's selected scope are strictly excluded.
 */
export function isChunkWithinAnalysisScope(
  chunk: RetrievedChunk,
  input: Pick<
    CharacterDimensionRetrievalInput,
    | "documentVersionId"
    | "sourceStartChapterIndex"
    | "sourceEndChapterIndex"
    | "sourceStartOffset"
    | "sourceEndOffset"
  >,
): boolean {
  const metadata = parseChunkMetadata(chunk);
  if (input.documentVersionId) {
    const chunkVersionId = typeof metadata?.activeVersionId === "string"
      ? metadata.activeVersionId
      : typeof metadata?.documentVersionId === "string"
        ? metadata.documentVersionId
        : typeof metadata?.versionId === "string"
          ? metadata.versionId
          : null;
    if (!chunkVersionId || chunkVersionId !== input.documentVersionId) {
      return false;
    }
  }

  const hasChapterScope = input.sourceStartChapterIndex != null || input.sourceEndChapterIndex != null;
  if (!hasChapterScope) {
    return true;
  }

  const chapterIndex = readChapterIndex(chunk);
  if (typeof chapterIndex === "number") {
    if (input.sourceStartChapterIndex != null && chapterIndex < input.sourceStartChapterIndex) {
      return false;
    }
    if (input.sourceEndChapterIndex != null && chapterIndex > input.sourceEndChapterIndex) {
      return false;
    }
    return true;
  }

  // Fallback to exact verified offsets when chapterIndex is absent from chunk metadata.
  if (
    metadata
    && typeof input.sourceStartOffset === "number"
    && typeof input.sourceEndOffset === "number"
    && typeof metadata.startOffset === "number"
    && typeof metadata.endOffset === "number"
  ) {
    return metadata.startOffset >= input.sourceStartOffset && metadata.endOffset <= input.sourceEndOffset;
  }

  return false;
}

export function buildBookAnalysisCharacterDimensionQuery(
  input: CharacterDimensionRetrievalInput,
  dimension: BookAnalysisCharacterDimension,
): string {
  const label = BOOK_ANALYSIS_CHARACTER_DIMENSION_LABELS[dimension] ?? dimension;
  const chapterHint = input.occurringChapters?.length
    ? ` 出场章节 ${input.occurringChapters.slice(0, 8).join(" ")}`
    : "";
  if (dimension === "appearance") {
    return [
      input.characterName,
      label,
      "外貌 容貌 身形 发色 瞳色 衣着 服装 配饰 伤痕 表情 气质 姿态 本章形象",
      chapterHint,
    ].filter(Boolean).join(" ");
  }
  return `${input.characterName} ${label} 原文 细节 台词 行动 心理${chapterHint}`;
}

export class BookAnalysisCharacterRagAdapter {
  async retrieveDimensionEvidence(input: CharacterDimensionRetrievalInput): Promise<CharacterDimensionRetrievalResult> {
    const dimensions = Array.from(new Set(input.dimensions));
    const chunksById = new Map<string, RetrievedChunk & { dimension: BookAnalysisCharacterDimension }>();

    await Promise.all(dimensions.map(async (dimension) => {
      const rows = await ragServices.hybridRetrievalService.retrieveByFacet({
        query: buildBookAnalysisCharacterDimensionQuery(input, dimension),
        ownerTypes: ["knowledge_document"],
        knowledgeDocumentIds: [input.documentId],
        finalTopK: 5,
        facets: {
          characterRole: [input.characterName],
        },
      });
      for (const row of rows) {
        if (!isChunkWithinAnalysisScope(row, input)) {
          continue;
        }
        if (!chunksById.has(row.id)) {
          chunksById.set(row.id, { ...row, dimension });
        }
      }
    }));

    const chunks = [...chunksById.values()];
    const evidence = chunks.map((chunk, index): BookAnalysisCharacterEvidenceItem => ({
      label: `${BOOK_ANALYSIS_CHARACTER_DIMENSION_LABELS[chunk.dimension] ?? chunk.dimension} 原文 ${index + 1}`,
      excerpt: compactSnippet(chunk.chunkText, 220),
      quote: compactSnippet(chunk.chunkText, 220),
      sourceLabel: chunk.title ?? "原文 chunk",
      sourceType: "chapter_chunk",
      chunkId: chunk.id,
      chapterIndex: readChapterIndex(chunk),
      dimension: chunk.dimension,
    }));
    const promptBlock = chunks
      .map((chunk, index) => [
        `[CHUNK-${index + 1}] dimension=${chunk.dimension} chunkId=${chunk.id}`,
        chunk.title ? `title=${chunk.title}` : "",
        `chapterIndex=${readChapterIndex(chunk) ?? "unknown"}`,
        compactSnippet(chunk.chunkText, 900),
      ].filter(Boolean).join("\n"))
      .join("\n\n");

    return {
      promptBlock,
      evidence,
      chunkIds: chunks.map((chunk) => chunk.id),
    };
  }
}

export const bookAnalysisCharacterRagAdapter = new BookAnalysisCharacterRagAdapter();
