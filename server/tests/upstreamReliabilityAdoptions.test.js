const test = require("node:test");
const assert = require("node:assert/strict");

const { prisma } = require("../dist/db/prisma.js");
const { NovelVolumeService } = require("../dist/services/novel/volume/NovelVolumeService.js");
const {
  VolumeWorkspacePersistenceService,
} = require("../dist/services/novel/volume/workspace/infrastructure/VolumeWorkspacePersistenceService.js");
const {
  ChapterExecutionContractService,
} = require("../dist/services/novel/volume/ChapterExecutionContractService.js");
const {
  serializeVolumeWorkspaceDocument,
} = require("../dist/services/novel/volume/volumeWorkspaceDocument.js");
void NovelVolumeService;
const {
  extractWorkflowTaskIdFromPipelinePayload,
  findOrphanCancelledPipelineJobIds,
} = require("../dist/services/novel/production/orphanPipelineGuard.js");
const {
  invalidateManualChapterProjections,
} = require("../dist/services/novel/artifacts/infrastructure/ManualChapterProjectionInvalidation.js");
const {
  CharacterDynamicsMutationService,
} = require("../dist/services/novel/dynamics/mutations/application/CharacterDynamicsMutationService.js");
const {
  resolveCharacter,
  resolveCharacterByIdAndName,
} = require("../dist/services/novel/artifacts/domain/ChapterArtifactMapping.js");

test("U2: hydrateCanonicalChapterFields preserves unconfirmed volume taskSheet and sceneCards when Chapter row has null", async () => {
  const originalFindMany = prisma.chapter.findMany;
  prisma.chapter.findMany = async () => ([{
    id: "ch-1",
    order: 1,
    title: "第一章 暗潮",
    expectation: "建立悬念",
    targetWordCount: 3000,
    conflictLevel: 4,
    revealLevel: 2,
    mustAvoid: "不剧透",
    taskSheet: null,
    sceneCards: null,
  }]);
  try {
    const service = new VolumeWorkspacePersistenceService();
    const document = {
      novelId: "novel-1",
      source: "volume",
      activeVersionId: "ver-1",
      volumes: [{
        id: "vol-1",
        novelId: "novel-1",
        sortOrder: 1,
        title: "第一卷",
        chapters: [{
          id: "vc-1",
          volumeId: "vol-1",
          chapterId: "ch-1",
          chapterOrder: 1,
          title: "第一章 暗潮",
          summary: "建立悬念",
          targetWordCount: 3000,
          conflictLevel: 4,
          conflictLevelSource: "ai",
          revealLevel: 2,
          mustAvoid: "不剧透",
          taskSheet: "待确认的任务单内容",
          sceneCards: JSON.stringify({ targetWordCount: 3000, scenes: [] }),
        }],
      }],
      beatSheets: [],
      strategyPlan: null,
      critiqueReport: null,
      rebalanceDecisions: [],
      derivedOutline: "",
      derivedStructuredOutline: "",
    };
    const hydrated = await service.hydrateCanonicalChapterFields("novel-1", document);
    const ch = hydrated.document.volumes[0].chapters[0];
    assert.equal(ch.taskSheet, "待确认的任务单内容");
    assert.equal(ch.sceneCards, JSON.stringify({ targetWordCount: 3000, scenes: [] }));
    assert.equal(hydrated.changed, false);
  } finally {
    prisma.chapter.findMany = originalFindMany;
  }
});

test("U3: findOrphanCancelledPipelineJobIds flags cancelled/missing parents while keeping paused, failed, and standalone jobs", async () => {
  assert.equal(extractWorkflowTaskIdFromPipelinePayload(JSON.stringify({ workflowTaskId: "wf-1" })), "wf-1");
  assert.equal(extractWorkflowTaskIdFromPipelinePayload("{bad json"), null);

  const originalFindMany = prisma.novelWorkflowTask.findMany;
  prisma.novelWorkflowTask.findMany = async () => ([
    { id: "wf-cancelled", novelId: "novel-1", status: "cancelled" },
    { id: "wf-paused", novelId: "novel-1", status: "waiting_approval" },
    { id: "wf-failed", novelId: "novel-1", status: "failed" },
    { id: "wf-other-novel", novelId: "novel-other", status: "running" },
  ]);
  try {
    const orphans = await findOrphanCancelledPipelineJobIds([
      { id: "job-cancelled-parent", novelId: "novel-1", payload: JSON.stringify({ workflowTaskId: "wf-cancelled" }) },
      { id: "job-missing-parent", novelId: "novel-1", payload: JSON.stringify({ workflowTaskId: "wf-deleted" }) },
      { id: "job-mismatch-novel", novelId: "novel-1", payload: JSON.stringify({ workflowTaskId: "wf-other-novel" }) },
      { id: "job-paused-parent", novelId: "novel-1", payload: JSON.stringify({ workflowTaskId: "wf-paused" }) },
      { id: "job-failed-parent", novelId: "novel-1", payload: JSON.stringify({ workflowTaskId: "wf-failed" }) },
      { id: "job-standalone", novelId: "novel-1", payload: JSON.stringify({ runMode: "polish" }) },
    ]);
    assert.deepEqual(
      Array.from(orphans).sort(),
      ["job-cancelled-parent", "job-mismatch-novel", "job-missing-parent"],
    );
  } finally {
    prisma.novelWorkflowTask.findMany = originalFindMany;
  }
});

