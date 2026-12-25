export const RAG_OWNER_TYPES = [
  "novel",
  "chapter",
  "world",
  "character",
  "bible",
  "chapter_summary",
  "consistency_fact",
  "character_timeline",
  "world_library_item",
  "knowledge_document",
  "chat_message",
] as const;

export type RagOwnerType = (typeof RAG_OWNER_TYPES)[number];

export const RAG_JOB_TYPES = ["upsert", "delete", "rebuild"] as const;
export type RagJobType = (typeof RAG_JOB_TYPES)[number];

export const RAG_JOB_STATUSES = ["queued", "running", "succeeded", "failed", "cancelled"] as const;
export type RagJobStatus = (typeof RAG_JOB_STATUSES)[number];

export type RagIndexExecutionMode = "full" | "vector_backfill";

export interface RagSourceDocument {
  ownerType: RagOwnerType;
  ownerId: string;
  tenantId: string;
  title?: string;
  content: string;
  novelId?: string;
  worldId?: string;
  metadata?: Record<string, unknown>;
  preChunks?: import("./chunkFacets").RagPreChunk[];
}

export interface RagChunkCandidate {
  id: string;
  ownerType: RagOwnerType;
  ownerId: string;
  tenantId: string;
  title?: string;
  chunkText: string;
  chunkHash: string;
  chunkOrder: number;
  tokenEstimate: number;
  language: string;
  metadataJson?: string;
  contextPrefix?: string;
  contextVersion?: number;
  contextSourceHash?: string;
  searchText?: string;
  facets?: import("./chunkFacets").RagChunkFacets;
  facetKeys?: string | null;
  chapterAnchor?: string | null;
  embedProvider: string;
  embedModel: string;
  embedVersion: number;
  novelId?: string;
  worldId?: string;
}

export interface RetrievedChunk {
  id: string;
  ownerType: RagOwnerType;
  ownerId: string;
  score: number;
  title?: string;
  chunkText: string;
  chunkOrder: number;
  novelId?: string;
  worldId?: string;
  metadataJson?: string;
  contextPrefix?: string;
  retrievalSource?: "vector" | "keyword" | "reranked";
  matchedKeyword?: boolean;
  source: "vector" | "keyword" | "reranked";
}

export type RagRetrievalPurpose = "chapter_writing" | "chapter_planning" | "chapter_audit" | "general";

export interface RagSearchOptions {
  tenantId?: string;
  novelId?: string;
  worldId?: string;
  ownerTypes?: RagOwnerType[];
  excludeChapterIds?: string[];
  knowledgeDocumentIds?: string[];
  facets?: import("./chunkFacets").RagChunkFacets;
  vectorCandidates?: number;
  keywordCandidates?: number;
  finalTopK?: number;
  rerankerEnabled?: boolean;
  rerankerCandidateLimit?: number;
  /** 检索用途：章节写作/规划/审校模式自动启用时间与防剧透白名单 */
  purpose?: RagRetrievalPurpose;
  /** 允许进入结果的最大章节序号（0 表示第 1 章前无历史章节） */
  maxChapterOrder?: number;
  /** 严格限制仅召回显式绑定的知识文档，禁止无绑定时回退全局知识库 */
  strictKnowledgeBindings?: boolean;
  /** 原创生成防串书门禁：拦截参考小说原文、已发布拆书报告与历史拆书关联文档 */
  originalGenerationOnly?: boolean;
  /** 当前章节序号，用于叙事距离衰减：距离越近的章节权重越高 */
  currentChapterOrder?: number;
  /** 距离衰减系数，默认 0.05，越大衰减越快 */
  narrativeDecayRate?: number;
}
