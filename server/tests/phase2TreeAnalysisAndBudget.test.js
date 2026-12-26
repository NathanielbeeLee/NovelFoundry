const test = require("node:test");
const assert = require("node:assert/strict");
const { prisma } = require("../dist/db/prisma.js");
const { AppError } = require("../dist/middleware/errorHandler.js");
const { buildBookAnalysisSourceScope } = require("../dist/services/bookAnalysis/generation/sourceScope.js");
const {
  BookAnalysisBudgetExceededError,
  BookAnalysisBudgetGuard,
} = require("../dist/services/bookAnalysis/caching/bookAnalysis.budget.js");
const { BookAnalysisSourceCacheService } = require("../dist/services/bookAnalysis/caching/bookAnalysis.cache.js");
const { BookAnalysisGenerationService } = require("../dist/services/bookAnalysis/bookAnalysis.generation.js");
const { BookAnalysisSectionWriter } = require("../dist/services/bookAnalysis/writing/bookAnalysis.sectionWriter.js");
const { BookAnalysisCommandService } = require("../dist/services/bookAnalysis/application/BookAnalysisCommandService.js");
const { BookAnalysisTaskQueue } = require("../dist/services/bookAnalysis/infrastructure/bookAnalysis.queue.js");
const { BookAnalysisCharacterService } = require("../dist/services/bookAnalysis/bookAnalysisCharacter/BookAnalysisCharacterService.js");
const { BookAnalysisCharacterAppearanceService } = require("../dist/services/bookAnalysis/bookAnalysisCharacter/BookAnalysisCharacterAppearanceService.js");
const { bookAnalysisCharacterRagAdapter } = require("../dist/services/bookAnalysis/bookAnalysisCharacter/BookAnalysisCharacterRagAdapter.js");
const { executeGuardedBookAnalysisSection } = require("../dist/services/bookAnalysis/generation/sectionExecution.js");
const { getDocumentChaptersSafely } = require("../dist/services/bookAnalysis/generation/documentChapters.js");
const { ragServices } = require("../dist/services/rag/index.js");
const {
  buildBoundedLeafSegments,
  DEFAULT_MAX_LEAF_CHARS,
  resolveEffectiveLeafCharBudget,
} = require("../dist/services/bookAnalysis/tree/leafSegmentation.js");
const {
  estimateSourceNotesTotalTokens,
  rollupNotesToBudget,
  selectSectionNotesWithTreeEvidence,
} = require("../dist/services/bookAnalysis/tree/recursiveNoteRollup.js");
const { BookAnalysisNodeCacheStore } = require("../dist/services/bookAnalysis/tree/nodeCacheStore.js");
const { promptAssetLoaderEntries } = require("../dist/prompting/registry/promptAssetLoaderEntries.js");

test("Prompt Registry includes bookAnalysis.source.rollup@v1", () => {
  const entry = promptAssetLoaderEntries.find((item) => item.key === "bookAnalysis.source.rollup@v1");
  assert.ok(entry, "bookAnalysis.source.rollup@v1 must be registered");
  const asset = entry.load();
  assert.equal(asset.id, "bookAnalysis.source.rollup");
  assert.equal(asset.version, "v1");
  assert.equal(asset.mode, "structured");
});

test("buildBookAnalysisSourceScope fails closed on invalid chapter range or offsets", () => {
  const fullContent = "第一章 开篇正文\n".repeat(20);
  assert.throws(
    () => buildBookAnalysisSourceScope({
      documentVersion: { content: fullContent },
      sourceStartChapterIndex: 0,
      sourceEndChapterIndex: 29,
      sourceStartOffset: -1,
      sourceEndOffset: 100,
      sourceScopeLabel: "第 1-30 章",
    }),
    (err) => err instanceof AppError && err.statusCode === 400,
  );

  assert.throws(
    () => buildBookAnalysisSourceScope({
      documentVersion: { content: fullContent },
      sourceStartChapterIndex: 0,
      sourceEndChapterIndex: 29,
      sourceStartOffset: 0,
      sourceEndOffset: fullContent.length + 50,
      sourceScopeLabel: "第 1-30 章",
    }),
    (err) => err instanceof AppError && err.statusCode === 400,
  );

  assert.throws(
    () => buildBookAnalysisSourceScope({
      documentVersion: { content: fullContent },
      sourceStartChapterIndex: 10,
      sourceEndChapterIndex: 5,
      sourceStartOffset: 0,
      sourceEndOffset: 50,
      sourceScopeLabel: "无效逆序范围",
    }),
    (err) => err instanceof AppError && err.statusCode === 400,
  );

  const openingScope = buildBookAnalysisSourceScope({
    documentVersion: { content: fullContent },
    sourceStartChapterIndex: 0,
    sourceEndChapterIndex: 29,
    sourceStartOffset: 0,
    sourceEndOffset: 80,
    sourceScopeLabel: "第 1-30 章",
  });
  assert.equal(openingScope.content.length, 80);
  assert.equal(openingScope.coversOpeningChapters, true);

  const midScope = buildBookAnalysisSourceScope({
    documentVersion: { content: fullContent },
    sourceStartChapterIndex: 50,
    sourceEndChapterIndex: 79,
    sourceStartOffset: 20,
    sourceEndOffset: 100,
    sourceScopeLabel: "第 51-80 章",
  });
  assert.equal(midScope.coversOpeningChapters, false);
});