test("U4: invalidateManualChapterProjections deletes pending character candidates alongside facts and timelines", async () => {
  const deletedPendingArgs = [];
  const tx = {
    consistencyFact: {
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
    },
    characterTimeline: {
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
    },
    characterCandidate: {
      deleteMany: async (args) => { deletedPendingArgs.push(args); return { count: 2 }; },
    },
    knowledgeChunk: {
      deleteMany: async () => ({ count: 0 }),
    },
    chapterSummary: {
      updateMany: async () => ({ count: 1 }),
    },
  };
  await invalidateManualChapterProjections(tx, "novel-1", "ch-1");
  assert.equal(deletedPendingArgs.length, 1);
  assert.deepEqual(deletedPendingArgs[0], {
    where: { novelId: "novel-1", sourceChapterId: "ch-1", status: "pending" },
  });
});

test("U4: confirmCandidate atomically claims pending row, stays idempotent on confirmed replay, and rejects merged candidates with 409", async () => {
  const originalTransaction = prisma.$transaction;
  let candidateRow = {
    id: "cand-1",
    novelId: "novel-1",
    proposedName: "沈青",
    proposedRole: "谋士",
    summary: "初登场",
    status: "pending",
    matchedCharacterId: null,
    sourceChapter: { id: "ch-1", order: 1 },
  };
  let createdCharacters = 0;

  prisma.$transaction = async (fn) => fn({
    characterCandidate: {
      findFirst: async () => ({ ...candidateRow }),
      updateMany: async ({ where, data }) => {
        if (candidateRow.status !== where.status) {
          return { count: 0 };
        }
        candidateRow = { ...candidateRow, ...data };
        return { count: 1 };
      },
      update: async ({ data }) => {
        candidateRow = { ...candidateRow, ...data };
        return candidateRow;
      },
    },
    character: {
      create: async ({ data }) => {
        createdCharacters += 1;
        return { id: `char-${createdCharacters}`, ...data };
      },
    },
    creativeDecision: {
      create: async () => ({ id: "dec-1" }),
    },
  });

  const service = new CharacterDynamicsMutationService();
  service.rebuildDynamics = async () => {};
  service.recordCharacterInjectionBeatImpact = async () => {};

  try {
    const first = await service.confirmCandidate("novel-1", "cand-1", {});
    assert.equal(first.characterId, "char-1");
    assert.equal(createdCharacters, 1);

    // Replay returns existing character without creating a duplicate
    const second = await service.confirmCandidate("novel-1", "cand-1", {});
    assert.equal(second.characterId, "char-1");
    assert.equal(createdCharacters, 1);

    // Merged candidate is rejected with 409
    candidateRow = { ...candidateRow, status: "merged", matchedCharacterId: "char-other" };
    await assert.rejects(
      () => service.confirmCandidate("novel-1", "cand-1", {}),
      (err) => err && err.statusCode === 409,
    );
  } finally {
    prisma.$transaction = originalTransaction;
  }
});

test("U6: resolveCharacter and resolveCharacterByIdAndName reject ambiguous substrings, duplicates, and ID/name contradictions", () => {
  const roster = [
    { id: "c1", name: "林安" },
    { id: "c2", name: "林安宁" },
    { id: "c3", name: "无名" },
    { id: "c4", name: "无名" },
  ];
  assert.equal(resolveCharacter(roster, "林"), null);
  assert.equal(resolveCharacter(roster, "林安")?.id, "c1");
  assert.equal(resolveCharacter(roster, "林安宁")?.id, "c2");
  assert.equal(resolveCharacter(roster, "无名"), null);

  // Matching ID + matching name succeeds
  assert.equal(resolveCharacterByIdAndName(roster, "c1", "林安")?.id, "c1");
  // Matching ID + contradicting name must NOT bind to wrong character
  assert.equal(resolveCharacterByIdAndName(roster, "c1", "林安宁"), null);
  // Missing ID falls back to exact unique name
  assert.equal(resolveCharacterByIdAndName(roster, null, "林安宁")?.id, "c2");
});

