const test = require("node:test");
const assert = require("node:assert/strict");
const { HumanMessage } = require("@langchain/core/messages");

const { createAnthropicLLM } = require("../dist/llm/anthropicClient.js");
const { resolveProviderReasoningBehavior } = require("../dist/llm/reasoning.js");
const factory = require("../dist/llm/factory.js");
const { llmConnectivityService } = require("../dist/llm/connectivity.js");
const {
  buildAcceptancePromptRequest,
} = require("../dist/services/novel/runtime/acceptance/application/AcceptancePromptPreparation.js");
const {
  getChapterTitleCollisionIssue,
} = require("../dist/services/novel/volume/chapterTitleDiversity.js");
const promptRunner = require("../dist/prompting/core/promptRunner.js");
const {
  generateBeatChunkedChapterList,
} = require("../dist/services/novel/volume/volumeChapterListGeneration.js");
const {
  buildVolumeWorkspaceDocument,
} = require("../dist/services/novel/volume/volumeWorkspaceDocument.js");
const { prisma } = require("../dist/db/prisma.js");
const {
  BookAnalysisBudgetGuard,
  BookAnalysisBudgetExceededError,
} = require("../dist/services/bookAnalysis/caching/bookAnalysis.budget.js");
const {
  BookAnalysisGenerationService,
} = require("../dist/services/bookAnalysis/bookAnalysis.generation.js");