test("BookAnalysisGenerationService fails analysis cleanly (never left running) when source scope is invalid", async () => {
  const original = {
    findUnique: prisma.bookAnalysis.findUnique,
    update: prisma.bookAnalysis.update,
    updateMany: prisma.bookAnalysis.updateMany,
  };
  const updates = [];
  prisma.bookAnalysis.findUnique = async (input) => {
    if (input.include) {
      return {
        id: "analysis-bad-scope",
        status: "queued",
        summary: null,
        progress: 0,
        cancelRequestedAt: null,
        documentVersionId: "ver-1",
        documentVersion: { content: "短文本" },
        sourceStartChapterIndex: 0,
        sourceEndChapterIndex: 29,
        sourceStartOffset: 0,
        sourceEndOffset: 99_999,
        sourceScopeLabel: "第 1-30 章",
        provider: "deepseek",
        model: "deepseek-chat",
        temperature: 0.3,
        maxTokens: 2048,
        sections: [{ analysisId: "analysis-bad-scope", sectionKey: "overview", title: "总览", frozen: false, status: "idle" }],
      };
    }
    return { status: "running", cancelRequestedAt: null };
  };
  prisma.bookAnalysis.update = async (input) => {
    updates.push(input);
    return input;
  };
  prisma.bookAnalysis.updateMany = async () => ({ count: 1 });

  const service = new BookAnalysisGenerationService();
  try {
    await service.runFullAnalysis("analysis-bad-scope");
    const finalUpdate = updates[updates.length - 1];
    assert.equal(finalUpdate.data.status, "failed");
    assert.match(finalUpdate.data.lastError, /Invalid book analysis source scope/);
  } finally {
    prisma.bookAnalysis.findUnique = original.findUnique;
    prisma.bookAnalysis.update = original.update;
    prisma.bookAnalysis.updateMany = original.updateMany;
  }
});

test("BookAnalysisBudgetGuard enforces DB-atomic cross-instance reservation, conservative missing-usage charge, and bills empty outputs", async () => {
  const original = {
    findUnique: prisma.bookAnalysis.findUnique,
    updateMany: prisma.bookAnalysis.updateMany,
    update: prisma.bookAnalysis.update,
  };
  let usedTokens = 4_200;
  const budgetTokens = 5_000;
  prisma.bookAnalysis.findUnique = async () => ({ budgetTokens, usedTokens });
  prisma.bookAnalysis.updateMany = async ({ where, data }) => {
    if (where?.usedTokens === null) {
      if (usedTokens === null) {
        usedTokens = data.usedTokens;
        return { count: 1 };
      }
      return { count: 0 };
    }
    if (typeof where?.usedTokens?.lte === "number") {
      if (budgetTokens !== null && usedTokens <= where.usedTokens.lte) {
        usedTokens += data.usedTokens.increment;
        return { count: 1 };
      }
      return { count: 0 };
    }
    if (typeof where?.usedTokens?.gte === "number") {
      if (usedTokens >= where.usedTokens.gte) {
        usedTokens -= data.usedTokens.decrement;
        return { count: 1 };
      }
      return { count: 0 };
    }
    return { count: 0 };
  };
  prisma.bookAnalysis.update = async ({ data }) => {
    usedTokens += data.usedTokens.increment;
    return { budgetTokens, usedTokens };
  };

  try {
    const guardA = new BookAnalysisBudgetGuard("analysis-budget");
    const guardB = new BookAnalysisBudgetGuard("analysis-budget");

    // Remaining is 800, requesting 1500 MUST reject immediately (never grant partial 1-token slice).
    await assert.rejects(
      () => guardA.reserveBeforeSection(1_500),
      (err) => err instanceof BookAnalysisBudgetExceededError && err.usedTokens === 5_700,
    );

    // P1-08: Two SEPARATE BookAnalysisBudgetGuard instances racing against the same DB row
    // cannot both reserve 500 tokens from 800 remaining.
    const results = await Promise.allSettled([
      guardA.reserveBeforeSection(500),
      guardB.reserveBeforeSection(500),
    ]);
    const fulfilled = results.filter((item) => item.status === "fulfilled");
    const rejected = results.filter((item) => item.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(fulfilled[0].value, 500);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0].reason instanceof BookAnalysisBudgetExceededError);
    assert.equal(usedTokens, 4_700, "DB-persisted reservation must already be reflected in usedTokens");

    // Missing provider usage (null) MUST retain full conservative reservation (500) instead of refunding to 0 or 100.
    await guardA.onSectionFinished(null, 500, 500);
    assert.equal(usedTokens, 4_700);
  } finally {
    prisma.bookAnalysis.findUnique = original.findUnique;
    prisma.bookAnalysis.updateMany = original.updateMany;
    prisma.bookAnalysis.update = original.update;
  }
});

