const test = require("node:test");
const assert = require("node:assert/strict");

const {
  resolveAuthorizedChapterPayoffDirectives,
} = require("../dist/services/novel/production/domain/payoffDirectiveAuthorization.js");
const {
  contextAssemblyService,
} = require("../dist/services/novel/production/ContextAssemblyService.js");
const {
  canonicalStateService,
} = require("../dist/services/novel/state/CanonicalStateService.js");
const {
  buildChapterWriterContextBlocks,
  buildChapterRepairContextBlocks,
} = require("../dist/prompting/prompts/novel/context/chapterContextBlocks.js");
const {
  createVolumeChapterBeatBlockSchema,
} = require("../dist/services/novel/volume/schemas/volumePlanSchemas.js");
const {
  createChapterBoundarySchema,
} = require("../dist/services/novel/volume/chapterDetail/chapterDetailSchemas.js");
const {
  buildChapterExecutionContractHash,
  readPlanContractPayoffPlans,
  readPlanPayoffPlans,
} = require("../dist/services/planner/plannerPersistence.js");
const {
  PlannerService,
} = require("../dist/services/planner/PlannerService.js");
const {
  buildPlannerPayoffLedgerContext,
} = require("../dist/services/planner/plannerContextHelpers.js");
const {
  validatePlannerPayoffPlans,
} = require("../dist/services/planner/chapter/chapterPlanGenerator.js");
const {
  stringifyPayoffText,
} = require("../dist/services/novel/artifacts/domain/ChapterArtifactMapping.js");
const { prisma } = require("../dist/db/prisma.js");

function makePayoff(overrides) {
  return {
    id: overrides.ledgerKey,
    ledgerKey: overrides.ledgerKey,
    title: overrides.title ?? overrides.ledgerKey,
    summary: overrides.summary ?? "伏笔摘要",
    currentStatus: overrides.currentStatus ?? "pending_payoff",
    targetStartChapterOrder: overrides.targetStartChapterOrder ?? 10,
    targetEndChapterOrder: overrides.targetEndChapterOrder ?? 80,
    firstSeenChapterOrder: overrides.firstSeenChapterOrder ?? 3,
    lastTouchedChapterOrder: overrides.lastTouchedChapterOrder ?? 12,
    statusReason: overrides.statusReason ?? null,
  };
}

test("Phase 1 P1: volume beat-block and chapter-boundary schemas accept payoffPlans and sync payoffRefs", () => {
  const beatBlockSchema = createVolumeChapterBeatBlockSchema({
    exactChapterCount: 1,
    expectedBeatKey: "climax",
    expectedBeatLabel: "高潮",
  });
  const parsed = beatBlockSchema.parse({
    beatKey: "climax",
    beatLabel: "高潮",
    chapterCount: 1,
    chapters: [{
      title: "玉佩真相",
      summary: "主角当众亮出残缺玉佩，揭开当年灭门真相。",
      beatKey: "climax",
      payoffPlans: [{
        ledgerKey: "jade_origin",
        operation: "payoff",
        reason: "本章完成第3章埋下的玉佩身世兑现",
      }],
    }],
  });
  assert.equal(parsed.chapters[0].payoffPlans.length, 1);
  assert.equal(parsed.chapters[0].payoffPlans[0].operation, "payoff");
  assert.deepEqual(parsed.chapters[0].payoffRefs, ["jade_origin"]);

  const boundary = createChapterBoundarySchema().parse({
    exclusiveEvent: "渡口对峙",
    endingState: "真相大白",
    nextChapterEntryState: "全城通缉",
    conflictLevel: 85,
    revealLevel: 90,
    targetWordCount: 3200,
    mustAvoid: "不得提前剧透幕后黑手真名",
    payoffPlans: [{
      ledgerKey: "jade_origin",
      operation: "partial_reveal",
      reason: "揭开半块玉佩所属门派",
    }],
  });
  assert.equal(boundary.payoffPlans[0].operation, "partial_reveal");
  assert.ok(boundary.payoffRefs.includes("jade_origin"));
});

