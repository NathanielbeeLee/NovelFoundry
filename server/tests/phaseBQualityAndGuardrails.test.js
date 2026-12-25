const test = require("node:test");
const assert = require("node:assert/strict");

const {
  annotateParagraphsForSpanEdit,
  applyChapterPatchRepairPlan,
  stripSpanEditMarkers,
} = require("@novelfoundry/shared/types/chapterPatchRepair");
const {
  chapterWriteContextSchema,
} = require("@novelfoundry/shared/types/chapterRuntime");
const { prisma } = require("../dist/db/prisma.js");
const {
  buildAcceptancePromptRequest,
  prepareChapterAcceptance,
  resolveChapterAcceptanceReviewTier,
} = require("../dist/services/novel/runtime/acceptance/application/AcceptancePromptPreparation.js");
const {
  chapterArtifactDeltaPrompt,
} = require("../dist/prompting/prompts/novel/chapterArtifactDelta.prompts.js");
const {
  chapterPatchRepairPrompt,
} = require("../dist/prompting/prompts/novel/chapterPatchRepair.prompts.js");
const {
  computeAuthorManualEdits,
  loadRecentChapterAuthorEdits,
} = require("../dist/services/novel/runtime/context/authorEditsDiff.js");
const {
  buildChapterWriterContextBlocks,
} = require("../dist/prompting/prompts/novel/context/chapterContextBlocks.js");

test("N1: Acceptance review tiering defaults to light, supports deep, separates cache identity, and trims historical noise in light tier", async (t) => {
  const origApiKeyFind = prisma.aPIKey.findUnique;
  const origRouteFind = prisma.modelRouteConfig.findUnique;
  const origOpenAiKey = process.env.OPENAI_API_KEY;
  prisma.aPIKey.findUnique = async () => null;
  prisma.modelRouteConfig.findUnique = async () => null;
  process.env.OPENAI_API_KEY = "sk-test-phase-b-key";
  t.after(() => {
    prisma.aPIKey.findUnique = origApiKeyFind;
    prisma.modelRouteConfig.findUnique = origRouteFind;
    if (origOpenAiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = origOpenAiKey;
    }
  });

  const lightReq = await buildAcceptancePromptRequest({
    novelId: "n1",
    chapterId: "c1",
    novelTitle: "长篇测试",
    chapterOrder: 5,
    chapterTitle: "暗潮",
    content: "测试正文内容。",
    contextPackage: { tokenBudgetPolicy: { auditMode: "light" } },
  });
  assert.equal(lightReq.promptInput.reviewTier, "light");
  const lightMsgs = lightReq.asset.render(lightReq.promptInput, { blocks: [] });
  assert.match(String(lightMsgs[0].content), /轻审门禁（light）/);

  const deepReq = await buildAcceptancePromptRequest({
    novelId: "n1",
    chapterId: "c1",
    novelTitle: "长篇测试",
    chapterOrder: 5,
    chapterTitle: "暗潮",
    content: "测试正文内容。",
    contextPackage: { tokenBudgetPolicy: { auditMode: "full" } },
  });
  assert.equal(deepReq.promptInput.reviewTier, "deep");
  const deepMsgs = deepReq.asset.render(deepReq.promptInput, { blocks: [] });
  assert.match(String(deepMsgs[0].content), /深度审校（deep）/);

  assert.equal(
    resolveChapterAcceptanceReviewTier({
      reviewTier: "deep",
      contextPackage: { tokenBudgetPolicy: { auditMode: "light" } },
    }),
    "deep",
  );

  // Verify light vs deep cache digest separation
  const preparedLight = await prepareChapterAcceptance({
    novelId: "n1",
    chapterId: "c1",
    novelTitle: "长篇测试",
    chapterOrder: 5,
    chapterTitle: "暗潮",
    content: "测试正文内容。",
    provider: "openai",
    model: "gpt-4o-mini",
    reviewTier: "light",
    contextPackage: {},
  });
  const preparedDeep = await prepareChapterAcceptance({
    novelId: "n1",
    chapterId: "c1",
    novelTitle: "长篇测试",
    chapterOrder: 5,
    chapterTitle: "暗潮",
    content: "测试正文内容。",
    provider: "openai",
    model: "gpt-4o-mini",
    reviewTier: "deep",
    contextPackage: {},
  });
  assert.ok(preparedLight.identityDigest);
  assert.ok(preparedDeep.identityDigest);
  assert.notEqual(preparedLight.identityDigest, preparedDeep.identityDigest);
});

test("N1: chapterArtifactDeltaPrompt enforces strict no-fabrication rule for unmentioned facts", () => {
  const msgs = chapterArtifactDeltaPrompt.render({
    novelTitle: "测试书",
    chapterOrder: 1,
    chapterTitle: "第一章",
    chapterContent: "林风推开木门。",
  }, { blocks: [] });
  assert.match(String(msgs[0].content), /严禁编造或脑补正文未提及/);
  assert.match(String(msgs[0].content), /留空/);
});