test("U1a: createAnthropicLLM forwards modelKwargs such as thinking disabled without overriding core fields", async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody = null;
  globalThis.fetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({ content: [{ type: "text", text: "ok" }] }),
    };
  };

  try {
    const llm = createAnthropicLLM({
      apiKey: "test-key",
      authMode: "x-api-key",
      model: "deepseek-reasoner",
      baseURL: "https://api.deepseek.com/anthropic",
      temperature: 0.2,
      maxTokens: 512,
      modelKwargs: { thinking: { type: "disabled" }, model: "evil-override" },
    });
    const res = await llm.invoke([new HumanMessage("hi")]);
    assert.equal(res.content, "ok");
    assert.deepEqual(capturedBody.thinking, { type: "disabled" });
    assert.equal(capturedBody.model, "deepseek-reasoner");
    assert.equal(capturedBody.max_tokens, 512);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("U1a: resolveProviderReasoningBehavior handles DeepSeek Responses/Anthropic and Gemini thinking-required models", () => {
  const dsResponsesOff = resolveProviderReasoningBehavior({
    provider: "deepseek",
    baseURL: "https://api.deepseek.com/v1",
    model: "deepseek-reasoner",
    reasoningEnabled: false,
    requestProtocol: "openai_responses",
  });
  assert.deepEqual(dsResponsesOff.modelKwargs, { reasoning: { effort: "none" } });

  const dsAnthropicOff = resolveProviderReasoningBehavior({
    provider: "deepseek",
    baseURL: "https://api.deepseek.com/anthropic",
    model: "deepseek-reasoner",
    reasoningEnabled: false,
    requestProtocol: "anthropic",
  });
  assert.deepEqual(dsAnthropicOff.modelKwargs, { thinking: { type: "disabled" } });

  const geminiMinThinking = resolveProviderReasoningBehavior({
    provider: "gemini",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-pro",
    reasoningEnabled: false,
    requestProtocol: "openai_compatible",
  });
  assert.equal(geminiMinThinking.reasoningEnabled, true);
  assert.equal(geminiMinThinking.reasoningEffort, "low");
  assert.deepEqual(geminiMinThinking.modelKwargs, { reasoning_effort: "low" });
});

test("U1b: plain connectivity gives thinking models headroom and thinking-off/minimum effort", async (t) => {
  const captured = [];
  t.mock.method(factory, "resolveLLMClientOptions", async (provider, options) => ({
    provider,
    model: options.model,
    baseURL: options.baseURL ?? "https://api.deepseek.com/v1",
    requestProtocol: options.requestProtocol ?? "openai_compatible",
  }));
  t.mock.method(factory, "getLLM", async (_provider, options) => {
    captured.push(options);
    return { invoke: async () => ({ content: "ok" }) };
  });

  const dsRes = await llmConnectivityService.testConnection({
    provider: "deepseek",
    model: "deepseek-reasoner",
    probeMode: "plain",
  });
  assert.equal(dsRes.ok, true);
  assert.equal(captured[0].reasoningEnabled, false);
  assert.equal(captured[0].maxTokens, 128);

  const geminiRes = await llmConnectivityService.testConnection({
    provider: "gemini",
    model: "gemini-2.5-pro",
    probeMode: "plain",
  });
  assert.equal(geminiRes.ok, true);
  assert.equal(captured[1].reasoningEffort, "low");
  assert.equal(captured[1].maxTokens, 256);
});

test("U1c: AcceptancePromptPreparation omits hardcoded maxTokens so route output limits apply", async () => {
  const req = await buildAcceptancePromptRequest({
    novelId: "novel-1",
    chapterId: "chapter-1",
    novelTitle: "测试书",
    chapterOrder: 1,
    chapterTitle: "第一章",
    content: "测试正文",
    contextPackage: {},
  });
  assert.equal(req.options.maxTokens, undefined);
});

test("U2: full_volume beat chunking propagates earlier beat titles and reports colliding chapter order", async (t) => {
  const collision = getChapterTitleCollisionIssue(
    [{ chapterOrder: 1, title: "暗巷惊变" }],
    ["破局初试", "暗巷惊变"],
    3,
  );
  assert.match(collision, /暗巷惊变/);
  assert.match(collision, /第 4 章/);
  assert.match(collision, /第 1 章/);

  const doc = buildVolumeWorkspaceDocument({
    novelId: "novel-u2",
    volumes: [
      {
        id: "vol-1",
        novelId: "novel-u2",
        sortOrder: 1,
        title: "第一卷",
        summary: "卷摘要",
        openingHook: "开卷钩子",
        mainPromise: "主承诺",
        primaryPressureSource: "压迫",
        coreSellingPoint: "卖点",
        escalationMode: "升级",
        protagonistChange: "变化",
        midVolumeRisk: "风险",
        climax: "高潮",
        payoffType: "兑现",
        nextVolumeHook: "下卷钩子",
        resetPoint: null,
        openPayoffs: [],
        status: "active",
        sourceVersionId: null,
        chapters: [],
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      },
    ],
    beatSheets: [
      {
        volumeId: "vol-1",
        volumeSortOrder: 1,
        status: "generated",
        beats: [
          { key: "b1", label: "开局", summary: "开局", chapterSpanHint: "1-2章", mustDeliver: ["开局"] },
          { key: "b2", label: "转折", summary: "转折", chapterSpanHint: "3-4章", mustDeliver: ["转折"] },
        ],
      },
    ],
  });

  const seenPrompts = [];
  t.mock.method(promptRunner, "runStructuredPrompt", async ({ asset, promptInput, contextBlocks }) => {
    const rendered = asset.render(promptInput, { blocks: contextBlocks ?? [] });
    const humanText = String(rendered[1].content);
    seenPrompts.push(humanText);
    if (seenPrompts.length === 1) {
      return {
        output: {
          beatKey: "open_hook",
          beatLabel: "开卷抓手",
          chapterCount: 2,
          chapters: [
            { beatKey: "open_hook", title: "雨夜暗账", summary: "主角主动设局试探管事，拿到半页密账。" },
            { beatKey: "open_hook", title: "断桥对峙", summary: "对手设伏反扑，主角反击夺回令牌。" },
          ],
        },
      };
    }
    // Verify postValidate rejects duplicate title from Beat 1 with chapter order!
    assert.throws(
      () => asset.postValidate({
        beatKey: "b2",
        beatLabel: "转折",
        chapterCount: 2,
        chapters: [
          { beatKey: "b2", title: "雨夜暗账", summary: "主角主动追查线索，局势逆转。" },
          { beatKey: "b2", title: "城门锁钥", summary: "主角果断决断夺回关键印信。" },
        ],
      }),
      /第 3 章.*第 1 章/,
    );
    return {
      output: {
        beatKey: "b2",
        beatLabel: "转折",
        chapterCount: 2,
        chapters: [
          { beatKey: "b2", title: "密信反杀", summary: "主角主动揭穿内鬼，反手借势破局。" },
          { beatKey: "b2", title: "城门锁钥", summary: "主角果断夺回印信并立下新规。" },
        ],
      },
    };
  });

  await generateBeatChunkedChapterList({
    document: doc,
    novel: { id: "novel-u2", title: "测试书", estimatedChapterCount: 4, characters: [] },
    workspace: { ...doc, novelId: "novel-u2" },
    storyMacroPlan: null,
    options: { targetVolumeId: "vol-1", generationMode: "full_volume" },
    notifyPhase: async () => {},
  });

  assert.equal(seenPrompts.length, 2);
  assert.match(seenPrompts[1], /第1章《雨夜暗账》/);
  assert.match(seenPrompts[1], /第2章《断桥对峙》/);
});

test("U3: BookAnalysisBudgetGuard reserves concurrent slots and prevents oversubscription", async () => {
  const origFind = prisma.bookAnalysis.findUnique;
  const origUpdateMany = prisma.bookAnalysis.updateMany;
  let usedTokens = 500;
  const budgetTokens = 2000;
  prisma.bookAnalysis.findUnique = async () => ({ budgetTokens, usedTokens });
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
  try {
    const guard = new BookAnalysisBudgetGuard("ba-1");
    const r1 = await guard.reserveBeforeSection(1500);
    assert.equal(r1, 1500);
    await assert.rejects(
      () => guard.reserveBeforeSection(1500),
      BookAnalysisBudgetExceededError,
    );
    await guard.releaseReservation(r1);
    const r2 = await guard.reserveBeforeSection(1000);
    assert.equal(r2, 1000);
  } finally {
    prisma.bookAnalysis.findUnique = origFind;
    prisma.bookAnalysis.updateMany = origUpdateMany;
  }
});

test("U3: BookAnalysisGenerationService skips already-succeeded sections on resume and fences late writes after archive", async () => {
  const origAnalysisFind = prisma.bookAnalysis.findUnique;
  const origAnalysisUpdate = prisma.bookAnalysis.update;
  const origAnalysisUpdateMany = prisma.bookAnalysis.updateMany;
  const origSectionUpdate = prisma.bookAnalysisSection.update;

  const generatedKeys = [];
  let analysisStatus = "failed";
  const writtenSectionKeys = [];

  prisma.bookAnalysis.findUnique = async ({ select }) => {
    if (select && select.budgetTokens) {
      return { budgetTokens: null, usedTokens: 0 };
    }
    if (select && select.status && Object.keys(select).length <= 2) {
      return { status: analysisStatus, cancelRequestedAt: null };
    }
    return {
      id: "ba-resume",
      documentVersionId: "ver-1",
      status: analysisStatus,
      progress: 0.5,
      summary: "已有总览",
      provider: "deepseek",
      model: "deepseek-chat",
      temperature: 0.3,
      maxTokens: 2000,
      cancelRequestedAt: null,
      userFocusInstruction: null,
      documentVersion: { id: "ver-1", content: "测试全书文本内容" },
      sections: [
        {
          sectionKey: "overview",
          title: "总览",
          sortOrder: 1,
          frozen: false,
          status: "succeeded",
          aiContent: "# 总览\n已完成的概览内容",
          editedContent: null,
          structuredDataJson: null,
          focusInstruction: null,
        },
        {
          sectionKey: "plot",
          title: "剧情结构",
          sortOrder: 2,
          frozen: false,
          status: "failed",
          aiContent: null,
          editedContent: null,
          structuredDataJson: null,
          focusInstruction: null,
        },
      ],
    };
  };
  prisma.bookAnalysis.update = async ({ data }) => {
    if (data.status) analysisStatus = data.status;
    return { budgetTokens: null, usedTokens: 200 };
  };
  prisma.bookAnalysis.updateMany = async () => ({ count: 1 });
  prisma.bookAnalysisSection.update = async ({ where, data }) => {
    if (data.status === "succeeded") {
      writtenSectionKeys.push(where.analysisId_sectionKey.sectionKey);
    }
    return {};
  };

  try {
    const service = new BookAnalysisGenerationService(
      { getOrBuildSourceNotes: async () => ({ notes: [{ chunkIndex: 0, text: "note" }] }) },
      {
        generateSection: async (sectionKey) => {
          generatedKeys.push(sectionKey);
          return {
            markdown: `生成小节 ${sectionKey}`,
            structuredData: null,
            normalizationWarnings: [],
            evidence: [],
            tokenUsage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 },
          };
        },
      },
      { listChaptersByVersion: async () => [] },
    );

    await service.runFullAnalysis("ba-resume");
    assert.deepEqual(generatedKeys, ["plot"]);
    assert.deepEqual(writtenSectionKeys, ["plot"]);
    assert.equal(analysisStatus, "succeeded");

    // Verify late archival blocks section writeback and preserves archived status
    analysisStatus = "queued";
    writtenSectionKeys.length = 0;
    const serviceArchivedMidRun = new BookAnalysisGenerationService(
      { getOrBuildSourceNotes: async () => ({ notes: [{ chunkIndex: 0, text: "note" }] }) },
      {
        generateSection: async (sectionKey) => {
          analysisStatus = "archived";
          return {
            markdown: `迟到小节 ${sectionKey}`,
            structuredData: null,
            normalizationWarnings: [],
            evidence: [],
            tokenUsage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
          };
        },
      },
      { listChaptersByVersion: async () => [] },
    );
    await serviceArchivedMidRun.runFullAnalysis("ba-resume");
    assert.deepEqual(writtenSectionKeys, []);
    assert.equal(analysisStatus, "archived");
  } finally {
    prisma.bookAnalysis.findUnique = origAnalysisFind;
    prisma.bookAnalysis.update = origAnalysisUpdate;
    prisma.bookAnalysis.updateMany = origAnalysisUpdateMany;
    prisma.bookAnalysisSection.update = origSectionUpdate;
  }
});