test("Phase 1 P1: chapter execution contract hash invalidates when payoff operation changes from pressure to payoff", () => {
  const base = {
    expectation: "渡口决战",
    targetWordCount: 3000,
    conflictLevel: 80,
    revealLevel: 60,
    mustAvoid: "无",
    taskSheet: "推进主线",
    sceneCards: null,
    hook: "门外异响",
  };
  const pressureHash = buildChapterExecutionContractHash({
    ...base,
    payoffPlans: [{ ledgerKey: "jade_origin", operation: "pressure", reason: "继续施压" }],
  });
  const payoffHash = buildChapterExecutionContractHash({
    ...base,
    payoffPlans: [{ ledgerKey: "jade_origin", operation: "payoff", reason: "本章揭晓" }],
  });
  assert.notEqual(pressureHash, payoffHash);

  const readBack = readPlanPayoffPlans(JSON.stringify({
    payoffPlans: [{ ledgerKey: "jade_origin", operation: "payoff", reason: "本章揭晓" }],
  }));
  assert.equal(readBack.length, 1);
  assert.equal(readBack[0].operation, "payoff");
});

test("Phase 1 P1: host payoff authorization requires explicit AI plan, respects POV secrets with opaque handles, and skips retired/closed payoffs", () => {
  const jade = makePayoff({ ledgerKey: "jade_origin", title: "玉佩身世", currentStatus: "overdue" });
  const secretPayoff = makePayoff({
    ledgerKey: "师父是幕后黑手",
    title: "师父是幕后黑手",
    summary: "揭示师父是幕后黑手",
    currentStatus: "overdue",
  });
  const retired = makePayoff({ ledgerKey: "old_side_quest", title: "旧支线", currentStatus: "pending_payoff" });
  const closed = makePayoff({ ledgerKey: "done_key", title: "已完结伏笔", currentStatus: "paid_off" });

  // Without explicit authorization, overdue payoff stays pressure (never auto-grants payoff)
  const unauth = resolveAuthorizedChapterPayoffDirectives({
    chapterOrder: 80,
    overduePayoffs: [jade],
    urgentPayoffs: [],
    pendingPayoffs: [],
    protectedSecrets: [],
  });
  assert.equal(unauth[0].operation, "pressure");

  // With explicit AI authorization, host grants payoff for safe thread, blocks secret with opaque handle P01, and filters retired/closed
  const auth = resolveAuthorizedChapterPayoffDirectives({
    chapterOrder: 80,
    overduePayoffs: [jade, secretPayoff],
    urgentPayoffs: [retired],
    pendingPayoffs: [closed],
    protectedSecrets: ["师父是幕后黑手"],
    retiredLedgerKeys: new Set(["old_side_quest"]),
    authorizedPayoffPlans: [
      { ledgerKey: "jade_origin", operation: "payoff", reason: "第80章正式揭晓玉佩身世" },
      { ledgerKey: "师父是幕后黑手", operation: "payoff", reason: "试图提前揭晓" },
      { ledgerKey: "old_side_quest", operation: "payoff", reason: "已弃线不应执行" },
    ],
  });

  assert.equal(auth.length, 2);
  const jadeDirective = auth.find((d) => d.ledgerKey === "jade_origin");
  const secretDirective = auth.find((d) => d.ledgerKey === "师父是幕后黑手");
  assert.equal(jadeDirective.operation, "payoff");
  assert.equal(secretDirective.operation, "forbid");
  assert.equal(secretDirective.opaqueHandle, "P01");
});

test("Phase 1 P1: Stage 1 stringifyPayoffText prioritizes authorized ledgerKeys within 20-item cap", () => {
  const items = Array.from({ length: 35 }, (_, idx) => ({
    ledgerKey: `thread_${idx + 1}`,
    title: `伏笔${idx + 1}`,
    currentStatus: "pending_payoff",
    summary: "等待推进",
    targetStartChapterOrder: 10,
    targetEndChapterOrder: 100,
    lastTouchedChapterOrder: 5,
  }));
  const rendered = stringifyPayoffText(items, ["thread_33"]);
  const lines = rendered.split("\n");
  assert.equal(lines.length, 20);
  assert.match(lines[0], /^- thread_33 \|/);
});

