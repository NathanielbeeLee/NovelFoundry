const test = require("node:test");
const assert = require("node:assert/strict");

const {
  resolveAuthorizedChapterPayoffDirectives,
} = require("../dist/services/novel/production/domain/payoffDirectiveAuthorization.js");
const {
  createVolumeChapterBeatBlockSchema,
} = require("../dist/services/novel/volume/schemas/volumePlanSchemas.js");
const {
  createChapterBoundarySchema,
} = require("../dist/services/novel/volume/chapterDetail/chapterDetailSchemas.js");
const {
  buildChapterExecutionContractHash,
  readPlanPayoffPlans,
} = require("../dist/services/planner/plannerPersistence.js");
const {
  stringifyPayoffText,
} = require("../dist/services/novel/artifacts/domain/ChapterArtifactMapping.js");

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