test("U5: ChapterExecutionContractService preserves concurrent edits to neighboring chapters and rejects active version switch with 409", async () => {
  const volumeGen = require("../dist/services/novel/volume/volumeGenerationOrchestrator.js");
  const persistence = require("../dist/services/novel/volume/volumeWorkspacePersistence.js");
  const originalFindFirstChapter = prisma.chapter.findFirst;
  const originalGenerate = volumeGen.generateVolumePlanDocument;
  const originalRunTx = persistence.runVolumeWorkspaceTransaction;
  const originalGetActiveVersion = persistence.getActiveVersionRow;
  const originalPersistActive = persistence.persistActiveVolumeWorkspace;

  const { resolveLengthBudgetContract, serializeChapterScenePlan } = require("@novelfoundry/shared/types/chapterLengthControl");
  const validSceneCards = serializeChapterScenePlan({
    targetWordCount: 3000,
    lengthBudget: resolveLengthBudgetContract(3000),
    scenes: [
      {
        key: "s1",
        title: "冲突开场",
        purpose: "进入暗巷截获密信的交锋",
        mustAdvance: ["拿到密信线索"],
        mustPreserve: ["保持主角低调身份"],
        entryState: "主角发现脚印并跟踪入巷",
        exitState: "线索暴露引发守卫警觉",
        forbiddenExpansion: [],
        targetWordCount: 1000,
        resistance: "巡逻守卫提前封锁出口",
        turn: "主角发现密信出自内部眼线",
        emotionalShift: "从谨慎试探转为紧绷决绝",
        readerValue: "揭开内鬼线索并拉升紧张感",
      },
      {
        key: "s2",
        title: "中段交锋",
        purpose: "暗巷周旋并夺取残片",
        mustAdvance: ["夺取名单残片"],
        mustPreserve: ["不提前暴露幕后主使"],
        entryState: "线索暴露且出口被封",
        exitState: "拿到残片但遭遇狙击",
        forbiddenExpansion: [],
        targetWordCount: 1000,
        resistance: "暗巷屋顶出现狙击手",
        turn: "主角反用火光晃盲对方抢先夺纸",
        emotionalShift: "从被动防御转为反客为主",
        readerValue: "提供紧凑动作对抗与反转爽点",
      },
      {
        key: "s3",
        title: "局势收束",
        purpose: "借商队撤离并确认名单指向",
        mustAdvance: ["成功脱身并保留证据"],
        mustPreserve: ["保持身份隐藏"],
        entryState: "拿到残片但遭遇狙击",
        exitState: "撤入安全屋发现名单指向盟友",
        forbiddenExpansion: [],
        targetWordCount: 1000,
        resistance: "城防巡逻队封锁主街",
        turn: "主角借夜行商队混出封锁线",
        emotionalShift: "从险境求生转为冷静布局",
        readerValue: "兑现突围并埋下下一章追查钩子",
      },
    ],
    readerExperience: {
      promisedReward: "暗巷智斗截信并反杀突围",
      protagonistWant: "抢先截获密信查清内鬼",
      primaryResistance: "守卫合围与暗处狙击",
      keyTurn: "密信竟指向己方核心盟友",
      netChange: "主角掌握半张名单但身份已引起警觉",
    },
  });
  const validTaskSheet = [
    "本章目标：主角在暗巷截获密信并识破内鬼。",
    "开场承接：紧接上章发现的脚印。",
    "核心冲突：与守卫短兵相接并抢先脱身。",
    "结尾状态：拿到半张名单，引发更高危机。",
  ].join("\n");

  const makeWorkspace = (verId, ch2Title, ch1Summary = "第一章原摘要") => ({
    novelId: "novel-1",
    source: "volume",
    activeVersionId: verId,
    volumes: [{
      id: "vol-1",
      novelId: "novel-1",
      sortOrder: 1,
      title: "第一卷",
      chapters: [
        {
          id: "vc-1",
          volumeId: "vol-1",
          chapterId: "ch-1",
          chapterOrder: 1,
          title: "第一章",
          summary: ch1Summary,
          purpose: "截获密信",
          exclusiveEvent: "暗巷截获密信",
          endingState: "拿到名单",
          nextChapterEntryState: "带着名单撤离",
          targetWordCount: 3000,
          conflictLevel: 4,
          conflictLevelSource: "ai",
          revealLevel: 3,
          mustAvoid: "不要提前揭露幕后主使",
          payoffRefs: [],
          taskSheet: null,
          sceneCards: null,
        },
        {
          id: "vc-2",
          volumeId: "vol-1",
          chapterId: "ch-2",
          chapterOrder: 2,
          title: ch2Title,
          summary: "第二章摘要",
          targetWordCount: 3000,
          conflictLevel: 3,
          conflictLevelSource: "ai",
          revealLevel: 2,
          mustAvoid: null,
          taskSheet: "第二章已有任务单",
          sceneCards: null,
        },
      ],
    }],
    beatSheets: [],
    strategyPlan: null,
    critiqueReport: null,
    rebalanceDecisions: [],
    derivedOutline: "",
    derivedStructuredOutline: "",
  });

  let persistedDoc = null;
  let activeVersionRow = {
    id: "ver-1",
    version: 1,
    contentJson: serializeVolumeWorkspaceDocument(makeWorkspace("ver-1", "第二章（并发已修改标题）")),
  };

  prisma.chapter.findFirst = async () => ({
    id: "ch-1",
    novelId: "novel-1",
    order: 1,
    title: "第一章",
    expectation: "第一章原摘要",
    targetWordCount: 3000,
    conflictLevel: 4,
    revealLevel: 3,
    mustAvoid: "不要提前揭露幕后主使",
    taskSheet: null,
    sceneCards: null,
  });
  volumeGen.generateVolumePlanDocument = async ({ workspace }) => ({
    ...workspace,
    volumes: workspace.volumes.map((v) => ({
      ...v,
      chapters: v.chapters.map((c) => (
        c.id === "vc-1" ? { ...c, taskSheet: validTaskSheet, sceneCards: validSceneCards } : c
      )),
    })),
  });
  persistence.getActiveVersionRow = async () => activeVersionRow;
  persistence.persistActiveVolumeWorkspace = async (_tx, _novelId, doc) => { persistedDoc = doc; };
  persistence.runVolumeWorkspaceTransaction = async (fn) => fn({
    chapter: {
      update: async ({ data }) => ({ id: "ch-1", order: 1, title: "第一章", ...data }),
    },
  });

  const service = new ChapterExecutionContractService({
    storyMacroPlanService: { getPlan: async () => null },
    styleBindingService: { resolveForGeneration: async () => null },
    ensureVolumeWorkspace: async () => makeWorkspace("ver-1", "第二章（旧标题）"),
    findVolumeChapterMatch: () => ({ volumeId: "vol-1", volumeChapterId: "vc-1" }),
    ensureActiveVersionRecord: async (_tx, _novelId, doc) => {
      persistedDoc = doc;
      return { versionId: "ver-1", version: 1 };
    },
    emitVolumeUpdated: () => {},
  });

  try {
    // 1. Concurrent edit to chapter 2 is preserved when chapter 1 contract saves
    await service.ensureChapterExecutionContract("novel-1", "ch-1");
    assert.equal(persistedDoc.volumes[0].chapters[1].title, "第二章（并发已修改标题）");
    assert.equal(persistedDoc.volumes[0].chapters[0].taskSheet, validTaskSheet);

    // 2. Concurrent active version switch triggers 409 conflict
    activeVersionRow = {
      id: "ver-2",
      version: 2,
      contentJson: serializeVolumeWorkspaceDocument(makeWorkspace("ver-2", "第二章")),
    };
    await assert.rejects(
      () => service.ensureChapterExecutionContract("novel-1", "ch-1"),
      (err) => err && err.statusCode === 409,
    );

    // 3. Concurrent edit to target chapter 1 itself triggers 409 conflict
    activeVersionRow = {
      id: "ver-1",
      version: 1,
      contentJson: serializeVolumeWorkspaceDocument(makeWorkspace("ver-1", "第二章", "第一章并发新摘要")),
    };
    await assert.rejects(
      () => service.ensureChapterExecutionContract("novel-1", "ch-1"),
      (err) => err && err.statusCode === 409,
    );
  } finally {
    prisma.chapter.findFirst = originalFindFirstChapter;
    volumeGen.generateVolumePlanDocument = originalGenerate;
    persistence.runVolumeWorkspaceTransaction = originalRunTx;
    persistence.getActiveVersionRow = originalGetActiveVersion;
    persistence.persistActiveVolumeWorkspace = originalPersistActive;
  }
});
