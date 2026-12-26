const test = require("node:test");
const assert = require("node:assert/strict");

const { prisma } = require("../dist/db/prisma.js");
const {
  isDocumentAllowedForOriginalGeneration,
  filterDocumentIdsForOriginalGeneration,
} = require("../dist/services/knowledge/domain/originalGenerationAccessPolicy.js");
const {
  resolveKnowledgeDocumentIds,
} = require("../dist/services/knowledge/common.js");
const {
  NovelReferenceService,
} = require("../dist/services/novel/NovelReferenceService.js");
const {
  buildReferenceContext,
} = require("../dist/services/character/characterGenerateReference.js");
const {
  filterCurrentRagChunks,
} = require("../dist/services/rag/retrieval/infrastructure/CurrentRagChunkReadStore.js");
const {
  StyleRuntimeResolver,
} = require("../dist/services/styleEngine/StyleRuntimeResolver.js");
const {
  sanitizeStyleContextForGeneration,
} = require("../dist/services/styleEngine/styleGenerationSanitizer.js");
const {
  listKnowledgeDocumentsInputSchema,
  listKnowledgeDocumentsOutputSchema,
  getKnowledgeDocumentDetailOutputSchema,
} = require("../dist/agents/tools/knowledgeToolSchemas.js");
const {
  listActiveKnowledgeDocumentContents,
} = require("../dist/services/knowledge/common.js");
const fs = require("node:fs");
const path = require("node:path");

test("Phase 2 P0: isDocumentAllowedForOriginalGeneration blocks reference_novel, analysis_published, and legacy analyzed uploads", () => {
  assert.equal(isDocumentAllowedForOriginalGeneration({
    id: "d1",
    kind: "user_upload",
    status: "enabled",
    bookAnalysisCount: 0,
  }), true);
  assert.equal(isDocumentAllowedForOriginalGeneration({
    id: "d2",
    kind: "reference_novel",
    status: "enabled",
    bookAnalysisCount: 0,
  }), false);
  assert.equal(isDocumentAllowedForOriginalGeneration({
    id: "d3",
    kind: "analysis_published",
    status: "enabled",
    bookAnalysisCount: 0,
  }), false);
  assert.equal(isDocumentAllowedForOriginalGeneration({
    id: "d4",
    kind: "user_upload",
    status: "enabled",
    bookAnalysisCount: 1,
  }), false);
  assert.equal(isDocumentAllowedForOriginalGeneration({
    id: "d5",
    kind: "user_upload",
    status: "disabled",
    bookAnalysisCount: 0,
  }), false);
});

test("Phase 2 P0: unbound original novel never falls back to global docs and never receives raw reference or analysis content", async (t) => {
  const origNovelFind = prisma.novel.findUnique;
  const origBindingFind = prisma.knowledgeBinding.findMany;
  const origDocFind = prisma.knowledgeDocument.findMany;
  const origAnalysisFind = prisma.bookAnalysis.findMany;
  t.after(() => {
    prisma.novel.findUnique = origNovelFind;
    prisma.knowledgeBinding.findMany = origBindingFind;
    prisma.knowledgeDocument.findMany = origDocFind;
    prisma.bookAnalysis.findMany = origAnalysisFind;
  });

  prisma.novel.findUnique = async () => ({
    writingMode: "original",
    continuationBookAnalysisId: null,
    continuationBookAnalysisSections: null,
  });
  prisma.knowledgeBinding.findMany = async () => [];
  prisma.knowledgeDocument.findMany = async () => ([
    { id: "global-secret-doc", kind: "user_upload", status: "enabled", _count: { bookAnalyses: 0 } },
  ]);
  prisma.bookAnalysis.findMany = async () => {
    throw new Error("Original novel must not query full BookAnalysis records");
  };

  const resolvedIds = await resolveKnowledgeDocumentIds({
    targetType: "novel",
    targetId: "novel-orig",
    originalGenerationOnly: true,
  });
  assert.deepEqual(resolvedIds, []);

  const refService = new NovelReferenceService();
  const stageRef = await refService.buildReferenceForStage("novel-orig", "outline");
  assert.equal(stageRef, "");
});

