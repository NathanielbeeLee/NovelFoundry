import type { KnowledgeBindingTargetType } from "@novelfoundry/shared/types/knowledge";
import { prisma } from "../../db/prisma";
import { computeChunkHash, normalizeRagText } from "../rag/utils";
import { filterDocumentIdsForOriginalGeneration } from "./domain/originalGenerationAccessPolicy";

export interface ActiveKnowledgeDocumentContent {
  id: string;
  title: string;
  fileName: string;
  status: "enabled" | "disabled" | "archived";
  activeVersionNumber: number;
  content: string;
}

function uniqueIds(ids: string[]): string[] {
  return Array.from(new Set(ids.map((item) => item.trim()).filter(Boolean)));
}

function stripFileExtension(fileName: string): string {
  const normalized = fileName.trim();
  if (!normalized) {
    return "Untitled knowledge";
  }
  const dotIndex = normalized.lastIndexOf(".");
  if (dotIndex <= 0) {
    return normalized;
  }
  return normalized.slice(0, dotIndex).trim() || normalized;
}

export function normalizeKnowledgeContent(content: string): string {
  const normalized = normalizeRagText(content);
  if (!normalized) {
    throw new Error("Knowledge document content cannot be empty.");
  }
  return normalized;
}

export function normalizeKnowledgeDocumentTitle(title: string | undefined, fileName: string): string {
  const candidate = title?.trim() || stripFileExtension(fileName);
  const normalized = candidate.replace(/\s+/g, " ").trim();
  if (!normalized) {
    throw new Error("Knowledge document title cannot be empty.");
  }
  return normalized;
}

export function buildKnowledgeContentHash(content: string): string {
  return computeChunkHash(normalizeKnowledgeContent(content));
}

export async function resolveKnowledgeDocumentIds(input: {
  targetType?: KnowledgeBindingTargetType;
  targetId?: string;
  knowledgeDocumentIds?: string[];
  allowGlobalFallback?: boolean;
  originalGenerationOnly?: boolean;
  allowContinuationMode?: boolean;
}): Promise<string[]> {
  const explicitIds = input.knowledgeDocumentIds;
  const originalGenerationOnly = input.originalGenerationOnly === true;
  const strictBinding = input.allowGlobalFallback === false || originalGenerationOnly;
  const applyOriginalFilter = async (ids: string[]): Promise<string[]> => {
    if (!originalGenerationOnly || ids.length === 0) {
      return ids;
    }
    return filterDocumentIdsForOriginalGeneration(ids, {
      novelId: input.targetType === "novel" ? input.targetId : undefined,
      allowContinuationMode: input.allowContinuationMode,
    });
  };

  if (strictBinding && input.targetType && input.targetId) {
    const bindings = await prisma.knowledgeBinding.findMany({
      where: {
        targetType: input.targetType,
        targetId: input.targetId,
        document: {
          status: "enabled",
        },
      },
      select: { documentId: true },
    });
    const boundIds = uniqueIds(bindings.map((item) => item.documentId));
    if (Array.isArray(explicitIds)) {
      const boundSet = new Set(boundIds);
      return applyOriginalFilter(uniqueIds(explicitIds).filter((id) => boundSet.has(id)));
    }
    return applyOriginalFilter(boundIds);
  }

  if (Array.isArray(explicitIds)) {
    if (explicitIds.length === 0) {
      return [];
    }
    if (strictBinding && input.targetType && input.targetId) {
      return [];
    }
    if (strictBinding && !originalGenerationOnly) {
      return [];
    }
    const rows = await prisma.knowledgeDocument.findMany({
      where: {
        id: { in: uniqueIds(explicitIds) },
        status: originalGenerationOnly ? "enabled" : { not: "archived" },
      },
      select: { id: true },
    });
    return applyOriginalFilter(rows.map((item) => item.id));
  }

  if (input.targetType && input.targetId) {
    const bindings = await prisma.knowledgeBinding.findMany({
      where: {
        targetType: input.targetType,
        targetId: input.targetId,
        document: {
          status: "enabled",
        },
      },
      select: { documentId: true },
    });
    if (bindings.length > 0) {
      return applyOriginalFilter(uniqueIds(bindings.map((item) => item.documentId)));
    }
  }

  if (strictBinding) {
    return [];
  }

  const documents = await prisma.knowledgeDocument.findMany({
    where: { status: "enabled" },
    select: { id: true },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
  });
  return applyOriginalFilter(documents.map((item) => item.id));
}

export async function listActiveKnowledgeDocumentContents(
  documentIds: string[],
  options?: {
    allowDisabled?: boolean;
    originalGenerationOnly?: boolean;
    novelId?: string;
    allowContinuationMode?: boolean;
  },
): Promise<ActiveKnowledgeDocumentContent[]> {
  let ids = uniqueIds(documentIds);
  if (ids.length === 0) {
    return [];
  }
  if (options?.originalGenerationOnly) {
    ids = await filterDocumentIdsForOriginalGeneration(ids, {
      novelId: options.novelId,
      allowContinuationMode: options.allowContinuationMode,
      allowDisabled: options.allowDisabled,
    });
    if (ids.length === 0) {
      return [];
    }
  }
  const rows = await prisma.knowledgeDocument.findMany({
    where: {
      id: { in: ids },
      ...(options?.allowDisabled ? { status: { not: "archived" } } : { status: "enabled" }),
      activeVersionId: { not: null },
    },
    include: {
      activeVersion: true,
    },
  });
  return rows
    .filter((item) => item.activeVersion)
    .map((item) => ({
      id: item.id,
      title: item.title,
      fileName: item.fileName,
      status: item.status,
      activeVersionNumber: item.activeVersionNumber,
      content: item.activeVersion?.content ?? "",
    }))
    .filter((item) => item.content.trim().length > 0);
}