test("BookAnalysisCommandService retryAnalysis and rebuildAnalysis preserve cumulative usedTokens (P1-08)", async () => {
  const original = {
    findUnique: prisma.bookAnalysis.findUnique,
    transaction: prisma.$transaction,
    enqueue: BookAnalysisTaskQueue.prototype.enqueue,
  };
  const updatedPayloads = [];
  prisma.bookAnalysis.findUnique = async () => ({
    id: "analysis-retry",
    status: "failed",
    usedTokens: 12_345,
    budgetTokens: 20_000,
    sections: [],
  });
  prisma.$transaction = async (cb) => cb({
    bookAnalysis: {
      update: async ({ data }) => {
        updatedPayloads.push(data);
        return data;
      },
    },
    bookAnalysisSection: {
      updateMany: async () => ({ count: 1 }),
    },
  });
  BookAnalysisTaskQueue.prototype.enqueue = () => {};

  const service = new BookAnalysisCommandService({
    ensureAnalysisSections: async () => {},
    getAnalysisById: async () => ({ id: "analysis-retry", status: "queued", usedTokens: 12_345 }),
  });

  try {
    await service.retryAnalysis("analysis-retry");
    await service.rebuildAnalysis("analysis-retry");
    assert.equal(updatedPayloads.length, 2);
    assert.equal(
      "usedTokens" in updatedPayloads[0],
      false,
      "retryAnalysis must NOT reset usedTokens to 0",
    );
    assert.equal(
      "usedTokens" in updatedPayloads[1],
      false,
      "rebuildAnalysis must NOT reset usedTokens to 0",
    );
  } finally {
    prisma.bookAnalysis.findUnique = original.findUnique;
    prisma.$transaction = original.transaction;
    BookAnalysisTaskQueue.prototype.enqueue = original.enqueue;
  }
});

test("P1-09: empty markdown or omitted tokenUsage still settles conservative budget charge via onLlmReturned", async () => {
  const promptRunner = require("../dist/prompting/core/promptRunner.js");
  const originalRun = promptRunner.runStructuredPrompt;
  const original = {
    findUnique: prisma.bookAnalysis.findUnique,
    updateMany: prisma.bookAnalysis.updateMany,
    update: prisma.bookAnalysis.update,
  };

  let usedTokens = 0;
  const budgetTokens = 50_000;
  prisma.bookAnalysis.findUnique = async () => ({ budgetTokens, usedTokens, status: "running", cancelRequestedAt: null });
  prisma.bookAnalysis.updateMany = async ({ where, data }) => {
    if (typeof where?.usedTokens?.lte === "number" && usedTokens <= where.usedTokens.lte) {
      usedTokens += data.usedTokens.increment;
      return { count: 1 };
    }
    if (typeof where?.usedTokens?.gte === "number" && usedTokens >= where.usedTokens.gte) {
      usedTokens -= data.usedTokens.decrement;
      return { count: 1 };
    }
    return { count: 0 };
  };
  prisma.bookAnalysis.update = async ({ data }) => {
    usedTokens += data.usedTokens.increment;
    return { budgetTokens, usedTokens };
  };

  const writer = new BookAnalysisSectionWriter();
  const guard = new BookAnalysisBudgetGuard("analysis-empty-bill");
  try {
    // 1. Omitted tokenUsage + empty markdown -> throws error, yet usedTokens retains full conservative charge (NOT 0, NOT 100!)
    promptRunner.runStructuredPrompt = async () => ({
      output: { markdown: "   ", structuredData: {}, evidence: [] },
      meta: { tokenUsage: null },
    });
    await assert.rejects(
      () => executeGuardedBookAnalysisSection({
        analysisId: "analysis-empty-bill",
        sectionKey: "overview",
        notes: [{ sourceLabel: "第1章", summary: "主线冲突".repeat(120), plotPoints: [], timelineEvents: [], characters: [], worldbuilding: [], themes: [], styleTechniques: [], marketHighlights: [], readerSignals: [], weaknessSignals: [], evidence: [] }],
        provider: "deepseek",
        model: "deepseek-chat",
        temperature: 0.3,
        maxTokens: 2048,
        budgetGuard: guard,
        sectionWriter: writer,
      }),
      /empty markdown/i,
    );
    assert.ok(usedTokens >= 512, `expected conservative charge >= 512 even when markdown is empty, got ${usedTokens}`);

    // 2. Omitted tokenUsage + valid short markdown -> tokenUsage is null (no fake 100-token pseudo-usage!)
    promptRunner.runStructuredPrompt = async () => ({
      output: { markdown: "有效拆书正文".repeat(60), structuredData: {}, evidence: [] },
      meta: { tokenUsage: null },
    });
    const beforeSecond = usedTokens;
    const okResult = await executeGuardedBookAnalysisSection({
      analysisId: "analysis-empty-bill",
      sectionKey: "overview",
      notes: [],
      provider: "deepseek",
      model: "deepseek-chat",
      temperature: 0.3,
      maxTokens: 2048,
      budgetGuard: guard,
      sectionWriter: writer,
    });
    assert.equal(okResult.tokenUsage, null);
    assert.ok(usedTokens - beforeSecond >= 512, "missing usage must NOT under-bill to 100 pseudo tokens");
  } finally {
    promptRunner.runStructuredPrompt = originalRun;
    prisma.bookAnalysis.findUnique = original.findUnique;
    prisma.bookAnalysis.updateMany = original.updateMany;
    prisma.bookAnalysis.update = original.update;
  }
});

