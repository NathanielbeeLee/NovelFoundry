const test = require("node:test");
const assert = require("node:assert/strict");

const { prisma } = require("../dist/db/prisma.js");
const {
  buildChapterPromptContract,
  buildChapterWriterContextBlocks,
  buildChapterWriteContext,
} = require("../dist/prompting/prompts/novel/chapterLayeredContext.js");
const {
  assertPageContractSynchronized,
  completePageContractSync,
  extractPageChapterContract,
  invalidateChangedPageContracts,
  isPageContractStale,
  pageContractHash,
  tryCompletePageContractSyncIfRefreshed,
} = require("../dist/services/novel/volume/pageContract/index.js");
const {
  ChapterPlanJITService,
} = require("../dist/services/novel/planning/ChapterPlanJITService.js");

function createInMemoryCheckpointDb() {
  const rows = new Map();
  let seq = 1;
  const keyOf = (k) => `${k.novelId}|${k.chapterId}|${k.contentHash}|${k.artifactType}|${k.syncMode}`;
  return {
    rows,
    chapterArtifactSyncCheckpoint: {
      async findFirst({ where }) {
        const matched = [...rows.values()]
          .filter((r) => (
            r.novelId === where.novelId
            && r.chapterId === where.chapterId
            && r.artifactType === where.artifactType
            && r.syncMode === where.syncMode
          ))
          .sort((a, b) => (b.updatedAt.getTime() - a.updatedAt.getTime()) || b.id.localeCompare(a.id));
        return matched[0] ?? null;
      },
      async upsert({ where, create, update }) {
        const k = keyOf(where.novelId_chapterId_contentHash_artifactType_syncMode);
        const existing = rows.get(k);
        if (existing) {
          const next = { ...existing, ...update };
          rows.set(k, next);
          return next;
        }
        const created = { id: `chk-${seq++}`, ...create };
        rows.set(k, created);
        return created;
      },
    },
  };
}

function makeVolumeChapter(overrides = {}) {
  return {
    id: "vch-1",
    volumeId: "vol-1",
    chapterOrder: 1,
    chapterId: "ch-1",
    title: "第一章 雨夜试探",
    summary: "主角雨夜潜入旧仓查探密信线索。",
    purpose: "确立主角与幕后势力的第一轮正面信息交锋。",
    exclusiveEvent: "在旧仓密室发现残缺密信并躲过巡夜卫队。",
    endingState: "主角带着半张密信脱身，尚未向同伴摊牌。",
    nextChapterEntryState: "次日清晨核对密信印记。",
    taskSheet: "旧任务单：按原计划直接摊牌。",
    sceneCards: JSON.stringify({
      targetWordCount: 3000,
      lengthBudget: { targetWordCount: 3000, softMinWordCount: 2550, softMaxWordCount: 3450, hardMaxWordCount: 3900 },
      scenes: [{
        key: "scene_1",
        title: "旧场景",
        purpose: "旧目的",
        entryState: "旧开场",
        exitState: "旧结尾：已经向同伴完全摊牌",
        targetWordCount: 3000,
        forbiddenExpansion: [],
      }],
    }),
    conflictLevel: 4,
    revealLevel: 2,
    targetWordCount: 3000,
    mustAvoid: "不得提前揭露幕后真凶身份",
    payoffRefs: [],
    createdAt: "2026-12-03T00:00:00.000Z",
    updatedAt: "2026-12-03T00:00:00.000Z",
    ...overrides,
  };
}

function makeWorkspace(chapter) {
  return {
    novelId: "novel-1",
    source: "volume",
    activeVersionId: "ver-1",
    volumes: [{
      id: "vol-1",
      novelId: "novel-1",
      sortOrder: 1,
      title: "第一卷",
      summary: "卷概要",
      chapters: [chapter],
      openPayoffs: [],
      createdAt: "2026-12-03T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
    }],
    beatSheets: [],
    rebalanceDecisions: [],
    readiness: { canGenerateStrategy: true, canGenerateSkeleton: true, canGenerateBeatSheet: true, canGenerateChapterList: true, blockingReasons: [] },
    derivedOutline: "",
    derivedStructuredOutline: "",
  };
}

