const test = require("node:test");
const assert = require("node:assert/strict");
const { prisma } = require("../dist/db/prisma.js");
const { BookAnalysisSourceCacheService } = require("../dist/services/bookAnalysis/caching/bookAnalysis.cache.js");
const {
  BookAnalysisBudgetExceededError,
  BookAnalysisBudgetGuard,
} = require("../dist/services/bookAnalysis/caching/bookAnalysis.budget.js");
const {
  buildBoundedLeafSegments,
  DEFAULT_MAX_LEAF_CHARS,
  resolveEffectiveLeafCharBudget,
} = require("../dist/services/bookAnalysis/tree/leafSegmentation.js");
const {
  BOOK_ANALYSIS_PRESETS,
} = require("@novelfoundry/shared/types/bookAnalysis");
const { BookAnalysisPreflightService } = require("../dist/services/bookAnalysis/preflight/bookAnalysisPreflightService.js");
const { generateIsolatedReferenceBrief } = require("../dist/modules/novel/creation-studio/reference-start/application/referenceBriefPipeline.js");
const {
  approvedBriefFingerprint,
  assertReferenceConfirmation,
} = require("../dist/modules/novel/creation-studio/reference-start/domain/referenceStartContract.js");
const {
  buildOriginalDirectorContext,
} = require("../dist/modules/novel/creation-studio/reference-start/domain/referenceDirectorHandoff.js");
const {
  normalizeReferenceCraftBlueprint,
  validateReferenceCraftIsolation,
} = require("../dist/modules/novel/creation-studio/reference-start/domain/referenceCraftGuard.js");
const { readReferenceSource } = require("../dist/modules/novel/creation-studio/reference-start/infrastructure/referenceSourceReader.js");

function buildThreeMillionCharBookWithToc() {
  const para = "夜风掠过青石长街，沈砚推开卷宗柜门，发现旧案线索与九洲税契暗流交错，危机步步逼近。\n";
  // ~43 chars * 235 = ~10,105 chars per chapter -> 300 chapters = ~3.03M chars
  const chapterBody = para.repeat(245);
  const parts = [];
  for (let i = 1; i <= 300; i += 1) {
    parts.push(`第${i}章 风雪卷宗${i}\n${chapterBody}`);
  }
  return parts.join("\n\n");
}

function buildThreeMillionCharBookWithoutToc() {
  const para = "长夜无声，雾气笼罩码头旧仓，暗流涌动之间众人彼此试探，局势在一触即发中骤然反转。\n\n";
  return para.repeat(72_000);
}

function createInMemorySourceCacheMock() {
  const store = new Map();
  const keyOf = (k) =>
    `${k.documentVersionId}|${k.sourceScopeKey}|${k.provider}|${k.model}|${k.temperature}|${k.notesMaxTokens}|${k.segmentVersion}`;
  return {
    store,
    install() {
      const original = {
        findUnique: prisma.bookAnalysisSourceCache.findUnique,
        findMany: prisma.bookAnalysisSourceCache.findMany,
        upsert: prisma.bookAnalysisSourceCache.upsert,
      };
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
      return () => {
        prisma.bookAnalysisSourceCache.findUnique = original.findUnique;
        prisma.bookAnalysisSourceCache.findMany = original.findMany;
        prisma.bookAnalysisSourceCache.upsert = original.upsert;
      };
    },
  };
}