test("Phase 2 P0: explicit document IDs and characterGenerateReference block reference_novel, analysis_published, and bookAnalysisIds in original mode", async (t) => {
  const origNovelFind = prisma.novel.findUnique;
  const origDocFind = prisma.knowledgeDocument.findMany;
  const origAnalysisFind = prisma.bookAnalysis.findMany;
  t.after(() => {
    prisma.novel.findUnique = origNovelFind;
    prisma.knowledgeDocument.findMany = origDocFind;
    prisma.bookAnalysis.findMany = origAnalysisFind;
  });

  prisma.novel.findUnique = async () => ({ writingMode: "original" });
  prisma.knowledgeDocument.findMany = async ({ where }) => {
    const rows = [
      { id: "doc-research", kind: "user_upload", status: "enabled", _count: { bookAnalyses: 0 } },
      { id: "doc-ref", kind: "reference_novel", status: "enabled", _count: { bookAnalyses: 0 } },
      { id: "doc-legacy-analyzed", kind: "user_upload", status: "enabled", _count: { bookAnalyses: 2 } },
      { id: "doc-published", kind: "analysis_published", status: "enabled", _count: { bookAnalyses: 0 } },
    ];
    const wanted = new Set(where?.id?.in ?? []);
    return rows.filter((row) => wanted.has(row.id));
  };
  prisma.bookAnalysis.findMany = async (args) => {
    if (args?.include?.sections) {
      throw new Error("Original character generation must not read raw BookAnalysis sections");
    }
    return [{ documentId: "doc-legacy-analyzed" }];
  };

  const allowed = await filterDocumentIdsForOriginalGeneration([
    "doc-research",
    "doc-ref",
    "doc-legacy-analyzed",
    "doc-published",
  ], { novelId: "novel-orig", allowContinuationMode: true });
  assert.deepEqual(allowed, ["doc-research"]);

  const charRef = await buildReferenceContext({
    novelId: "novel-orig",
    knowledgeDocumentIds: ["doc-ref", "doc-legacy-analyzed"],
    bookAnalysisIds: ["analysis-1"],
  });
  assert.equal(charRef, "");
});

test("Phase 2 P0: CurrentRagChunkReadStore filters out reference_novel and book-analyzed documents at read time", async (t) => {
  const origChunkFind = prisma.knowledgeChunk.findMany;
  const origDocFind = prisma.knowledgeDocument.findMany;
  const origBindingFind = prisma.knowledgeBinding.findMany;
  const origNovelFind = prisma.novel.findUnique;
  t.after(() => {
    prisma.knowledgeChunk.findMany = origChunkFind;
    prisma.knowledgeDocument.findMany = origDocFind;
    prisma.knowledgeBinding.findMany = origBindingFind;
    prisma.novel.findUnique = origNovelFind;
  });

  prisma.novel.findUnique = async () => ({ writingMode: "original" });
  prisma.knowledgeChunk.findMany = async () => ([
    { id: "c-ok", ownerType: "knowledge_document", ownerId: "doc-ok", tenantId: "t1", metadataJson: JSON.stringify({ activeVersionId: "v1" }) },
    { id: "c-ref", ownerType: "knowledge_document", ownerId: "doc-ref", tenantId: "t1", metadataJson: JSON.stringify({ activeVersionId: "v2" }) },
    { id: "c-old", ownerType: "knowledge_document", ownerId: "doc-old-analyzed", tenantId: "t1", metadataJson: JSON.stringify({ activeVersionId: "v3" }) },
  ]);
  prisma.knowledgeDocument.findMany = async () => ([
    { id: "doc-ok", kind: "user_upload", status: "enabled", activeVersionId: "v1", _count: { bookAnalyses: 0 } },
    { id: "doc-ref", kind: "reference_novel", status: "enabled", activeVersionId: "v2", _count: { bookAnalyses: 0 } },
    { id: "doc-old-analyzed", kind: "user_upload", status: "enabled", activeVersionId: "v3", _count: { bookAnalyses: 1 } },
  ]);
  prisma.knowledgeBinding.findMany = async () => ([
    { documentId: "doc-ok" },
    { documentId: "doc-ref" },
    { documentId: "doc-old-analyzed" },
  ]);

  const filtered = await filterCurrentRagChunks([
    { id: "c-ok", ownerType: "knowledge_document", ownerId: "doc-ok", chunkText: "研究资料", chunkOrder: 0, score: 0.9, source: "keyword", matchedKeyword: true },
    { id: "c-ref", ownerType: "knowledge_document", ownerId: "doc-ref", chunkText: "原书段落", chunkOrder: 0, score: 0.95, source: "keyword", matchedKeyword: true },
    { id: "c-old", ownerType: "knowledge_document", ownerId: "doc-old-analyzed", chunkText: "旧原书", chunkOrder: 0, score: 0.95, source: "keyword", matchedKeyword: true },
  ], "t1", {
    purpose: "chapter_writing",
    maxChapterOrder: 5,
    strictKnowledgeBindings: true,
    bindingTarget: { targetType: "novel", targetId: "novel-orig" },
  });

  assert.deepEqual(filtered.map((item) => item.id), ["c-ok"]);
});