test("P1-01: unclipped hiddenKnowledge protects secret #8+ and prose prompts never leak protected payoff text across full/incremental/repair modes", async () => {
  // 1. Secret #8 (beyond old 6-secret cap) still blocks authorization and stays out of targetPayoffs
  const originalGetSnapshot = canonicalStateService.getSnapshot;
  try {
    const tenSecrets = Array.from({ length: 10 }, (_, idx) => `绝密真相第${idx + 1}条`);
    const secret8 = tenSecrets[7];
    canonicalStateService.getSnapshot = async () => ({
      novelId: "n1",
      sourceSnapshotId: "s1",
      scopeLabel: "chapter:50",
      bookContract: { title: "长篇测试", toneGuardrails: [], hardConstraints: [] },
      worldState: null,
      characters: [],
      timeline: [],
      createdAt: new Date().toISOString(),
      narrative: {
        currentChapterId: "ch-50",
        currentChapterOrder: 50,
        currentChapterGoal: "推进主线",
        currentPhase: "mid",
        openConflicts: [],
        overduePayoffs: [
          makePayoff({
            ledgerKey: "secret_8_key",
            title: `涉及${secret8}的悬念`,
            summary: `揭示${secret8}`,
            currentStatus: "overdue",
          }),
          makePayoff({
            ledgerKey: "safe_key",
            title: "城门旧债",
            summary: "守卫追讨旧债",
            currentStatus: "overdue",
          }),
        ],
        urgentPayoffs: [],
        pendingPayoffs: [],
        publicKnowledge: [],
        hiddenKnowledge: tenSecrets,
        scopedSecrets: tenSecrets.map((fact) => ({
          holderCharacterId: "villain-1",
          holderCharacterName: "反派",
          fact,
          status: "contained",
        })),
        suspenseThreads: [],
      },
    });

    const bundle = await contextAssemblyService.build({
      novelId: "n1",
      chapterId: "ch-50",
      chapterOrder: 50,
      authorizedPayoffPlans: [
        { ledgerKey: "secret_8_key", operation: "payoff", reason: "尝试兑现第8条秘密" },
        { ledgerKey: "safe_key", operation: "payoff", reason: "兑现城门旧债" },
      ],
    });
    assert.equal(bundle.protectedSecrets.length, 10, "all 10 secrets must remain unclipped");
    const secretDir = bundle.chapterStateGoal.targetPayoffDirectives.find((d) => d.ledgerKey === "secret_8_key");
    assert.equal(secretDir.operation, "forbid");
    assert.equal(secretDir.opaqueHandle, "P01");
    assert.equal(
      bundle.chapterStateGoal.targetPayoffs.some((title) => title.includes(secret8)),
      false,
      "forbidden payoff title must never re-enter targetPayoffs",
    );
  } finally {
    canonicalStateService.getSnapshot = originalGetSnapshot;
  }

  // 2. Unified redacted projection: ZERO coexistence of [P01] and secret plaintext in full, incremental, AND repair modes
  const secretFact = "师父暗中勾结北境叛军";
  const protectedLedger = {
    id: "p-sec",
    ledgerKey: "师父暗中勾结北境叛军",
    title: "师父暗中勾结北境叛军",
    summary: "揭示师父暗中勾结北境叛军的密信",
    scopeType: "book",
    currentStatus: "overdue",
    targetStartChapterOrder: 30,
    targetEndChapterOrder: 50,
    firstSeenChapterOrder: 3,
    lastTouchedChapterOrder: 10,
    statusReason: "逾期未触碰师父暗中勾结北境叛军",
  };
  const writeContext = {
    bookContract: {
      title: "长夜试刀",
      narrativePov: "third_limited",
      toneGuardrails: [],
      hardConstraints: [],
    },
    povCharacterId: "hero-1",
    chapterMission: {
      title: "夜探渡口",
      objective: "调查账簿并靠近师父暗中勾结北境叛军的真相",
      summary: "主角探查渡口货仓",
      expectation: "制造紧张感",
      mustAdvance: ["查清货船去向", "触碰师父暗中勾结北境叛军"],
      mustPreserve: ["维持师徒表面信任"],
      riskNotes: ["不得提前暴露师父暗中勾结北境叛军"],
      taskSheet: "主线推进\n- 严禁透露师父暗中勾结北境叛军",
      hookTarget: "发现异样印记",
      targetWordCount: 3000,
    },
    nextAction: "write_chapter",
    readerExperience: {
      readerQuestion: "货船失踪背后是谁",
      promisedReward: "拿到半份船单",
      rewardLevel: "medium",
      protagonistWant: "查清真相",
      primaryResistance: "巡逻封锁",
      keyTurn: "老船工失踪",
      emotionalShift: "从疑虑到警觉",
      informationReveal: "不可揭示师父暗中勾结北境叛军",
      netChange: "拿到新线索",
      inheritedHookResponsibilities: ["回应师父暗中勾结北境叛军疑点"],
      endingHook: "窗外黑影掠过",
    },
    obligationContract: {
      mustHitNow: ["拿到半份船单", "触碰师父暗中勾结北境叛军"],
      mustPreserve: ["师徒表面信任"],
      requiredPayoffTouches: ["forbid: 师父暗中勾结北境叛军"],
      requiredCharacterAppearances: ["林秋"],
      requiredGoalChanges: ["试探师父暗中勾结北境叛军"],
      canDefer: ["师父暗中勾结北境叛军"],
      forbiddenCrossings: [secretFact],
    },
    payoffDirectives: [{
      title: "师父暗中勾结北境叛军",
      ledgerKey: "师父暗中勾结北境叛军",
      operation: "forbid",
      reason: "触及受保护秘密",
      forbiddenReveal: secretFact,
      setupChapterOrder: 3,
      setupAnchorExcerpt: "<setup_anchor>\n师父暗中勾结北境叛军密信\n</setup_anchor>",
      opaqueHandle: "P01",
    }],
    chapterStateGoal: {
      chapterId: "ch-50",
      chapterOrder: 50,
      summary: "推进渡口探查，不揭示师父暗中勾结北境叛军",
      targetConflicts: ["渡口封锁", "师父暗中勾结北境叛军"],
      targetRelationships: ["林秋与老船工"],
      targetPayoffs: [],
      targetPayoffDirectives: [],
      protectedSecrets: [secretFact],
    },
    protectedSecrets: [secretFact],
    scopedSecrets: [{ holderCharacterId: "master-1", holderCharacterName: "师父", fact: secretFact, status: "contained" }],
    chapterBoundary: {
      exclusiveEvent: "夜探渡口",
      entryState: "抵达码头",
      endingState: "撤离仓库",
      nextChapterEntryState: "次日对质",
      doNotCross: [secretFact],
      protectedReveals: [secretFact],
    },
    volumeWindow: {
      title: "第二卷",
      missionSummary: "揭开航运黑幕",
      pendingPayoffs: ["师父暗中勾结北境叛军", "失踪船工下落"],
      keyMilestoneGuards: [],
    },
    ledgerOverdueItems: [protectedLedger],
    ledgerUrgentItems: [protectedLedger],
    ledgerPendingItems: [protectedLedger],
    ledgerSummary: { pendingCount: 1, urgentCount: 1, overdueCount: 1, paidOffCount: 0, failedCount: 0 },
    participants: [{ id: "hero-1", name: "林秋", role: "主角" }],
    characterHardFacts: [],
    characterBehaviorGuides: [],
    activeRelationStages: [],
    pendingCandidateGuards: [],
    localStateSummary: "林秋正在码头调查 | 师父暗中勾结北境叛军",
    openConflictSummaries: ["渡口封锁", "师父暗中勾结北境叛军"],
    recentChapterSummaries: [],
    previousChapterTail: null,
    openingAntiRepeatHint: "",
    styleConstraints: [],
    continuationConstraints: [],
    ragFacts: [],
    completedMilestones: [],
    recentScenePatterns: [],
  };

  for (const mode of ["full", "incremental"]) {
    const blocks = buildChapterWriterContextBlocks(writeContext, { mode });
    const combined = blocks.map((b) => b.content).join("\n");
    assert.match(combined, /\[P01\]/, `mode=${mode} must preserve opaque handle [P01]`);
    assert.doesNotMatch(combined, /师父暗中勾结北境叛军/, `mode=${mode} must NEVER leak protected secret plaintext`);
    assert.doesNotMatch(combined, /北境叛军/, `mode=${mode} must NEVER leak secret fragment`);
  }

  const repairBlocks = buildChapterRepairContextBlocks({
    writeContext,
    issues: [{
      severity: "high",
      category: "coherence",
      evidence: "草稿影射了师父暗中勾结北境叛军",
      fixSuggestion: "删去关于师父暗中勾结北境叛军的描写",
    }],
    structureObligations: ["payoff directive: forbid 师父暗中勾结北境叛军 / protected: 师父暗中勾结北境叛军", "拿到半份船单"],
    allowedEditBoundaries: ["不得提前揭晓师父暗中勾结北境叛军", "保持渡口夜探节奏"],
    worldRules: [],
    historicalIssues: [],
  });
  const repairCombined = repairBlocks.map((b) => b.content).join("\n");
  assert.match(repairCombined, /\[P01\]/, "repair mode must preserve opaque handle [P01]");
  assert.doesNotMatch(repairCombined, /师父暗中勾结北境叛军/, "repair mode must NEVER leak protected secret plaintext");
  assert.doesNotMatch(repairCombined, /北境叛军/, "repair mode must NEVER leak secret fragment");
});

