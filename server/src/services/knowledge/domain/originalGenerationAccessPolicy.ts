import { prisma as defaultPrisma } from "../../../db/prisma";

export interface KnowledgeDocumentAccessRecord {
  id: string;
  kind?: string | null;
  status?: string | null;
  bookAnalysisCount?: number | null;
  hasBookAnalyses?: boolean | null;
}

export interface OriginalGenerationAccessOptions {
  novelId?: string | null;
  allowContinuationMode?: boolean;
  allowDisabled?: boolean;
  db?: typeof defaultPrisma;
}

/**
 * Pure domain predicate: original generation (outlines, worlds, characters,
 * chapters, RAG recall, research anchors) may ONLY consume ordinary user
 * uploads that have never been associated with any BookAnalysis (active or
 * archived) and are not reference novels or published analysis reports.
 */
export function isDocumentAllowedForOriginalGeneration(
  doc: KnowledgeDocumentAccessRecord | null | undefined,
  options?: { allowDisabled?: boolean },
): boolean {
  if (!doc) {
    return false;
  }
  const allowedStatus = options?.allowDisabled
    ? doc.status !== "archived"
    : doc.status === "enabled";
  if (!allowedStatus) {
    return false;
  }
  if (doc.kind !== "user_upload") {
    return false;
  }
  if (doc.hasBookAnalyses === true) {
    return false;
  }
  if (typeof doc.bookAnalysisCount === "number" && doc.bookAnalysisCount > 0) {
    return false;
  }
  return true;
}

export function isReferenceNovelDocumentKind(kind: string | null | undefined): boolean {
  return kind === "reference_novel";
}

export function isReferenceOrAnalysisDocument(
  doc: KnowledgeDocumentAccessRecord | null | undefined,
): boolean {
  if (!doc) {
    return false;
  }
  if (doc.kind === "reference_novel" || doc.kind === "analysis_published") {
    return true;
  }
  if (doc.hasBookAnalyses === true) {
    return true;
  }
  return typeof doc.bookAnalysisCount === "number" && doc.bookAnalysisCount > 0;
}

export async function isNovelInExplicitContinuationMode(
  novelId: string | null | undefined,
  db: typeof defaultPrisma = defaultPrisma,
): Promise<boolean> {
  const normalizedNovelId = novelId?.trim();
  if (!normalizedNovelId || typeof db.novel?.findUnique !== "function") {
    return false;
  }
  const novel = await db.novel.findUnique({
    where: { id: normalizedNovelId },
    select: { writingMode: true },
  });
  return novel?.writingMode === "continuation";
}

function readInlineBookAnalysisCount(value: unknown): number {
  const count = (value as { _count?: { bookAnalyses?: unknown } } | null | undefined)?._count?.bookAnalyses;
  return typeof count === "number" && Number.isFinite(count) ? count : 0;
}

export async function getAnalyzedDocumentIdSet(
  documentIds: string[],
  db: typeof defaultPrisma = defaultPrisma,
): Promise<Set<string>> {
  const unique = Array.from(new Set(documentIds.map((id) => id.trim()).filter(Boolean)));
  if (unique.length === 0 || typeof db.bookAnalysis?.findMany !== "function") {
    return new Set();
  }
  try {
    const rows = await db.bookAnalysis.findMany({
      where: { documentId: { in: unique } },
      select: { documentId: true },
    });
    return new Set(rows.map((row) => row.documentId).filter(Boolean));
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    // Minimal isolated test fixtures may not create the BookAnalysis table.
    if (code === "P2021" || /no such table:\s*.*BookAnalysis/i.test(message)) {
      return new Set();
    }
    throw error;
  }
}

export async function filterDocumentIdsForOriginalGeneration(
  documentIds: string[],
  options: OriginalGenerationAccessOptions = {},
): Promise<string[]> {
  const unique = Array.from(new Set(documentIds.map((id) => id.trim()).filter(Boolean)));
  if (unique.length === 0) {
    return [];
  }
  const db = options.db ?? defaultPrisma;
  if (options.allowContinuationMode && await isNovelInExplicitContinuationMode(options.novelId, db)) {
    return unique;
  }
  if (typeof db.knowledgeDocument?.findMany !== "function") {
    return unique;
  }
  const rows = await db.knowledgeDocument.findMany({
    where: { id: { in: unique } },
    select: {
      id: true,
      kind: true,
      status: true,
    },
  });
  const candidateUploadIds = rows
    .filter((row) => (row.kind ?? "user_upload") === "user_upload")
    .map((row) => row.id);
  const analyzedIds = await getAnalyzedDocumentIdSet(candidateUploadIds, db);
  const allowedSet = new Set<string>();
  for (const row of rows) {
    const inlineCount = readInlineBookAnalysisCount(row);
    const hasAnalyses = inlineCount > 0 || analyzedIds.has(row.id);
    if (isDocumentAllowedForOriginalGeneration({
      id: row.id,
      kind: row.kind ?? "user_upload",
      status: row.status ?? "enabled",
      hasBookAnalyses: hasAnalyses,
    }, { allowDisabled: options.allowDisabled })) {
      allowedSet.add(row.id);
    }
  }
  return unique.filter((id) => allowedSet.has(id));
}

export async function assertDocumentAllowedForOriginalResearch(
  documentId: string,
  db: typeof defaultPrisma = defaultPrisma,
): Promise<{ allowed: boolean; reason?: string }> {
  const doc = await db.knowledgeDocument.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      kind: true,
      status: true,
    },
  });
  if (!doc) {
    return { allowed: false, reason: "资料不存在。" };
  }
  const inlineCount = readInlineBookAnalysisCount(doc);
  const analyzedIds = doc.kind === "user_upload" && inlineCount === 0
    ? await getAnalyzedDocumentIdSet([doc.id], db)
    : new Set<string>();
  if (!isDocumentAllowedForOriginalGeneration({
    id: doc.id,
    kind: doc.kind ?? "user_upload",
    status: doc.status ?? "enabled",
    hasBookAnalyses: inlineCount > 0 || analyzedIds.has(doc.id),
  })) {
    return {
      allowed: false,
      reason: "参考小说原文或拆书文档不能作为原创写作的研究摘录直接采用。",
    };
  }
  return { allowed: true };
}