test("buildChapterPromptContract prioritizes confirmed page contract over stale scene exitState and separates summary from objective", () => {
  const planChapter = makeVolumeChapter();
  const confirmedChapterContract = extractPageChapterContract(planChapter);
  assert.ok(confirmedChapterContract);

  const contextPackage = {
    chapter: {
      id: "ch-1",
      title: planChapter.title,
      order: 1,
      content: null,
      expectation: "旧 Chapter.expectation 文本",
      targetWordCount: 3000,
      conflictLevel: 4,
      revealLevel: 2,
      mustAvoid: planChapter.mustAvoid,
      taskSheet: planChapter.taskSheet,
      sceneCards: planChapter.sceneCards,
      hook: null,
      supportingContextText: "",
    },
    plan: {
      id: "plan-1",
      chapterId: "ch-1",
      title: "旧计划标题",
      objective: "旧 StoryPlan.objective",
      participants: [],
      reveals: [],
      riskNotes: [],
      mustAdvance: [],
      mustPreserve: [],
      sourceIssueIds: [],
      scenes: [],
      createdAt: "2026-12-03T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
    },
    confirmedChapterContract,
    chapterStateGoal: {
      summary: "旧 chapterStateGoal.summary",
      targetConflicts: [],
      targetRelationships: [],
      targetPayoffs: [],
      protectedSecrets: [],
    },
    protectedSecrets: [],
    nextAction: "write_chapter",
    pendingReviewProposalCount: 0,
    stateSnapshot: null,
    openConflicts: [],
    characterRoster: [],
    characterHardFacts: [],
    creativeDecisions: [],
    openAuditIssues: [],
    previousChaptersSummary: [],
    openingHint: "",
    continuation: { enabled: false },
    ledgerPendingItems: [],
    ledgerUrgentItems: [],
    ledgerOverdueItems: [],
    ragContext: "",
    contextGatingDecisions: [],
    promptBudgetProfiles: [],
  };

  const { chapterMission, chapterBoundary } = buildChapterPromptContract(contextPackage);
  assert.equal(chapterMission.objective, planChapter.purpose);
  assert.equal(chapterMission.summary, planChapter.summary);
  assert.equal(chapterBoundary.exclusiveEvent, planChapter.exclusiveEvent);
  assert.equal(chapterBoundary.endingState, planChapter.endingState);
  assert.ok(
    chapterBoundary.doNotCross.includes(`不得越过本章结束态：${planChapter.endingState}`),
    "doNotCross must bind the confirmed page endingState",
  );
  assert.ok(
    !chapterBoundary.doNotCross.some((item) => item.includes("已经向同伴完全摊牌")),
    "stale scene exitState must not remain in doNotCross when page endingState overrides it",
  );

  const writeContext = buildChapterWriteContext({
    bookContract: {
      title: "测试书",
      genre: "悬疑",
      targetAudience: "大众",
      sellingPoint: "反转",
      first30ChapterPromise: "查案",
      narrativePov: "third_person",
      pacePreference: "balanced",
      emotionIntensity: "medium",
      toneGuardrails: [],
      hardConstraints: [],
      readingPromise: "",
      protagonistFantasy: "",
      coreSellingPoint: "",
      chapter3Payoff: "",
      chapter10Payoff: "",
      chapter30Payoff: "",
      escalationLadder: "",
      relationshipMainline: "",
      activeMilestonePayoffs: [],
      completionMode: "serial_book",
      promiseScope: "first_30_chapters",
    },
    macroConstraints: null,
    volumeWindow: null,
    contextPackage,
  });
  const blocks = buildChapterWriterContextBlocks(writeContext);
  const missionBlock = blocks.find((block) => block.id === "chapter_mission");
  assert.ok(missionBlock?.content.includes(`目标：${planChapter.purpose}`));
  assert.ok(missionBlock?.content.includes(`本章情节概要：${planChapter.summary}`));
});