test("P1-10 & P1-11: book-analysis disables chapter LLM fallback and deep character RAG stays inside scoped version & chapters", async () => {
  // P1-10: getDocumentChaptersSafely passes allowLlmFallback: false
  let receivedOptions = null;
  const mockChapterService = {
    ensureChaptersForVersion: async (_verId, _content, options) => {
      receivedOptions = options;
      return { chapters: [] };
    },
  };
  await getDocumentChaptersSafely(mockChapterService, "ver-1", "无标题长正文");
  assert.deepEqual(receivedOptions, { allowLlmFallback: false });

  // P1-11: BookAnalysisCharacterRagAdapter strictly excludes chunks from wrong version, out-of-range chapters, or missing metadata
  const originalRetrieve = ragServices.hybridRetrievalService.retrieveByFacet;
  try {
    ragServices.hybridRetrievalService.retrieveByFacet = async () => ([
      {
        id: "c-wrong-ver",
        ownerType: "knowledge_document",
        ownerId: "doc-1",
        chunkText: "旧版本文本",
        chunkOrder: 0,
        score: 0.99,
        metadataJson: JSON.stringify({ activeVersionId: "ver-old", chapterIndex: 59 }),
      },
      {
        id: "c-ch1",
        ownerType: "knowledge_document",
        ownerId: "doc-1",
        chunkText: "第一章越界文本",
        chunkOrder: 1,
        score: 0.98,
        metadataJson: JSON.stringify({ activeVersionId: "ver-cur", chapterIndex: 0 }),
      },
      {
        id: "c-no-meta",
        ownerType: "knowledge_document",
        ownerId: "doc-1",
        chunkText: "无法校验范围的文本",
        chunkOrder: 2,
        score: 0.97,
        metadataJson: JSON.stringify({ activeVersionId: "ver-cur" }),
      },
      {
        id: "c-in-range",
        ownerType: "knowledge_document",
        ownerId: "doc-1",
        chunkText: "第60章范围内林秋行动",
        chunkOrder: 3,
        score: 0.9,
        metadataJson: JSON.stringify({ activeVersionId: "ver-cur", chapterIndex: 59 }),
      },
    ]);

    const evidence = await bookAnalysisCharacterRagAdapter.retrieveDimensionEvidence({
      documentId: "doc-1",
      documentVersionId: "ver-cur",
      sourceStartChapterIndex: 50,
      sourceEndChapterIndex: 79,
      sourceStartOffset: 100_000,
      sourceEndOffset: 160_000,
      characterName: "林秋",
      dimensions: ["personality"],
      occurringChapters: [],
    });
    assert.deepEqual(evidence.chunkIds, ["c-in-range"]);
    assert.doesNotMatch(evidence.promptBlock, /旧版本文本|第一章越界文本|无法校验范围/);
    assert.match(evidence.promptBlock, /第60章范围内林秋行动/);
  } finally {
    ragServices.hybridRetrievalService.retrieveByFacet = originalRetrieve;
  }
});

test("BookAnalysisSectionWriter rejects failed or empty markdown instead of faking success", async () => {
  const promptRunner = require("../dist/prompting/core/promptRunner.js");
  const originalRun = promptRunner.runStructuredPrompt;
  const writer = new BookAnalysisSectionWriter();

  try {
    promptRunner.runStructuredPrompt = async () => ({
      output: { markdown: "   ", structuredData: {}, evidence: [] },
      meta: { tokenUsage: null },
      context: { estimatedInputTokens: 100 },
    });
    await assert.rejects(
      () => writer.generateSection("overview", [], "deepseek", "deepseek-chat"),
      /empty markdown/i,
    );

    promptRunner.runStructuredPrompt = async () => {
      throw new Error("upstream 503");
    };
    await assert.rejects(
      () => writer.generateSection("overview", [], "deepseek", "deepseek-chat"),
      /upstream 503/,
    );
  } finally {
    promptRunner.runStructuredPrompt = originalRun;
  }
});