test("N2: Span-Edit annotates paragraphs transiently, applies replace/delete/insert_after safely, and keeps targetExcerpt fallback", () => {
  const prose = [
    "第一段：林风推开旧木门，雨丝顺着门缝钻了进来。",
    "",
    "第二段：屋里空无一人，只有油灯在桌面摇晃。",
    "",
    "第三段：他伸手按住腰间断刀，转身准备离开。",
  ].join("\n");

  const { annotatedContent, paragraphs } = annotateParagraphsForSpanEdit(prose);
  assert.equal(paragraphs.length, 3);
  assert.match(annotatedContent, /^⟦P01⟧ 第一段/m);
  assert.match(annotatedContent, /^⟦P02⟧ 第二段/m);
  assert.match(annotatedContent, /^⟦P03⟧ 第三段/m);

  // Prompt renders transient markers
  const repairMsgs = chapterPatchRepairPrompt.render({
    novelTitle: "测试书",
    chapterTitle: "雨夜",
    chapterContent: prose,
    issuesJson: "[]",
  }, { blocks: [] });
  assert.match(String(repairMsgs[1].content), /⟦P01⟧/);
  assert.match(String(repairMsgs[0].content), /spanEdits/);

  // Apply mixed spanEdits including accidental echoed ⟦P02⟧ marker
  const applied = applyChapterPatchRepairPlan(prose, {
    strategy: "patch_first",
    summary: "修补中段并补充结尾钩子",
    spanEdits: [
      { id: "s1", op: "replace", para: 2, text: "⟦P02⟧ 第二段：油灯旁静静放着半枚带血铜铃。" },
      { id: "s2", op: "insert_after", para: 3, text: "第四段：门外忽然响起急促的马蹄声，正朝小院逼近。" },
    ],
  });
  assert.equal(applied.success, true);
  assert.equal(applied.appliedPatches[0].matchedBy, "paragraph_span");
  assert.doesNotMatch(applied.content, /⟦P\d+⟧/);
  assert.match(applied.content, /半枚带血铜铃/);
  assert.match(applied.content, /急促的马蹄声/);

  // Out-of-range paragraph fails safely without corrupting content
  const invalid = applyChapterPatchRepairPlan(prose, {
    strategy: "patch_first",
    summary: "越界段号",
    spanEdits: [{ op: "replace", para: 99, text: "新段落" }],
  });
  assert.equal(invalid.success, false);
  assert.equal(invalid.failures[0].failureType, "invalid_span");
  assert.equal(invalid.content, prose);

  // Legacy targetExcerpt patches continue working identically
  const legacy = applyChapterPatchRepairPlan(prose, {
    strategy: "patch_first",
    summary: "兼容旧补丁",
    patches: [{
      id: "p1",
      targetExcerpt: "只有油灯在桌面摇晃。",
      replacement: "油灯旁多出一封未拆的火漆密信。",
      reason: "补强线索",
    }],
  });
  assert.equal(legacy.success, true);
  assert.match(legacy.content, /火漆密信/);
  assert.equal(stripSpanEditMarkers("⟦P04⟧ 正文"), "正文");
});

test("N3: computeAuthorManualEdits and loadRecentChapterAuthorEdits produce bounded <author_edits> and inject into writer context", async () => {
  const aiBaseline = "老周压低声音道：「今夜子时在城西渡口汇合。」\n\n林风点了点头，收起短刀。";
  const authorEdited = "老秦压低声音道：「今夜丑时在城南渡口汇合。」\n\n林风点了点头，收起短刀。";

  const summary = computeAuthorManualEdits({
    aiBaselineContent: aiBaseline,
    currentContent: authorEdited,
    chapterOrder: 3,
    chapterTitle: "夜约",
  });
  assert.ok(summary);
  assert.equal(summary.entries.length, 1);
  assert.equal(summary.entries[0].kind, "modified");
  assert.ok(summary.renderedBlock.startsWith('<author_edits chapter="3">\n'));
  assert.ok(summary.renderedBlock.endsWith("\n</author_edits>"));
  assert.match(summary.renderedBlock, /老周.*老秦/);

  // Identical content produces null
  assert.equal(computeAuthorManualEdits({
    aiBaselineContent: authorEdited,
    currentContent: authorEdited,
    chapterOrder: 3,
  }), null);

  // Loader reads from existing NovelSnapshot without new DB tables
  const loaded = await loadRecentChapterAuthorEdits({
    novelSnapshot: {
      findMany: async () => [{
        snapshotData: JSON.stringify({
          chapters: [{ id: "ch-3", content: aiBaseline }],
        }),
      }],
    },
  }, {
    novelId: "n1",
    recentChapters: [{ id: "ch-3", order: 3, title: "夜约", content: authorEdited }],
  });
  assert.ok(loaded);
  assert.match(loaded, /老秦/);

  // Writer context includes author_edits block as chapter_dynamic
  const writeContext = chapterWriteContextSchema.parse({
    bookContract: {
      title: "测试书",
      genre: "悬疑",
      targetAudience: "成人读者",
      sellingPoint: "古渡迷局",
      first30ChapterPromise: "揭开渡口密信真相",
      narrativePov: "third_limited",
      pacePreference: "medium",
      emotionIntensity: "medium",
    },
    macroConstraints: null,
    volumeWindow: null,
    chapterMission: {
      chapterId: "ch-4",
      chapterOrder: 4,
      title: "第四章",
      objective: "赴约",
      expectation: "在城南渡口见到老秦并拿到线索",
      hookTarget: "发现渡口暗哨",
    },
    lengthBudget: null,
    participants: [],
    localStateSummary: "林风已准备出发。",
    openingAntiRepeatHint: "避免重复推门开篇。",
    authorEditsNote: loaded,
  });
  const blocks = buildChapterWriterContextBlocks(writeContext);
  const authorEditsBlock = blocks.find((b) => b.id === "author_edits");
  assert.ok(authorEditsBlock);
  assert.equal(authorEditsBlock.cacheTier, "chapter_dynamic");
  assert.match(authorEditsBlock.content, /<author_edits chapter="3">/);
});