test("page contract invalidation blocks stale writes, rejects unchanged resubmission, and clears after fresh preparation", async () => {
  const db = createInMemoryCheckpointDb();
  const beforeChapter = makeVolumeChapter();
  const afterChapter = makeVolumeChapter({
    endingState: "主角反手扣下暗探，连夜审出上半段线索。",
  });

  await invalidateChangedPageContracts(db, "novel-1", makeWorkspace(beforeChapter), makeWorkspace(afterChapter));
  assert.equal(await isPageContractStale(db, "novel-1", "ch-1", afterChapter, afterChapter), true);

  await assert.rejects(
    () => assertPageContractSynchronized(db, "novel-1", "ch-1", afterChapter, afterChapter),
    (err) => err?.statusCode === 409 && err?.details?.code === "PAGE_CONTRACT_STALE",
  );

  // Re-submitting old taskSheet & sceneCards cannot clear stale receipt
  await assert.rejects(
    () => completePageContractSync(db, "novel-1", afterChapter),
    (err) => err?.statusCode === 409 && err?.details?.code === "PAGE_CONTRACT_STALE",
  );

  // Partial refresh (only taskSheet updated, sceneCards still old) also stays stale
  const onlyTaskUpdated = { ...afterChapter, taskSheet: "新任务单：反扣暗探并审讯" };
  assert.equal(await tryCompletePageContractSyncIfRefreshed(db, "novel-1", onlyTaskUpdated), false);
  assert.equal(await isPageContractStale(db, "novel-1", "ch-1", onlyTaskUpdated, onlyTaskUpdated), true);

  // Fresh generation prepared from current contract clears stale even if phrasing matches
  await completePageContractSync(db, "novel-1", afterChapter, { preparedFromCurrentContract: true });
  assert.equal(await isPageContractStale(db, "novel-1", "ch-1", afterChapter, afterChapter), false);
  await assertPageContractSynchronized(db, "novel-1", "ch-1", afterChapter, afterChapter);

  // Changing page fields again invalidates the succeeded receipt hash
  const thirdChapter = makeVolumeChapter({
    endingState: "暗探服毒自尽，只留下半枚铜印。",
  });
  assert.notEqual(pageContractHash(afterChapter), pageContractHash(thirdChapter));
  assert.equal(await isPageContractStale(db, "novel-1", "ch-1", thirdChapter, afterChapter), true);
});

test("ChapterPlanJITService regenerates execution contract when a chapter has a stale page-contract receipt", async () => {
  const originalFindFirst = prisma.chapterArtifactSyncCheckpoint.findFirst;
  let regenerated = 0;
  try {
    prisma.chapterArtifactSyncCheckpoint.findFirst = async () => ({
      id: "chk-stale",
      novelId: "novel-1",
      chapterId: "ch-1",
      contentHash: "hash-new",
      artifactType: "page_chapter_contract",
      syncMode: "planning",
      status: "stale",
      metadataJson: JSON.stringify({ taskSheetHash: "old-t", sceneCardsHash: "old-s" }),
      updatedAt: new Date(),
    });

    const chapter = makeVolumeChapter();
    const jit = new ChapterPlanJITService({
      ensureChapterExecutionContract: async () => {
        regenerated += 1;
      },
      loadChapter: async () => ({
        id: "ch-1",
        order: 1,
        taskSheet: chapter.taskSheet,
        sceneCards: chapter.sceneCards,
        targetWordCount: 3000,
        mustAvoid: chapter.mustAvoid,
        conflictLevel: 4,
        revealLevel: 2,
      }),
      listFacts: async () => [],
    });

    await jit.ensureExecutionReady("novel-1", "ch-1");
    assert.equal(regenerated, 1);
  } finally {
    prisma.chapterArtifactSyncCheckpoint.findFirst = originalFindFirst;
  }
});
