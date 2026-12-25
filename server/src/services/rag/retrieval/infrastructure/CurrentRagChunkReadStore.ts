import type { KnowledgeBindingTargetType } from "@novelfoundry/shared/types/knowledge";
import { prisma } from "../../../../db/prisma";
import { buildContentHash } from "../../../novel/artifacts/persistence";
import {
  getAnalyzedDocumentIdSet,
  isDocumentAllowedForOriginalGeneration,
  isNovelInExplicitContinuationMode,
} from "../../../knowledge/domain/originalGenerationAccessPolicy";
import type { RagOwnerType, RagRetrievalPurpose, RetrievedChunk } from "../../types";
import { buildSummarySourceHash, isVectorChunkReadyForConfig } from "../../indexing/sourceIdentity";

export interface FilterCurrentRagChunksOptions {
  maxChapterOrder?: number;
  purpose?: RagRetrievalPurpose;
  strictKnowledgeBindings?: boolean;
  originalGenerationOnly?: boolean;
  bindingTarget?: {
    targetType: KnowledgeBindingTargetType;
    targetId: string;
  };
  vectorConfigFingerprint?: string;
  vectorConfig?: {
    provider: string;
    model: string;
    embedVersion: number;
  };
}

const TEMPORAL_PURPOSES = new Set<RagRetrievalPurpose>([
  "chapter_writing",
  "chapter_planning",
  "chapter_audit",
]);

const CHAPTER_SCOPED_OWNER_TYPES = new Set<RagOwnerType>([
  "chapter",
  "chapter_summary",
  "consistency_fact",
  "character_timeline",
]);