test("P1-02: PlannerService cache hash invalidates when volume revokes payoffPlans to [] and avoids cache thrash when planner adds extra plans", async () => {
  const original = {
    chapterFindFirst: prisma.chapter.findFirst,
    volumePlanVersionFindFirst: prisma.volumePlanVersion.findFirst,
  };
  const baseChapter = {
    order: 20,
    expectation: "渡口对质",
    targetWordCount: 3000,
    conflictLevel: 70,
    revealLevel: 50,
    mustAvoid: "无",
    taskSheet: "推进主线",
    sceneCards: null,
    hook: "门外异响",
  };
  const service = new PlannerService();
  let generateCalls = 0;
  let activeVolumePayoffPlans = [{ ledgerKey: "jade_origin", operation: "payoff", reason: "原定本章兑现" }];
  let cachedPlan = null;

  prisma.chapter.findFirst = async () => baseChapter;
  prisma.volumePlanVersion.findFirst = async () => ({
    id: "vpv-1",
    version: 1,
    contentJson: JSON.stringify({
      volumes: [{
        id: "v1",
        sortOrder: 1,
        title: "第一卷",
        chapters: [{
          id: "vc-20",
          chapterId: "ch-20",
          chapterOrder: 20,
          title: "渡口对质",
          summary: "本章摘要",
          payoffRefs: activeVolumePayoffPlans.map((p) => p.ledgerKey),
          payoffPlans: activeVolumePayoffPlans,
        }],
      }],
    }),
  });
  service.getChapterPlan = async () => cachedPlan;
  service.generateChapterPlan = async () => {
    generateCalls += 1;
    return { id: `fresh-plan-${generateCalls}`, scenes: [{ id: "s1" }] };
  };

  try {
    // 1. Volume has [jade_origin: payoff], planner also added [extra_seed: seed].
    // Hash is built STRICTLY from contractPayoffPlans ([jade_origin: payoff]) -> cache HIT (no thrash)!
    const initialHash = buildChapterExecutionContractHash({
      ...baseChapter,
      payoffPlans: activeVolumePayoffPlans,
    });
    cachedPlan = {
      id: "cached-1",
      scenes: [{ id: "s1" }],
      rawPlanJson: JSON.stringify({
        executionContractHash: initialHash,
        payoffDecisionEvaluated: true,
        contractPayoffPlans: activeVolumePayoffPlans,
        payoffPlans: [
          ...activeVolumePayoffPlans,
          { ledgerKey: "extra_seed", operation: "seed", reason: "规划新增支线" },
        ],
      }),
    };
    assert.equal(readPlanContractPayoffPlans(cachedPlan.rawPlanJson).length, 1);

    const hit = await service.ensureChapterPlan("n1", "ch-20");
    assert.equal(hit.id, "cached-1", "extra planner payoffPlans must NOT cause spurious cache thrash");
    assert.equal(generateCalls, 0);

    // 2. Now volume REVOKES authorization by clearing payoffPlans to [] -> MUST invalidate cache and regenerate!
    activeVolumePayoffPlans = [];
    const refreshed = await service.ensureChapterPlan("n1", "ch-20");
    assert.equal(generateCalls, 1, "revoking volume payoffPlans to [] MUST invalidate cached plan");
    assert.equal(refreshed.id, "fresh-plan-1");
  } finally {
    prisma.chapter.findFirst = original.chapterFindFirst;
    prisma.volumePlanVersion.findFirst = original.volumePlanVersionFindFirst;
  }
});