test("BookAnalysisCharacterService and AppearanceService inherit sourceScope instead of reading full 3M book", async () => {
  const original = {
    analysisFindUnique: prisma.bookAnalysis.findUnique,
    characterFindMany: prisma.bookAnalysisCharacter.findMany,
    characterFindFirst: prisma.bookAnalysisCharacter.findFirst,
    characterFindUnique: prisma.bookAnalysisCharacter.findUnique,
    characterCount: prisma.bookAnalysisCharacter.count,
    appearanceUpsert: prisma.bookAnalysisCharacterAppearance.upsert,
    appearanceUpdate: prisma.bookAnalysisCharacterAppearance.update,
    appearanceFindUnique: prisma.bookAnalysisCharacterAppearance.findUnique,
    snapshotFindMany: prisma.bookAnalysisCharacterAppearanceSnapshot.findMany,
  };

  const fullDoc = "A".repeat(100) + "SCOPE_ONLY_CONTENT" + "B".repeat(500);
  const startOffset = 100;
  const endOffset = 100 + "SCOPE_ONLY_CONTENT".length;
  const capturedCacheInputs = [];

  prisma.bookAnalysis.findUnique = async ({ select, include }) => {
    if (select?.budgetTokens) {
      return { budgetTokens: null, usedTokens: 0 };
    }
    if (include?.documentVersion) {
      return {
        id: "analysis-scoped",
        status: "succeeded",
        documentId: "doc-1",
        documentVersionId: "ver-1",
        provider: "deepseek",
        model: "deepseek-chat",
        temperature: 0.3,
        maxTokens: 2048,
        sourceStartChapterIndex: 0,
        sourceEndChapterIndex: 29,
        sourceStartOffset: startOffset,
        sourceEndOffset: endOffset,
        sourceScopeLabel: "第 1-30 章",
        documentVersion: { id: "ver-1", content: fullDoc },
        sections: [],
      };
    }
    return { status: "succeeded" };
  };
  prisma.bookAnalysisCharacter.findMany = async () => [];
  prisma.bookAnalysisCharacter.findFirst = async () => ({
    id: "char-1",
    analysisId: "analysis-scoped",
    name: "林秋",
    role: "主角",
    status: "generated",
    profileJson: JSON.stringify({ name: "林秋", role: "主角" }),
  });
  prisma.bookAnalysisCharacter.findUnique = prisma.bookAnalysisCharacter.findFirst;
  prisma.bookAnalysisCharacter.count = async () => 1;
  prisma.bookAnalysisCharacterAppearance.upsert = async () => ({ id: "app-1", characterId: "char-1" });
  prisma.bookAnalysisCharacterAppearance.update = async () => ({});
  prisma.bookAnalysisCharacterAppearance.findUnique = async () => ({
    id: "app-1",
    characterId: "char-1",
    coveragePercent: 0,
    consolidatedAppearanceJson: "{}",
    variantPolicyJson: "{}",
    lastIndexedChapterIndex: null,
    snapshots: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  prisma.bookAnalysisCharacterAppearanceSnapshot.findMany = async () => [];

  const mockSourceCache = {
    getOrBuildSourceNotes: async (input) => {
      capturedCacheInputs.push(input);
      return { notes: [], segmentCount: 1, cacheHit: true };
    },
  };
  const mockPromptRunner = async ({ asset }) => ({
    output: asset.id === "bookAnalysis.character.identify"
      ? { candidates: [] }
      : { consolidatedAppearance: {}, variantPolicy: {} },
    meta: { tokenUsage: null },
  });

  const charService = new BookAnalysisCharacterService(mockSourceCache, mockPromptRunner);
  const appearanceService = new BookAnalysisCharacterAppearanceService(
    mockSourceCache,
    { ensureChaptersForVersion: async () => ({ chapters: [] }) },
    mockPromptRunner,
  );

  try {
    await charService.identifyCharacterCandidates("analysis-scoped");
    await appearanceService.scanAppearance("analysis-scoped", "char-1", { targetPercent: 0 });

    assert.equal(capturedCacheInputs.length, 2);
    for (const input of capturedCacheInputs) {
      assert.equal(input.content, "SCOPE_ONLY_CONTENT");
      assert.equal(input.sourceScopeKey, `chapters:0-29:${startOffset}-${endOffset}`);
      assert.equal(input.startChapterIndex, 0);
      assert.equal(input.endChapterIndex, 29);
      assert.ok(input.budgetGuard instanceof BookAnalysisBudgetGuard);
    }
  } finally {
    prisma.bookAnalysis.findUnique = original.analysisFindUnique;
    prisma.bookAnalysisCharacter.findMany = original.characterFindMany;
    prisma.bookAnalysisCharacter.findFirst = original.characterFindFirst;
    prisma.bookAnalysisCharacter.findUnique = original.characterFindUnique;
    prisma.bookAnalysisCharacter.count = original.characterCount;
    prisma.bookAnalysisCharacterAppearance.upsert = original.appearanceUpsert;
    prisma.bookAnalysisCharacterAppearance.update = original.appearanceUpdate;
    prisma.bookAnalysisCharacterAppearance.findUnique = original.appearanceFindUnique;
    prisma.bookAnalysisCharacterAppearanceSnapshot.findMany = original.snapshotFindMany;
  }
});

test("buildBoundedLeafSegments abolishes 12-segment cap and enforces <= 14000 chars on 3M-char & 200K mega-chapter texts", () => {
  // 1. 3,000,000-char synthetic book with 300 chapters (10,000 chars each)
  const chapterBody = "夜色沉沉，林秋推开旧案卷宗，发现尘封十年的密信与城中暗流遥相呼应。\n".repeat(285);
  const chapters = [];
  for (let i = 1; i <= 300; i += 1) {
    chapters.push(`第${i}章 卷宗迷局${i}\n${chapterBody}`);
  }
  const threeMillionText = chapters.join("\n\n");
  assert.ok(threeMillionText.length >= 2_900_000, `expected ~3M chars, got ${threeMillionText.length}`);

  const leaves = buildBoundedLeafSegments(threeMillionText, {
    provider: "deepseek",
    model: "deepseek-chat",
  });
  assert.ok(leaves.length >= 200, `expected >= 200 leaves without 12-segment cap, got ${leaves.length}`);
  assert.ok(leaves.every((leaf) => leaf.content.length <= DEFAULT_MAX_LEAF_CHARS));
  assert.equal(leaves[0].isOpeningWindow, true);
  assert.equal(leaves[leaves.length - 1].isOpeningWindow, false);

  // 2. Scope starting at Chapter 51 (index 50) marks ZERO segments as opening window
  const midLeaves = buildBoundedLeafSegments(chapters.slice(50, 80).join("\n\n"), {
    provider: "deepseek",
    model: "deepseek-chat",
    startChapterIndex: 50,
    endChapterIndex: 79,
  });
  assert.ok(midLeaves.length > 0);
  assert.ok(midLeaves.every((leaf) => leaf.isOpeningWindow === false));

  // 3. Single 200,000-char mega-chapter without internal headings splits cleanly with overlap
  const megaChapter = `第一章 无尽长章\n${"这是一段非常长且连续推进的段落文本，包含冲突、伏笔和人物博弈。\n\n".repeat(6_500)}`;
  assert.ok(megaChapter.length >= 200_000);
  const megaLeaves = buildBoundedLeafSegments(megaChapter, {
    provider: "deepseek",
    model: "deepseek-chat",
  });
  assert.ok(megaLeaves.length >= 15);
  assert.ok(megaLeaves.every((leaf) => leaf.content.length <= DEFAULT_MAX_LEAF_CHARS));
  assert.ok(megaLeaves[1].overlapPrefixChars > 0);

  // 4. Small 8k model window shrinks leaf budget below 14,000 chars
  const smallModelBudget = resolveEffectiveLeafCharBudget({ provider: "kimi", model: "moonshot-v1-8k" });
  assert.ok(smallModelBudget < DEFAULT_MAX_LEAF_CHARS);
  const smallModelLeaves = buildBoundedLeafSegments(megaChapter.slice(0, 40_000), {
    provider: "kimi",
    model: "moonshot-v1-8k",
  });
  assert.ok(smallModelLeaves.every((leaf) => leaf.content.length <= smallModelBudget));
});

test("BookAnalysisSourceCacheService caches per-node leaves, never caches degraded failures, and resumes with 0 duplicate calls", async () => {
  const original = {
    findUnique: prisma.bookAnalysisSourceCache.findUnique,
    findMany: prisma.bookAnalysisSourceCache.findMany,
    upsert: prisma.bookAnalysisSourceCache.upsert,
  };
  const promptRunner = require("../dist/prompting/core/promptRunner.js");
  const originalRun = promptRunner.runStructuredPrompt;

  const store = new Map();
  const keyOf = (k) => `${k.documentVersionId}|${k.sourceScopeKey}|${k.provider}|${k.model}|${k.temperature}|${k.notesMaxTokens}|${k.segmentVersion}`;
  prisma.bookAnalysisSourceCache.findUnique = async ({ where }) => {
    const k = where.documentVersionId_sourceScopeKey_provider_model_temperature_notesMaxTokens_segmentVersion;
    return store.get(keyOf(k)) ?? null;
  };
  prisma.bookAnalysisSourceCache.findMany = async ({ where }) => {
    const keys = where.sourceScopeKey?.in ?? [];
    return keys
      .map((scopeKey) => store.get(keyOf({ ...where, sourceScopeKey: scopeKey })))
      .filter(Boolean);
  };
  prisma.bookAnalysisSourceCache.upsert = async ({ where, create, update }) => {
    const k = where.documentVersionId_sourceScopeKey_provider_model_temperature_notesMaxTokens_segmentVersion;
    const idKey = keyOf(k);
    const existing = store.get(idKey);
    const row = existing ? { ...existing, ...update } : { id: `row-${store.size + 1}`, ...create };
    store.set(idKey, row);
    return row;
  };

  // Build 4 distinct chapters (> 1 leaf)
  const content = [1, 2, 3, 4]
    .map((n) => `第${n}章 试探${n}\n${`第${n}章正文内容推进核心冲突与人物动机。`.repeat(15)}`)
    .join("\n\n");

  const calledLabels = [];
  let failOnLabel = "第3章 试探3";
  promptRunner.runStructuredPrompt = async ({ promptInput }) => {
    calledLabels.push(promptInput.segmentLabel);
    if (promptInput.segmentLabel === failOnLabel) {
      throw new Error("simulated timeout on leaf 3");
    }
    return {
      output: {
        summary: `摘要：${promptInput.segmentLabel}`,
        plotPoints: [`推进：${promptInput.segmentLabel}`],
        timelineEvents: [],
        characters: ["林秋"],
        worldbuilding: [],
        themes: [],
        styleTechniques: ["悬念钩子"],
        marketHighlights: ["冲突反转"],
        readerSignals: [],
        weaknessSignals: [],
        evidence: [{ label: "摘录", excerpt: `${promptInput.segmentLabel}正文` }],
      },
      meta: { tokenUsage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 } },
    };
  };

  const service = new BookAnalysisSourceCacheService();
  try {
    // First run fails on leaf 3: MUST throw (no degraded 120-char fake success), MUST NOT write scope cache.
    await assert.rejects(
      () => service.getOrBuildSourceNotes({
        documentVersionId: "ver-resume",
        content,
        provider: "deepseek",
        model: "deepseek-chat",
        temperature: 0.3,
      }),
      /simulated timeout on leaf 3/,
    );
    const cachedLeafKeysBeforeResume = [...store.keys()].filter((k) => k.includes("|v3/leaf/"));
    assert.ok(cachedLeafKeysBeforeResume.length >= 2, "succeeded leaves before failure must already be cached");
    assert.equal([...store.keys()].some((k) => k.includes("|full|")), false, "incomplete scope must NOT be cached");

    // Resume after transient failure resolves: cached leaves MUST NOT be recomputed!
    const callsBeforeResume = calledLabels.length;
    failOnLabel = null;
    const resumed = await service.getOrBuildSourceNotes({
      documentVersionId: "ver-resume",
      content,
      provider: "deepseek",
      model: "deepseek-chat",
      temperature: 0.3,
    });
    assert.equal(resumed.cacheHit, false);
    assert.equal(resumed.notes.length, 4);
    const callsDuringResume = calledLabels.slice(callsBeforeResume);
    assert.ok(
      callsDuringResume.length < 4,
      `resume should skip cached leaves, got ${callsDuringResume.length} calls: ${callsDuringResume.join(", ")}`,
    );
    assert.ok(callsDuringResume.includes("第3章 试探3"));

    // Subsequent call hits completed scope cache with 0 LLM calls.
    const callsBeforeHit = calledLabels.length;
    const hit = await service.getOrBuildSourceNotes({
      documentVersionId: "ver-resume",
      content,
      provider: "deepseek",
      model: "deepseek-chat",
      temperature: 0.3,
    });
    assert.equal(hit.cacheHit, true);
    assert.equal(calledLabels.length, callsBeforeHit);
  } finally {
    prisma.bookAnalysisSourceCache.findUnique = original.findUnique;
    prisma.bookAnalysisSourceCache.findMany = original.findMany;
    prisma.bookAnalysisSourceCache.upsert = original.upsert;
    promptRunner.runStructuredPrompt = originalRun;
  }
});

test("rollupNotesToBudget strictly shrinks multi-depth tree notes and preserves Ch. 1-30 opening + dimension evidence", async () => {
  const original = {
    findUnique: prisma.bookAnalysisSourceCache.findUnique,
    findMany: prisma.bookAnalysisSourceCache.findMany,
    upsert: prisma.bookAnalysisSourceCache.upsert,
  };
  const promptRunner = require("../dist/prompting/core/promptRunner.js");
  const originalRun = promptRunner.runStructuredPrompt;

  const store = new Map();
  const keyOf = (k) => `${k.documentVersionId}|${k.sourceScopeKey}|${k.provider}|${k.model}|${k.temperature}|${k.notesMaxTokens}|${k.segmentVersion}`;
  prisma.bookAnalysisSourceCache.findUnique = async ({ where }) => {
    const k = where.documentVersionId_sourceScopeKey_provider_model_temperature_notesMaxTokens_segmentVersion;
    return store.get(keyOf(k)) ?? null;
  };
  prisma.bookAnalysisSourceCache.findMany = async ({ where }) => {
    const keys = where.sourceScopeKey?.in ?? [];
    return keys.map((scopeKey) => store.get(keyOf({ ...where, sourceScopeKey: scopeKey }))).filter(Boolean);
  };
  prisma.bookAnalysisSourceCache.upsert = async ({ where, create, update }) => {
    const k = where.documentVersionId_sourceScopeKey_provider_model_temperature_notesMaxTokens_segmentVersion;
    const idKey = keyOf(k);
    const row = store.has(idKey) ? { ...store.get(idKey), ...update } : { id: `r-${store.size + 1}`, ...create };
    store.set(idKey, row);
    return row;
  };

  let rollupCallCount = 0;
  promptRunner.runStructuredPrompt = async ({ asset, promptInput }) => {
    assert.equal(asset.id, "bookAnalysis.source.rollup");
    rollupCallCount += 1;
    // Deliberately return verbose output to verify strict shrinkage compaction guard!
    return {
      output: {
        summary: `归并摘要(${promptInput.rangeLabel})：${"高密度剧情推进与冲突升级。".repeat(30)}`,
        plotPoints: ["阶段一突破", "阶段二反转", "阶段三高潮"],
        timelineEvents: ["节点推进"],
        characters: ["主角成长"],
        worldbuilding: ["宗门禁制规则"],
        themes: ["求生与反杀"],
        styleTechniques: ["章尾强悬念"],
        marketHighlights: ["越级打脸"],
        readerSignals: ["快节奏爽感"],
        weaknessSignals: [],
        evidence: [{ label: "阶段高光", excerpt: "关键反杀原文", sourceLabel: promptInput.rangeLabel }],
      },
      meta: { tokenUsage: { promptTokens: 400, completionTokens: 200, totalTokens: 600 } },
    };
  };

  // Create 24 heavy leaf notes (~24 * 450 tokens = ~10,800 tokens, triggering multi-depth rollup under 4,500 budget)
  const leafNodes = Array.from({ length: 24 }, (_, idx) => ({
    note: {
      sourceLabel: `第${idx * 5 + 1}章 ~ 第${idx * 5 + 5}章`,
      summary: `第${idx + 1}阶段摘要：主角在禁区边境破解旧案并遭遇多方势力阻击。`.repeat(6),
      plotPoints: [`第${idx + 1}阶段冲突升级`, `第${idx + 1}阶段反杀反转`],
      timelineEvents: [`时间节点 ${idx + 1}`],
      characters: [`角色 ${idx + 1} 立场反转`],
      worldbuilding: idx === 18 ? ["高浓度世界规则：灵脉税契体系", "九洲监察院律法", "禁区通行令"] : [],
      themes: ["信任与背叛"],
      styleTechniques: ["短句压迫感"],
      marketHighlights: ["开篇强钩子"],
      readerSignals: ["智斗爽点"],
      weaknessSignals: [],
      evidence: [{ label: `证据${idx + 1}`, excerpt: `第${idx + 1}段关键原文摘录`, sourceLabel: `第${idx * 5 + 1}章 ~ 第${idx * 5 + 5}章` }],
    },
    digest: `digest-${idx + 1}`,
    leafCount: 1,
    isOpeningWindow: idx < 6, // Chapters 1-30
  }));

  const cacheIdentity = {
    documentVersionId: "ver-rollup",
    provider: "deepseek",
    model: "deepseek-chat",
    temperature: 0.3,
    notesMaxTokens: 0,
    segmentVersion: 3,
  };
  const nodeCacheStore = new BookAnalysisNodeCacheStore();

  try {
    const initialTokens = estimateSourceNotesTotalTokens(leafNodes.map((n) => n.note));
    const rolled = await rollupNotesToBudget({
      leafNodes,
      cacheIdentity,
      nodeCacheStore,
      provider: "deepseek",
      model: "deepseek-chat",
      temperature: 0.3,
      maxInputTokens: 6_000, // forces rollup target ~1,800 tokens
    });

    assert.ok(rolled.rollupDepth >= 1, "expected at least 1 rollup depth");
    assert.ok(rolled.topNotes.length < leafNodes.length, "topNotes must strictly shrink node count");
    const finalTokens = estimateSourceNotesTotalTokens(rolled.topNotes);
    assert.ok(finalTokens < initialTokens, `expected token reduction ${finalTokens} < ${initialTokens}`);
    assert.equal(rolled.openingNotes.length, 6, "absolute Ch. 1-30 fine-grained opening notes must be preserved");
    assert.ok([...store.keys()].some((k) => k.includes("|v3/rollup/d1/")), "rollup nodes must persist in cache");

    // Re-running rollup with same leaves hits cached rollup nodes with ZERO additional LLM calls!
    const callsAfterFirst = rollupCallCount;
    const secondRollup = await rollupNotesToBudget({
      leafNodes,
      cacheIdentity,
      nodeCacheStore,
      provider: "deepseek",
      model: "deepseek-chat",
      temperature: 0.3,
      maxInputTokens: 6_000,
    });
    assert.equal(rollupCallCount, callsAfterFirst, "cached rollup nodes must be reused without LLM calls");
    assert.equal(secondRollup.topNotes.length, rolled.topNotes.length);

    // Section evidence selection includes opening fine-grained notes when coversOpeningChapters=true,
    // and selects high-signal L0 leaf evidence for worldbuilding!
    const worldNotes = selectSectionNotesWithTreeEvidence({
      sectionKey: "worldbuilding",
      topNotes: rolled.topNotes,
      openingNotes: rolled.openingNotes,
      leafNotes: rolled.leafNotes,
      coversOpeningChapters: true,
      provider: "deepseek",
      model: "deepseek-chat",
    });
    assert.ok(
      worldNotes.some((n) => n.sourceLabel.includes("第91章 ~ 第95章")),
      "dimension-selected L0 leaf with rich worldbuilding signals must be included",
    );

    const overviewWithOpening = selectSectionNotesWithTreeEvidence({
      sectionKey: "overview",
      topNotes: rolled.topNotes,
      openingNotes: rolled.openingNotes,
      leafNotes: rolled.leafNotes,
      coversOpeningChapters: true,
      provider: "deepseek",
      model: "deepseek-chat",
    });
    assert.ok(overviewWithOpening.some((n) => n.sourceLabel.startsWith("[黄金开篇细粒度]")));

    const overviewWithoutOpening = selectSectionNotesWithTreeEvidence({
      sectionKey: "overview",
      topNotes: rolled.topNotes,
      openingNotes: rolled.openingNotes,
      leafNotes: rolled.leafNotes,
      coversOpeningChapters: false,
      provider: "deepseek",
      model: "deepseek-chat",
    });
    assert.equal(
      overviewWithoutOpening.some((n) => n.sourceLabel.startsWith("[黄金开篇细粒度]")),
      false,
      "Ch. 51-80 scope MUST NOT inject opening Ch. 1-30 labels",
    );
  } finally {
    prisma.bookAnalysisSourceCache.findUnique = original.findUnique;
    prisma.bookAnalysisSourceCache.findMany = original.findMany;
    prisma.bookAnalysisSourceCache.upsert = original.upsert;
    promptRunner.runStructuredPrompt = originalRun;
  }
});