function readMetadata(value: string | null | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

/** Qdrant is an acceleration index; only committed local rows can enter novel context. */
export async function filterCurrentRagChunks(
  chunks: RetrievedChunk[],
  tenantId: string,
  options: FilterCurrentRagChunksOptions = {},
): Promise<RetrievedChunk[]> {
  if (!chunks.length) return [];
  const hasChapterBound = typeof options.maxChapterOrder === "number" && Number.isFinite(options.maxChapterOrder);
  const maxChapterOrder = hasChapterBound ? options.maxChapterOrder! : undefined;
  const isTemporalPurpose = Boolean(options.purpose && TEMPORAL_PURPOSES.has(options.purpose));
  const strictKnowledgeBindings = Boolean(options.strictKnowledgeBindings ?? isTemporalPurpose);
  const originalGenerationOnly = Boolean(options.originalGenerationOnly ?? isTemporalPurpose);
  const allowContinuation = originalGenerationOnly && options.bindingTarget?.targetType === "novel"
    ? await isNovelInExplicitContinuationMode(options.bindingTarget.targetId)
    : false;
  const enforceOriginalDocumentPolicy = originalGenerationOnly && !allowContinuation;
  // In chapter-scoped temporal modes, a missing bound or <= 0 bound means zero historical chapters allowed.
  const blockAllChapterScopedOwners = (isTemporalPurpose && !hasChapterBound)
    || (hasChapterBound && maxChapterOrder! <= 0);
  const enforceChapterOrder = hasChapterBound || isTemporalPurpose;

  const records = await prisma.knowledgeChunk.findMany({
    where: { id: { in: Array.from(new Set(chunks.map((chunk) => chunk.id))) }, tenantId },
  });
  const recordsById = new Map(records.map((record) => [record.id, record]));
  const timelineIds = records.filter((row) => row.ownerType === "character_timeline").map((row) => row.ownerId);
  const factIds = records.filter((row) => row.ownerType === "consistency_fact").map((row) => row.ownerId);
  const knowledgeDocIds = (strictKnowledgeBindings || enforceOriginalDocumentPolicy)
    ? Array.from(new Set(records.filter((row) => row.ownerType === "knowledge_document").map((row) => row.ownerId)))
    : [];

  const [timelines, facts, knowledgeDocs, activeBindings] = await Promise.all([
    timelineIds.length
      ? prisma.characterTimeline.findMany({
          where: { id: { in: timelineIds } },
          select: { id: true, novelId: true, chapterId: true, chapterOrder: true, updatedAt: true },
        })
      : [],
    factIds.length
      ? prisma.consistencyFact.findMany({
          where: { id: { in: factIds } },
          select: { id: true, novelId: true, chapterId: true, updatedAt: true },
        })
      : [],
    knowledgeDocIds.length
      ? prisma.knowledgeDocument.findMany({
          where: { id: { in: knowledgeDocIds } },
          select: {
            id: true,
            kind: true,
            status: true,
            activeVersionId: true,
          },
        })
      : [],
    knowledgeDocIds.length && strictKnowledgeBindings && options.bindingTarget
      ? prisma.knowledgeBinding.findMany({
          where: {
            targetType: options.bindingTarget.targetType,
            targetId: options.bindingTarget.targetId,
            documentId: { in: knowledgeDocIds },
          },
          select: { documentId: true },
        })
      : [],
  ]);

  const timelineById = new Map(timelines.map((row) => [row.id, row]));
  const factById = new Map(facts.map((row) => [row.id, row]));
  const knowledgeDocById = new Map(knowledgeDocs.map((row) => [row.id, row]));
  const activeBoundDocIds = new Set(activeBindings.map((row) => row.documentId));
  const analyzedDocIds = enforceOriginalDocumentPolicy && knowledgeDocIds.length > 0
    ? await getAnalyzedDocumentIdSet(knowledgeDocIds)
    : new Set<string>();

  const chapterIds = Array.from(new Set([
    ...records
      .filter((record) => record.ownerType === "chapter" || record.ownerType === "chapter_summary")
      .map((record) => record.ownerId),
    ...(enforceChapterOrder
      ? [
          ...facts.map((fact) => fact.chapterId).filter((id): id is string => Boolean(id)),
          ...timelines.map((timeline) => timeline.chapterId).filter((id): id is string => Boolean(id)),
        ]
      : []),
  ]));

  const [chapters, summaries] = chapterIds.length
    ? await Promise.all([
        prisma.chapter.findMany({
          where: { id: { in: chapterIds } },
          select: { id: true, novelId: true, order: true, content: true, updatedAt: true },
        }),
        prisma.chapterSummary.findMany({
          where: { chapterId: { in: chapterIds } },
          select: {
            chapterId: true,
            novelId: true,
            sourceContentHash: true,
            summary: true,
            keyEvents: true,
            characterStates: true,
            hook: true,
          },
        }),
      ])
    : [[], []];

  const chapterOrdersById = new Map(chapters.map((chapter) => [chapter.id, {
    novelId: chapter.novelId,
    order: chapter.order,
  }]));
  const chapterSources = new Map(chapters.filter((chapter) => chapter.content?.trim()).map((chapter) => [chapter.id, {
    novelId: chapter.novelId,
    order: chapter.order,
    hash: buildContentHash(chapter.content ?? ""),
    updatedAt: chapter.updatedAt,
  }]));
  const summarySources = new Map(summaries.map((summary) => [summary.chapterId, summary]));

  const isEligibleChapterOrder = (order: number | null | undefined): boolean => (
    typeof order === "number"
    && Number.isFinite(order)
    && order >= 1
    && typeof maxChapterOrder === "number"
    && order <= maxChapterOrder
  );

  return chunks.flatMap((chunk) => {
    const record = recordsById.get(chunk.id);
    if (!record || record.ownerType !== chunk.ownerType || record.ownerId !== chunk.ownerId
      || (record.novelId ?? undefined) !== chunk.novelId || (record.worldId ?? undefined) !== chunk.worldId) {
      return [];
    }
    const requiresVectorReadiness = !chunk.matchedKeyword
      && (chunk.source === "vector" || chunk.retrievalSource === "vector");
    if (
      requiresVectorReadiness
      && !isVectorChunkReadyForConfig(record, options.vectorConfigFingerprint, options.vectorConfig)
    ) {
      return [];
    }
    const metadata = readMetadata(record.metadataJson);

    if (isTemporalPurpose && (record.ownerType === "novel" || record.ownerType === "character")) {
      return [];
    }
    if (blockAllChapterScopedOwners && CHAPTER_SCOPED_OWNER_TYPES.has(record.ownerType as RagOwnerType)) {
      return [];
    }
    if (isTemporalPurpose && record.ownerType === "bible" && metadata.bibleScope !== "static_rules") {
      return [];
    }
    if (record.ownerType === "knowledge_document" && (strictKnowledgeBindings || enforceOriginalDocumentPolicy)) {
      const doc = knowledgeDocById.get(record.ownerId);
      if (!doc || doc.status !== "enabled") {
        return [];
      }
      if (enforceOriginalDocumentPolicy) {
        const rawCount = (doc as unknown as { _count?: { bookAnalyses?: unknown } })._count?.bookAnalyses;
        const inlineCount = typeof rawCount === "number" && Number.isFinite(rawCount) ? rawCount : 0;
        if (!isDocumentAllowedForOriginalGeneration({
          id: doc.id,
          kind: doc.kind ?? "user_upload",
          status: doc.status,
          hasBookAnalyses: inlineCount > 0 || analyzedDocIds.has(doc.id),
        })) {
          return [];
        }
      }
      if (strictKnowledgeBindings) {
        if (options.bindingTarget && !activeBoundDocIds.has(record.ownerId)) {
          return [];
        }
        if (!options.bindingTarget) {
          return [];
        }
      }
      if (typeof metadata.activeVersionId === "string" && doc.activeVersionId && metadata.activeVersionId !== doc.activeVersionId) {
        return [];
      }
    }
    if (record.ownerType === "character_timeline") {
      const row = timelineById.get(record.ownerId);
      if (!row || row.novelId !== record.novelId || metadata.updatedAt !== row.updatedAt.toISOString()) {
        return [];
      }
      if (enforceChapterOrder) {
        // Deleted chapters leave chapterId=null via onDelete: SetNull; never trust orphan chapterOrder.
        const linkedChapter = row.chapterId ? chapterOrdersById.get(row.chapterId) : null;
        if (!linkedChapter || linkedChapter.novelId !== row.novelId || !isEligibleChapterOrder(linkedChapter.order)) {
          return [];
        }
      }
    }
    if (record.ownerType === "consistency_fact") {
      const row = factById.get(record.ownerId);
      if (!row || row.novelId !== record.novelId || metadata.updatedAt !== row.updatedAt.toISOString()) {
        return [];
      }
      if (enforceChapterOrder) {
        const linkedChapter = row.chapterId ? chapterOrdersById.get(row.chapterId) : null;
        if (!linkedChapter || linkedChapter.novelId !== row.novelId || !isEligibleChapterOrder(linkedChapter.order)) {
          return [];
        }
      }
    }
    if (record.ownerType === "chapter" || record.ownerType === "chapter_summary") {
      const source = chapterSources.get(record.ownerId);
      if (!source || source.novelId !== record.novelId || metadata.sourceContentHash !== source.hash) {
        return [];
      }
      if (enforceChapterOrder && !isEligibleChapterOrder(source.order)) {
        return [];
      }
      if (record.ownerType === "chapter" && typeof metadata.updatedAt === "string" && source.updatedAt
        && metadata.updatedAt !== source.updatedAt.toISOString()) {
        return [];
      }
      if (record.ownerType === "chapter_summary") {
        const summary = summarySources.get(record.ownerId);
        if (!summary || summary.novelId !== source.novelId || summary.sourceContentHash !== source.hash
          || metadata.sourceSummaryHash !== buildSummarySourceHash(summary)) {
          return [];
        }
      }
    }
    return [{
      ...chunk,
      ownerType: record.ownerType as RagOwnerType,
      title: record.title ?? undefined,
      chunkText: record.chunkText,
      chunkOrder: record.chunkOrder,
      metadataJson: record.metadataJson ?? undefined,
      contextPrefix: typeof metadata.contextPrefix === "string" ? metadata.contextPrefix : undefined,
    }];
  });
}