test("Phase 2 P4 Stress: 3M-char texts (with TOC, without TOC, 200K mega-chapter) stay strictly bounded", () => {
  const withToc = buildThreeMillionCharBookWithToc();
  assert.ok(withToc.length >= 3_000_000, `expected >= 3M chars, got ${withToc.length}`);
  const tocLeaves = buildBoundedLeafSegments(withToc, { provider: "deepseek", model: "deepseek-chat" });
  assert.ok(tocLeaves.length >= 250, `expected >= 250 leaves, got ${tocLeaves.length}`);
  assert.ok(tocLeaves.every((leaf) => leaf.content.length <= DEFAULT_MAX_LEAF_CHARS));
  assert.equal(tocLeaves.filter((leaf) => leaf.isOpeningWindow).length, 30);

  const withoutToc = buildThreeMillionCharBookWithoutToc();
  assert.ok(withoutToc.length >= 3_000_000, `expected >= 3M chars without TOC, got ${withoutToc.length}`);
  const noTocLeaves = buildBoundedLeafSegments(withoutToc, { provider: "deepseek", model: "deepseek-chat" });
  assert.ok(noTocLeaves.length >= 210);
  assert.ok(noTocLeaves.every((leaf) => leaf.content.length <= DEFAULT_MAX_LEAF_CHARS));
  assert.ok(noTocLeaves[1].overlapPrefixChars > 0);

  const megaChapter = `第一章 巨型单章\n${"人物在极端高压下连续反转并埋下长线伏笔。\n\n".repeat(9_500)}`;
  assert.ok(megaChapter.length >= 200_000);
  const cap8k = resolveEffectiveLeafCharBudget({ provider: "kimi", model: "moonshot-v1-8k" });
  const megaLeaves8k = buildBoundedLeafSegments(megaChapter, { provider: "kimi", model: "moonshot-v1-8k" });
  assert.ok(megaLeaves8k.length >= 40);
  assert.ok(megaLeaves8k.every((leaf) => leaf.content.length <= cap8k));
});

test("Phase 2 P4 Resume: interrupting at leaf #200 reuses all 199 cached leaves on resume with 0 duplicate calls", async () => {
  const cacheMock = createInMemorySourceCacheMock();
  const restoreCache = cacheMock.install();
  const promptRunner = require("../dist/prompting/core/promptRunner.js");
  const originalRun = promptRunner.runStructuredPrompt;
  const originalConcurrency = process.env.BOOK_ANALYSIS_NOTES_CONCURRENCY;
  process.env.BOOK_ANALYSIS_NOTES_CONCURRENCY = "1"; // deterministic ordering for leaf #200 check

  // Build 210 chapters (~10K chars each = ~2.1M chars -> 210 distinct leaves)
  const body = "沈砚查验旧案账册，揭开北城商行暗线与官府交易。\n".repeat(420);
  const chapters = [];
  for (let i = 1; i <= 210; i += 1) {
    chapters.push(`第${i}章 暗线${i}\n${body}`);
  }
  const bookText = chapters.join("\n\n");

  const leafCallLabels = [];
  let rollupCalls = 0;
  let shouldFailAt200 = true;

  promptRunner.runStructuredPrompt = async ({ asset, promptInput }) => {
    if (asset.id === "bookAnalysis.source.note") {
      leafCallLabels.push(promptInput.segmentLabel);
      if (shouldFailAt200 && leafCallLabels.length === 200) {
        throw new Error("simulated crash at leaf #200");
      }
      return {
        output: {
          summary: `叶摘要：${promptInput.segmentLabel}`,
          plotPoints: [`冲突：${promptInput.segmentLabel}`],
          timelineEvents: [],
          characters: ["沈砚"],
          worldbuilding: ["北城商行"],
          themes: ["追查真相"],
          styleTechniques: ["悬念推进"],
          marketHighlights: ["层层反转"],
          readerSignals: ["智斗"],
          weaknessSignals: [],
          evidence: [{ label: "线索", excerpt: `${promptInput.segmentLabel}线索`, sourceLabel: promptInput.segmentLabel }],
        },
        meta: { tokenUsage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 } },
      };
    }
    if (asset.id === "bookAnalysis.source.rollup") {
      rollupCalls += 1;
      return {
        output: {
          summary: `归并L${promptInput.depth}：${promptInput.rangeLabel}`,
          plotPoints: ["阶段推进"],
          timelineEvents: [],
          characters: ["沈砚"],
          worldbuilding: ["商行暗线"],
          themes: ["真相"],
          styleTechniques: ["强钩子"],
          marketHighlights: ["大反转"],
          readerSignals: [],
          weaknessSignals: [],
          evidence: [{ label: "高光", excerpt: "阶段高光摘录", sourceLabel: promptInput.rangeLabel }],
        },
        meta: { tokenUsage: { promptTokens: 200, completionTokens: 80, totalTokens: 280 } },
      };
    }
    throw new Error(`Unexpected asset: ${asset.id}`);
  };

  const service = new BookAnalysisSourceCacheService();
  try {
    // First run crashes right on leaf #200 -> 199 leaves cached, 0 scope cache written.
    await assert.rejects(
      () => service.getOrBuildSourceNotes({
        documentVersionId: "ver-210",
        content: bookText,
        provider: "deepseek",
        model: "deepseek-chat",
        temperature: 0.3,
      }),
      /simulated crash at leaf #200/,
    );
    const cachedLeaves = [...cacheMock.store.keys()].filter((key) => key.includes("|v3/leaf/"));
    assert.equal(cachedLeaves.length, 199, "exact 199 leaves before leaf #200 must be persisted");
    assert.equal([...cacheMock.store.keys()].some((key) => key.includes("|full|")), false);

    // Resume: MUST execute ONLY remaining 11 leaves (200..210), ZERO duplicate calls for 1..199!
    shouldFailAt200 = false;
    const callsBeforeResume = leafCallLabels.length;
    const resumed = await service.getOrBuildSourceNotes({
      documentVersionId: "ver-210",
      content: bookText,
      provider: "deepseek",
      model: "deepseek-chat",
      temperature: 0.3,
    });
    const resumeLeafCalls = leafCallLabels.slice(callsBeforeResume);
    assert.equal(
      resumeLeafCalls.length,
      11,
      `expected exactly 11 remaining leaf calls on resume (leaves 200..210), got ${resumeLeafCalls.length}`,
    );
    assert.equal(resumed.segmentCount, 210);
    assert.ok(resumed.rollupDepth >= 1, "210 leaves must trigger recursive rollup");
    assert.ok(rollupCalls >= 1);
    assert.equal(resumed.openingNotes.length, 30, "Ch. 1-30 opening leaf notes must remain preserved");
  } finally {
    restoreCache();
    promptRunner.runStructuredPrompt = originalRun;
    if (originalConcurrency === undefined) {
      delete process.env.BOOK_ANALYSIS_NOTES_CONCURRENCY;
    } else {
      process.env.BOOK_ANALYSIS_NOTES_CONCURRENCY = originalConcurrency;
    }
  }
});

