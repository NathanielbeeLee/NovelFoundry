const test = require("node:test");
const assert = require("node:assert/strict");

const {
  GenerationDecisionEngine,
} = require("../dist/services/novel/production/GenerationDecisionEngine.js");
const {
  buildReplanDecision,
} = require("../dist/services/planner/replanDecision.js");

function createSnapshot(overrides = {}) {
  return {
    novelId: "novel-1",
    sourceSnapshotId: "snapshot-1",
    scopeLabel: "chapter:5",
    bookContract: {
      title: "Test Novel",
      genre: "urban",
      targetAudience: null,
      sellingPoint: null,
      first30ChapterPromise: null,
      readingPromise: null,
      protagonistFantasy: null,
      coreSellingPoint: null,
      chapter3Payoff: null,
      chapter10Payoff: null,
      chapter30Payoff: null,
      escalationLadder: null,
      relationshipMainline: null,
      toneGuardrails: [],
      hardConstraints: [],
    },
    worldState: null,
    characters: [{
      characterId: "char-1",
      name: "Hero",
      role: "lead",
      currentGoal: "win ground",
      currentState: "under pressure",
      currentPressure: null,
      currentSecret: null,
      emotion: null,
      knownFacts: [],
      relationStageLabels: [],
      summary: null,
      lastEventSummary: null,
    }],
    narrative: {
      currentVolumeId: "volume-1",
      currentVolumeTitle: "Counterattack",
      currentChapterId: "chapter-5",
      currentChapterOrder: 5,
      currentChapterGoal: "push the visible gain",
      currentPhase: "chapter_progression",
      openConflicts: [],
      pendingPayoffs: [],
      urgentPayoffs: [],
      overduePayoffs: [],
      publicKnowledge: [],
      hiddenKnowledge: [],
      suspenseThreads: [],
      ...overrides.narrative,
    },
    timeline: [],
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

test("GenerationDecisionEngine prefers review hold when pending proposals exist", () => {
  const engine = new GenerationDecisionEngine();
  const action = engine.decideNextAction({
    snapshot: createSnapshot(),
    pendingReviewProposalCount: 2,
    hasRepairableDraft: true,
  });
  assert.equal(action, "hold_for_review");
});

test("GenerationDecisionEngine repairs existing draft issues before holding for proposal review", () => {
  const engine = new GenerationDecisionEngine();
  const action = engine.decideNextAction({
    snapshot: createSnapshot(),
    pendingReviewProposalCount: 2,
    openAuditIssueCount: 1,
    hasRepairableDraft: true,
  });
  assert.equal(action, "repair_existing_chapter");
});

test("GenerationDecisionEngine auto-repairs pending proposals during full-book autopilot", () => {
  const engine = new GenerationDecisionEngine();
  const action = engine.decideNextAction({
    snapshot: createSnapshot(),
    policy: {
      kickoffMode: "director_start",
      advanceMode: "full_book_autopilot",
      reviewCheckpoints: [],
    },
    pendingReviewProposalCount: 2,
    hasRepairableDraft: true,
  });
  assert.equal(action, "repair_existing_chapter");
});

test("GenerationDecisionEngine keeps writing when pending proposals belong to a blank chapter", () => {
  const engine = new GenerationDecisionEngine();
  const action = engine.decideNextAction({
    snapshot: createSnapshot(),
    pendingReviewProposalCount: 2,
    hasRepairableDraft: false,
  });
  assert.equal(action, "write_chapter");
});

test("GenerationDecisionEngine advances overdue payoffs without triggering global stop_for_replan", () => {
  const engine = new GenerationDecisionEngine();
  const overduePayoffs = Array.from({ length: 50 }, (_, index) => ({
    id: `payoff-${index + 1}`,
    ledgerKey: `payoff-${index + 1}`,
    title: `overdue thread ${index + 1}`,
    summary: "still not paid off",
    scopeType: "chapter",
    currentStatus: "overdue",
    targetStartChapterOrder: 4,
    targetEndChapterOrder: 5,
    firstSeenChapterOrder: 2,
    lastTouchedChapterOrder: 4,
    lastTouchedChapterId: "chapter-4",
    setupChapterId: "chapter-2",
    payoffChapterId: null,
    statusReason: "reader payoff overdue",
    confidence: 0.9,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }));
  const snapshot = createSnapshot({
    narrative: { overduePayoffs },
  });
  const action = engine.decideNextAction({ snapshot });
  assert.equal(action, "advance_payoff");

  const replan = buildReplanDecision({
    chapterOrder: 5,
    nextAction: action,
    snapshot,
    ledgerSummary: {
      totalCount: 50,
      pendingCount: 0,
      urgentCount: 0,
      overdueCount: 50,
      paidOffCount: 0,
      failedCount: 0,
      updatedAt: new Date().toISOString(),
    },
  });
  assert.equal(replan.recommended, false);
  assert.equal(replan.action, "continue_with_warning");
  assert.notEqual(replan.action, "stop_for_replan");

  const stageReviewAction = engine.decideNextAction({
    snapshot,
    policy: { advanceMode: "stage_review" },
  });
  assert.equal(stageReviewAction, "hold_for_review");
});