test("P1-03: buildPlannerPayoffLedgerContext exposes real ledgerKey/status/window and validatePlannerPayoffPlans rejects hallucinated or closed keys", () => {
  const ledger = {
    summary: { totalCount: 3, pendingCount: 1, urgentCount: 0, overdueCount: 1, paidOffCount: 1, failedCount: 0 },
    items: [
      {
        ledgerKey: "jade-origin",
        title: "玄鸟玉佩来历",
        summary: "第3章拾得半块玉佩",
        currentStatus: "overdue",
        statusReason: "已逾期",
        targetStartChapterOrder: 10,
        targetEndChapterOrder: 20,
        lastTouchedChapterOrder: 3,
      },
      {
        ledgerKey: "dock_debt",
        title: "码头旧债",
        summary: "老船工欠下黑市债务",
        currentStatus: "pending_payoff",
        statusReason: null,
        targetStartChapterOrder: 18,
        targetEndChapterOrder: 25,
        lastTouchedChapterOrder: 15,
      },
      {
        ledgerKey: "closed_clue",
        title: "已兑现旧线索",
        summary: "已完成",
        currentStatus: "paid_off",
        statusReason: null,
        targetStartChapterOrder: 1,
        targetEndChapterOrder: 10,
        lastTouchedChapterOrder: 10,
      },
    ],
  };

  const contextText = buildPlannerPayoffLedgerContext(ledger, 20);
  assert.match(contextText, /\[ledgerKey=jade-origin\]/);
  assert.match(contextText, /\[ledgerKey=dock_debt\]/);
  assert.match(contextText, /status=overdue/);
  assert.match(contextText, /窗口=10-20/);

  const validated = validatePlannerPayoffPlans([
    { ledgerKey: "JADE-ORIGIN", operation: "payoff", reason: "正式兑现玉佩身世" },
    { ledgerKey: "hallucinated_key", operation: "payoff", reason: "编造的 key 必须丢弃" },
    { ledgerKey: "closed_clue", operation: "touch", reason: "已兑现伏笔禁止继续操作" },
    { ledgerKey: "closed_clue", operation: "seed", reason: "已兑现伏笔禁止重复 seed" },
    { ledgerKey: "brand_new_hook", operation: "seed", reason: "本章新埋设一条新伏笔" },
  ], ledger.items);

  assert.deepEqual(
    validated.map((item) => ({ ledgerKey: item.ledgerKey, operation: item.operation })),
    [
      { ledgerKey: "jade-origin", operation: "payoff" },
      { ledgerKey: "brand_new_hook", operation: "seed" },
    ],
  );
});