test("Phase 2 P4 Budget Halt: all-or-nothing budget stops before launch and preserves cached leaves for budget resume", async () => {
  const cacheMock = createInMemorySourceCacheMock();
  const restoreCache = cacheMock.install();
  const promptRunner = require("../dist/prompting/core/promptRunner.js");
  const originalRun = promptRunner.runStructuredPrompt;
  const originalAnalysis = {
    findUnique: prisma.bookAnalysis.findUnique,
    updateMany: prisma.bookAnalysis.updateMany,
    update: prisma.bookAnalysis.update,
  };
  const originalConcurrency = process.env.BOOK_ANALYSIS_NOTES_CONCURRENCY;
  process.env.BOOK_ANALYSIS_NOTES_CONCURRENCY = "1";

  let usedTokens = 0;
  let budgetTokens = 2_800; // allows 1 small leaf (~1,600 estimate) and halts before leaf #2!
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

  let llmCalls = 0;
  promptRunner.runStructuredPrompt = async ({ promptInput }) => {
    llmCalls += 1;
    return {
      output: {
        summary: `预算测试摘要：${promptInput.segmentLabel}`,
        plotPoints: ["冲突"],
        timelineEvents: [],
        characters: [],
        worldbuilding: [],
        themes: [],
        styleTechniques: [],
        marketHighlights: [],
        readerSignals: [],
        weaknessSignals: [],
        evidence: [],
      },
      // Provider omits usage -> budget guard must retain conservative charge!
      meta: { tokenUsage: null },
    };
  };

  const content = [1, 2, 3].map((n) => `第${n}章 预算章${n}\n${"测试正文内容。".repeat(40)}`).join("\n\n");
  const service = new BookAnalysisSourceCacheService();

  try {
    const guard1 = new BookAnalysisBudgetGuard("analysis-budget-halt");
    await assert.rejects(
      () => service.getOrBuildSourceNotes({
        analysisId: "analysis-budget-halt",
        documentVersionId: "ver-budget",
        content,
        provider: "deepseek",
        model: "deepseek-chat",
        temperature: 0.3,
        budgetGuard: guard1,
      }),
      (err) => err instanceof BookAnalysisBudgetExceededError,
    );
    assert.equal(llmCalls, 1, "must halt before launching leaf #2 when remaining budget < leaf #2 estimate");
    assert.ok(usedTokens > 0, "conservative fallback charge must be persisted when provider omits tokenUsage");

    // Raise budget and resume -> leaf #1 is cached, only leaves #2 and #3 run!
    budgetTokens = 50_000;
    const guard2 = new BookAnalysisBudgetGuard("analysis-budget-halt");
    const completed = await service.getOrBuildSourceNotes({
      analysisId: "analysis-budget-halt",
      documentVersionId: "ver-budget",
      content,
      provider: "deepseek",
      model: "deepseek-chat",
      temperature: 0.3,
      budgetGuard: guard2,
    });
    assert.equal(completed.notes.length, 3);
    assert.equal(llmCalls, 3, "total LLM calls across halted + resumed run must be 3 (0 duplicate calls)");
  } finally {
    restoreCache();
    promptRunner.runStructuredPrompt = originalRun;
    prisma.bookAnalysis.findUnique = originalAnalysis.findUnique;
    prisma.bookAnalysis.updateMany = originalAnalysis.updateMany;
    prisma.bookAnalysis.update = originalAnalysis.update;
    if (originalConcurrency === undefined) {
      delete process.env.BOOK_ANALYSIS_NOTES_CONCURRENCY;
    } else {
      process.env.BOOK_ANALYSIS_NOTES_CONCURRENCY = originalConcurrency;
    }
  }
});