test("Phase 2 P0: StyleRuntimeResolver strips sourceContent from runtime bundle while preserving compiledBlocks", async () => {
  const resolver = new StyleRuntimeResolver();
  resolver.profileService.getProfileById = async () => ({
    id: "sp-1",
    name: "测试文风",
    description: "干练节奏",
    category: "悬疑",
    tags: [],
    applicableGenres: [],
    sourceType: "from_text",
    sourceRefId: null,
    sourceContent: "这是参考小说一整段绝不能进入章节运行包的原始正文！",
    extractedFeatures: [],
    analysisMarkdown: null,
    narrativeRules: { pacing: "紧凑" },
    characterRules: {},
    languageRules: { tone: "克制" },
    rhythmRules: {},
    status: "active",
    antiAiBindings: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  resolver.antiAiPolicyResolver.resolveFromBindings = async () => ({
    globalBaselineRules: [],
    styleSpecificRules: [],
    effectiveRules: [],
  });

  const resolved = await resolver.resolve({ styleProfileId: "sp-1" });
  assert.ok(resolved.context.compiledBlocks, "compiledBlocks must stay intact for PostGenerationStyleReviewRunner");
  assert.equal(resolved.primaryProfile.sourceContent, null);
  assert.equal(resolved.context.matchedBindings[0].styleProfile.sourceContent, null);
});

test("Phase 2 P0-01 & Companion fixes: world reference mode, chat route, style sanitizer, and knowledge tool schemas enforce reference_novel fence", async (t) => {
  const origDocFind = prisma.knowledgeDocument.findMany;
  t.after(() => {
    prisma.knowledgeDocument.findMany = origDocFind;
  });

  // 1. P0-01: worldInspirationService calls listActiveKnowledgeDocumentContents with originalGenerationOnly: true even in reference mode
  const worldInspirationSrc = fs.readFileSync(
    path.resolve(__dirname, "../src/services/world/worldInspirationService.ts"),
    "utf8",
  );
  assert.match(worldInspirationSrc, /originalGenerationOnly:\s*true/);
  const chatRouteSrc = fs.readFileSync(
    path.resolve(__dirname, "../src/routes/chat.ts"),
    "utf8",
  );
  assert.match(chatRouteSrc, /originalGenerationOnly:\s*true/);

  prisma.knowledgeDocument.findMany = async ({ where }) => {
    const rows = [
      {
        id: "doc-ref-disabled",
        title: "参考原书",
        kind: "reference_novel",
        status: "disabled",
        _count: { bookAnalyses: 0 },
        activeVersion: { content: "绝密原书正文" },
      },
      {
        id: "doc-ok-disabled",
        title: "自写设定集",
        kind: "user_upload",
        status: "disabled",
        _count: { bookAnalyses: 0 },
        activeVersion: { content: "原创世界观设定" },
      },
    ];
    const wanted = new Set(where?.id?.in ?? []);
    return rows.filter((row) => wanted.has(row.id));
  };
  const docs = await listActiveKnowledgeDocumentContents(["doc-ref-disabled", "doc-ok-disabled"], {
    allowDisabled: true,
    originalGenerationOnly: true,
  });
  assert.deepEqual(docs.map((item) => item.id), ["doc-ok-disabled"]);

  // 2. Companion #1: sanitizeStyleContextForGeneration strips sourceContent from matchedBindings[*] while keeping compiledBlocks
  const sanitized = sanitizeStyleContextForGeneration({
    matchedBindings: [{
      id: "b1",
      targetType: "novel",
      targetId: "n1",
      priority: 1,
      weight: 1,
      enabled: true,
      styleProfile: {
        id: "sp-raw",
        name: "直接绑定文风",
        sourceContent: "绝不能进入生成上下文的参考小说原文！",
      },
    }],
    compiledBlocks: { style: "短句紧节奏", antiAi: "避免空泛抒情" },
  });
  assert.equal(sanitized.matchedBindings[0].styleProfile.sourceContent, null);
  assert.equal(sanitized.compiledBlocks.style, "短句紧节奏");

  // 3. Companion #2: knowledgeToolSchemas accepts kind="reference_novel" without Zod crash
  const parsedInput = listKnowledgeDocumentsInputSchema.parse({ kind: "reference_novel" });
  assert.equal(parsedInput.kind, "reference_novel");
  const parsedList = listKnowledgeDocumentsOutputSchema.parse({
    items: [{
      id: "doc-ref",
      title: "百万字参考书",
      fileName: "book.txt",
      status: "enabled",
      kind: "reference_novel",
      sourceAnalysisId: null,
      latestIndexStatus: "succeeded",
      lastIndexedAt: null,
      latestIndexError: null,
    }],
    summary: "共找到 1 份知识文档。",
  });
  assert.equal(parsedList.items[0].kind, "reference_novel");
  const parsedDetail = getKnowledgeDocumentDetailOutputSchema.parse({
    id: "doc-ref",
    title: "百万字参考书",
    fileName: "book.txt",
    status: "enabled",
    kind: "reference_novel",
    sourceAnalysisId: null,
    activeVersionNumber: 1,
    latestIndexStatus: "succeeded",
    lastIndexedAt: null,
    latestIndexError: null,
    versionCount: 1,
    bindingCount: 0,
    summary: "参考小说文档详情。",
  });
  assert.equal(parsedDetail.kind, "reference_novel");
});