test("Phase 2 P4 Zero-LLM Preflight: estimates 3M-char book with zero LLM calls and recommends golden opening", async () => {
  const originalDocFindUnique = prisma.knowledgeDocument.findUnique;
  const originalChapterFindMany = prisma.documentChapter.findMany;
  const promptRunner = require("../dist/prompting/core/promptRunner.js");
  const originalRun = promptRunner.runStructuredPrompt;

  const threeMillionBook = buildThreeMillionCharBookWithToc();
  prisma.knowledgeDocument.findUnique = async () => ({
    id: "doc-3m",
    title: "三百万字样本书",
    activeVersionId: "ver-3m",
    versions: [{ id: "ver-3m", versionNumber: 1, content: threeMillionBook }],
  });
  prisma.documentChapter.findMany = async () => []; // force rule-only detection (NO LLM!)
  promptRunner.runStructuredPrompt = async () => {
    throw new Error("Preflight MUST NEVER invoke LLM!");
  };

  const preflight = new BookAnalysisPreflightService();
  try {
    const result = await preflight.inspect({
      documentId: "doc-3m",
      provider: "deepseek",
      model: "deepseek-chat",
    });

    assert.equal(result.chapterDetectionMode, "rule");
    assert.equal(result.detectedChapterCount, 300);
    assert.equal(result.recommendedPresetId, "golden_opening");

    const golden = result.presets.find((p) => p.id === "golden_opening");
    const full = result.presets.find((p) => p.id === "standard_full");
    assert.ok(golden && golden.recommended === true);
    assert.deepEqual(golden.sourceRange, { startChapterIndex: 0, endChapterIndex: 29 });
    assert.ok(golden.estimate.leafCount < full.estimate.leafCount);
    assert.ok(full.estimate.leafCount >= 250);
    assert.ok(full.estimate.estimatedRollupDepth >= 2);
    assert.ok(full.estimate.recommendedBudgetTokens > golden.estimate.recommendedBudgetTokens);

    // Custom mid-book range Ch. 51-80 marks coversOpeningChapters = false
    const midRange = await preflight.inspect({
      documentId: "doc-3m",
      sourceRange: { startChapterIndex: 50, endChapterIndex: 79 },
    });
    assert.equal(midRange.selectedEstimate.coversOpeningChapters, false);

    // P1-12: All presets align sectionKeys with BOOK_ANALYSIS_PRESETS
    for (const preset of result.presets) {
      const presetSpec = BOOK_ANALYSIS_PRESETS.find((item) => item.key === preset.presetKey);
      assert.ok(presetSpec, `missing BOOK_ANALYSIS_PRESETS entry for ${preset.presetKey}`);
      assert.deepEqual(
        preset.enabledSectionKeys,
        [...presetSpec.sectionKeys],
        `preset ${preset.id} must match BOOK_ANALYSIS_PRESETS.${preset.presetKey}`,
      );
    }

    // P1-12: Headingless 1M-char book MUST NOT emit unexecutable golden_opening with sourceRange: null
    const headinglessBook = buildThreeMillionCharBookWithoutToc().slice(0, 1_000_000);
    prisma.knowledgeDocument.findUnique = async () => ({
      id: "doc-no-toc",
      title: "百万字无目录书",
      activeVersionId: "ver-no-toc",
      versions: [{ id: "ver-no-toc", versionNumber: 1, content: headinglessBook }],
    });
    const noTocResult = await preflight.inspect({
      documentId: "doc-no-toc",
      provider: "deepseek",
      model: "deepseek-chat",
    });
    assert.equal(noTocResult.detectedChapterCount, 0);
    assert.equal(noTocResult.presets.some((p) => p.id === "golden_opening"), false);
    assert.equal(noTocResult.recommendedPresetId, "quick_full");
    const quickFull = noTocResult.presets.find((p) => p.id === "quick_full");
    assert.ok(quickFull && quickFull.estimate.scopeChars === headinglessBook.length);
  } finally {
    prisma.knowledgeDocument.findUnique = originalDocFindUnique;
    prisma.documentChapter.findMany = originalChapterFindMany;
    promptRunner.runStructuredPrompt = originalRun;
  }
});

test("Phase 2 P3-P4 Blueprint: Ch. 51-80 forces opening fields unknown, Layer 2 blocks proper nouns & verbatim overlap, and handoff is allowlisted", async () => {
  // 1. Mid-book coverage (Ch. 51-80) forces opening metrics to "unknown"
  const midBlueprint = normalizeReferenceCraftBlueprint({
    opening: { hookPattern: "伪造的黄金三章钩子", firstRewardByChapter: 3 },
    rhythm: {
      chapter10RewardCount: 4,
      chapter30MajorReversalCount: 2,
      escalationCadence: "每 5 章完成一次局势反杀升级",
      endingHookPattern: "章尾抛新疑点与倒计时危机",
    },
  }, {
    coversOpeningChapters: false,
    analyzedChapterRange: "第 51-80 章",
  });
  assert.equal(midBlueprint.opening.hookPattern, "unknown");
  assert.equal(midBlueprint.opening.firstRewardByChapter, "unknown");
  assert.equal(midBlueprint.rhythm.chapter10RewardCount, "unknown");
  assert.equal(midBlueprint.rhythm.chapter30MajorReversalCount, "unknown");
  assert.equal(midBlueprint.rhythm.escalationCadence, "每 5 章完成一次局势反杀升级");
  assert.equal(midBlueprint.coverage.coversOpeningChapters, false);

  // 2. readReferenceSource records coverage & range inside fingerprint
  const mockDb = {
    bookAnalysis: {
      findUnique: async () => ({
        id: "an-mid",
        title: "苍穹旧录 v1（第 51-80 章）",
        status: "succeeded",
        documentVersionId: "v1",
        sourceStartChapterIndex: 50,
        sourceEndChapterIndex: 79,
        sourceStartOffset: 150_000,
        sourceEndOffset: 240_000,
        sourceScopeLabel: "第 51-80 章",
        sections: [{
          sectionKey: "plot_structure",
          status: "succeeded",
          editedContent: "主角在《九曜玄城》夺回秘印并触发长达十章的宗门内斗反杀链条。",
          structuredDataJson: null,
          aiContent: null,
          evidenceJson: '[{"label":"反转","excerpt":"夺回秘印"}]',
        }],
        characters: [{ name: "叶玄尘" }],
      }),
    },
  };
  const sourceSnapshot = await readReferenceSource({ analysisId: "an-mid", sectionKeys: ["plot_structure"] }, mockDb);
  assert.equal(sourceSnapshot.coverage.coversOpeningChapters, false);
  assert.equal(sourceSnapshot.coverage.analyzedChapterRange, "第 51-80 章");
  assert.deepEqual(sourceSnapshot.knownEntityNames, ["叶玄尘"]);

  // 3. Layer 2 deterministic guard rejects proper noun leakage ("叶玄尘" / "九曜玄城") AND verbatim 16-char overlap
  const cleanDirection = {
    id: "dir-1",
    title: "雾港修船匠",
    premise: "年轻修船匠在港口老船坞修补残损木船，意外揭开货轮失踪真相。",
    coreExperience: "步步解谜与市井逆袭",
    protagonist: "冷静务实的港口修船学徒",
    centralConflict: "航运垄断势力封锁船坞与普通船工自救",
    endingPromise: "重开自由航线并守护老码头",
    styleKeywords: ["写实", "紧凑"],
    referenceDesign: {
      worldPremise: "近现代海雾弥漫的贸易港口。",
      openingHook: "一艘无人返航的渔船舱底藏着半张航图。",
      progressionLoop: "排查线索、改造工具、在海事对决中反制对手。",
      firstStagePromise: "帮师父保住船坞并找出首艘失踪货船下落。",
    },
  };
  const cleanBrief = {
    originalIdea: "围绕海港船坞修船匠追查失踪货船与反抗航运垄断的原创悬疑成长长篇。",
    interpretation: {
      understanding: "市井职业线与港口悬疑结合的原创长篇。",
      recommendedNarrativeForm: "long_novel",
      recommendedTargetWordCount: 300_000,
      confidence: 0.85,
      recommendationReason: "职业成长与悬疑反转易于连载。",
      recommendedWritingPlatform: "qidian_male",
      writingPlatformConfidence: 0.85,
      writingPlatformReason: "主线扎实适合长篇连载。",
      directions: [cleanDirection, { ...cleanDirection, id: "dir-2", title: "潮汐航海图" }],
    },
  };
  const cleanAbstract = {
    mechanisms: ["每次冲突升级都伴随可验证的线索回报。", "每阶段结尾留出新的危机倒计时。"],
    creativeConstraints: "写近现代港口修船工人的原创故事。",
    craftBlueprint: midBlueprint,
  };

  assert.equal(validateReferenceCraftIsolation(sourceSnapshot, cleanAbstract, cleanBrief).passed, true);

  // Leak known character name "叶玄尘" -> MUST fail Layer 2 even if semantic LLM reviewer says true!
  const leakyCharacterBrief = {
    ...cleanBrief,
    originalIdea: "围绕叶玄尘在港口船坞追查失踪货船的原创故事。",
  };
  const charCheck = validateReferenceCraftIsolation(sourceSnapshot, cleanAbstract, leakyCharacterBrief);
  assert.equal(charCheck.passed, false);
  assert.equal(charCheck.violations[0].layer, "proper_noun");

  // Leak bracketed entity "九曜玄城" -> MUST fail Layer 2!
  const leakyEntityAbstract = {
    ...cleanAbstract,
    mechanisms: ["参考九曜玄城里的多方博弈结构设计冲突升级。"],
  };
  assert.equal(validateReferenceCraftIsolation(sourceSnapshot, leakyEntityAbstract, cleanBrief).passed, false);

  // Leak verbatim 16-char contiguous text from section -> MUST fail Layer 2!
  const leakyOverlapBrief = {
    ...cleanBrief,
    originalIdea: "故事设计参考了夺回秘印并触发长达十章的宗门内斗反杀链条这一核心走向。",
  };
  const overlapCheck = validateReferenceCraftIsolation(sourceSnapshot, cleanAbstract, leakyOverlapBrief);
  assert.equal(overlapCheck.passed, false);
  assert.equal(overlapCheck.violations[0].layer, "text_overlap");

  // Pipeline rejects leaky brief even when semantic review port would return true!
  await assert.rejects(
    () => generateIsolatedReferenceBrief(sourceSnapshot, {
      stage: async () => {},
      abstract: async () => cleanAbstract,
      generate: async () => leakyCharacterBrief,
      review: async () => true,
    }),
    /过于接近/,
  );

  // Clean pipeline succeeds, normalizes craftBlueprint (forcing opening metrics unknown for Ch. 51-80),
  // binds hash into NovelIntentVersion confirmation, and director handoff leaks ZERO source entities.
  const pipelineResult = await generateIsolatedReferenceBrief(sourceSnapshot, {
    stage: async () => {},
    abstract: async () => ({
      ...cleanAbstract,
      craftBlueprint: {
        opening: { hookPattern: "不该保留的开篇", firstRewardByChapter: 2 },
        rhythm: {
          chapter10RewardCount: 3,
          chapter30MajorReversalCount: 2,
          escalationCadence: "每 5 章完成一次局势反杀升级",
          endingHookPattern: "章尾抛新疑点与倒计时危机",
        },
      },
    }),
    generate: async () => cleanBrief,
    review: async () => true,
  });
  assert.equal(pipelineResult.craftBlueprint.opening.hookPattern, "unknown");
  assert.equal(pipelineResult.craftBlueprint.rhythm.escalationCadence, "每 5 章完成一次局势反杀升级");

  const versionedInterpretation = {
    ...pipelineResult.brief.interpretation,
    referenceCraftBlueprint: pipelineResult.craftBlueprint,
  };
  const approvedHash = approvedBriefFingerprint(pipelineResult.brief.originalIdea, versionedInterpretation);
  const mutatedInterpretation = {
    ...versionedInterpretation,
    referenceCraftBlueprint: {
      ...pipelineResult.craftBlueprint,
      rhythm: { ...pipelineResult.craftBlueprint.rhythm, escalationCadence: "被篡改的节奏" },
    },
  };
  assert.throws(() => assertReferenceConfirmation({
    state: {
      schemaVersion: 1,
      request: { analysisId: "an-mid", sectionKeys: ["plot_structure"] },
      sourceTitle: sourceSnapshot.title,
      sourceFingerprint: sourceSnapshot.fingerprint,
      documentVersionId: "v1",
      attemptId: "a1",
      status: "ready",
      mechanisms: cleanAbstract.mechanisms,
      approvedIntentVersionId: "intent-1",
      approvedBriefHash: approvedHash,
    },
    intentId: "intent-1",
    idea: pipelineResult.brief.originalIdea,
    interpretation: mutatedInterpretation,
    sourceFingerprint: sourceSnapshot.fingerprint,
    confirmation: {
      idempotencyKey: "k1",
      directionId: "dir-1",
      narrativeForm: "long_novel",
      targetWordCount: 300_000,
      writingPlatform: "qidian_male",
      expectedIntentVersionId: "intent-1",
      expectedBriefHash: approvedHash,
    },
  }));

  const handoff = buildOriginalDirectorContext(
    pipelineResult.brief.originalIdea,
    cleanDirection,
    pipelineResult.craftBlueprint,
  );
  assert.deepEqual(
    Object.keys(handoff),
    ["idea", "title", "description", "first30ChapterPromise", "bookSellingPoint", "styleTone"],
  );
  assert.match(handoff.description, /每 5 章完成一次局势反杀升级/);
  assert.doesNotMatch(JSON.stringify(handoff), /叶玄尘|九曜玄城|苍穹旧录|an-mid|开篇节奏基准/);

  // P1-13 regressions:
  // (a) readReferenceSource strips chapter titles from analyzedChapterRange (numeric-only)
  const titledSource = await readReferenceSource({ analysisId: "an-titled", sectionKeys: ["plot_structure"] }, {
    bookAnalysis: {
      findUnique: async () => ({
        id: "an-titled",
        title: "参考书",
        status: "succeeded",
        documentVersionId: "v1",
        sourceStartChapterIndex: 0,
        sourceEndChapterIndex: 2,
        sourceStartOffset: 0,
        sourceEndOffset: 1000,
        sourceScopeLabel: "第1章 叶玄尘现身 ~ 第3章 血洗青云宗",
        sections: [{
          sectionKey: "plot_structure",
          status: "succeeded",
          editedContent: "前导字夺回秘印并触发长达十章的宗门内斗反杀链条后缀",
          structuredDataJson: null,
          aiContent: null,
          evidenceJson: null,
        }],
        characters: [{ name: "叶玄尘" }],
      }),
    },
  });
  assert.equal(titledSource.coverage.analyzedChapterRange, "第 1-3 章");
  assert.doesNotMatch(titledSource.coverage.analyzedChapterRange, /叶玄尘|青云宗/);

  // (b) Ch. 1-3 allows hookPattern/firstRewardByChapter (<=3), forces Ch. 10 & Ch. 30 counts "unknown"
  const ch1to3Blueprint = normalizeReferenceCraftBlueprint({
    opening: { hookPattern: "开篇三章强压迫反杀", firstRewardByChapter: 2 },
    rhythm: { chapter10RewardCount: 4, chapter30MajorReversalCount: 2, escalationCadence: "三章一小高潮", endingHookPattern: "章尾反转" },
  }, {
    coversOpeningChapters: true,
    analyzedChapterRange: "第 1-3 章",
    startChapterIndex: 0,
    endChapterIndex: 2,
  });
  assert.equal(ch1to3Blueprint.opening.hookPattern, "开篇三章强压迫反杀");
  assert.equal(ch1to3Blueprint.opening.firstRewardByChapter, 2);
  assert.equal(ch1to3Blueprint.rhythm.chapter10RewardCount, "unknown");
  assert.equal(ch1to3Blueprint.rhythm.chapter30MajorReversalCount, "unknown");

  // (c) Ch. 20-80 forces ALL opening metrics "unknown" even if coversOpeningChapters was passed as true
  const ch20to80Blueprint = normalizeReferenceCraftBlueprint({
    opening: { hookPattern: "伪造开篇", firstRewardByChapter: 3 },
    rhythm: { chapter10RewardCount: 3, chapter30MajorReversalCount: 2, escalationCadence: "阶段升级", endingHookPattern: "钩子" },
  }, {
    coversOpeningChapters: true,
    analyzedChapterRange: "第 20-80 章",
    startChapterIndex: 19,
    endChapterIndex: 79,
  });
  assert.equal(ch20to80Blueprint.opening.hookPattern, "unknown");
  assert.equal(ch20to80Blueprint.opening.firstRewardByChapter, "unknown");
  assert.equal(ch20to80Blueprint.rhythm.chapter10RewardCount, "unknown");
  assert.equal(ch20to80Blueprint.rhythm.chapter30MajorReversalCount, "unknown");

  // (d) 16-char overlap catches +1 offset shift cleanly (step=1 full-stride index)
  const shiftedOverlap = validateReferenceCraftIsolation(
    titledSource,
    cleanAbstract,
    { ...cleanBrief, originalIdea: "甲乙丙夺回秘印并触发长达十章的宗门内斗反杀链条丁戊" },
  );
  assert.equal(shiftedOverlap.passed, false);
  assert.equal(shiftedOverlap.violations[0].layer, "text_overlap");

  // (e) Layer 2A blocks leaky abstract BEFORE ports.generate() is ever invoked!
  let generateCalled = false;
  await assert.rejects(
    () => generateIsolatedReferenceBrief(titledSource, {
      stage: async () => {},
      abstract: async () => ({
        ...cleanAbstract,
        mechanisms: ["直接照搬叶玄尘的修炼路径"],
      }),
      generate: async () => {
        generateCalled = true;
        return cleanBrief;
      },
      review: async () => true,
    }),
    /过于接近/,
  );
  assert.equal(generateCalled, false, "leaky abstract must be rejected BEFORE invoking ports.generate");
});
