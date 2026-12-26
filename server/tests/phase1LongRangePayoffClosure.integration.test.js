const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { prisma } = require("../dist/db/prisma.js");
const { AppError } = require("../dist/middleware/errorHandler.js");
const { buildContentHash } = require("../dist/services/novel/artifacts/domain/ChapterSourceIdentity.js");
const {
  resolveStage1PayoffLedgerKey,
} = require("../dist/services/novel/artifacts/domain/ChapterArtifactMapping.js");
const {
  ChapterArtifactStore,
} = require("../dist/services/novel/artifacts/infrastructure/ChapterArtifactStore.js");
const {
  projectPayoffRowsForChapterOrder,
} = require("../dist/services/payoff/domain/payoffTemporalScope.js");
const {
  PayoffLedgerSyncService,
} = require("../dist/services/payoff/PayoffLedgerSyncService.js");
const {
  buildVerifiedSetupAnchor,
  computePayoffDormancyHealth,
  isUserRetiredPayoff,
  mergePayoffEvidenceWithHostMetadata,
  readVerifiedSetupAnchorExcerpt,
  splitPayoffEvidenceAndHostMetadata,
} = require("../dist/services/payoff/domain/payoffHostMetadata.js");
const {
  buildBoundedReconcileWindow,
  loadFoldedForeshadowsForStage2,
  restoreUserRetiredPayoffLedgerItem,
  retirePayoffLedgerItemByUser,
  syncWindowedLedgerOpenConflicts,
} = require("../dist/services/payoff/domain/payoffReconcileWindow.js");
const {
  buildSyntheticPayoffIssues,
  mapPayoffLedgerRow,
  resolvePayoffLedgerSyncLedgerKey,
} = require("../dist/services/payoff/payoffLedgerShared.js");
const {
  buildVolumeCarryoverContext,
  resolveVolumeTemporalBoundaryOrder,
} = require("../dist/services/novel/volume/carryover/VolumeCarryoverService.js");
const {
  resolveAuthorizedChapterPayoffDirectives,
} = require("../dist/services/novel/production/domain/payoffDirectiveAuthorization.js");
const {
  rankCharactersByRelevance,
  rankConflictsByRelevance,
  rankForeshadowsByRelevance,
} = require("../dist/services/novel/production/domain/contextRelevanceRanking.js");
const {
  formatPayoffDirectiveForPrompt,
} = require("../dist/prompting/prompts/novel/context/povKnowledgePolicy.js");

test("Phase 1 P2-P4: UTF-16 setup_anchor verifies exact excerptHash, catches whitespace shift, and strips __hostMeta from public evidence", () => {
  const ch3Prose = "雨夜古庙，林风拾起那半块刻着玄鸟纹的旧玉佩，指腹触到背面一道细小裂口。";
  const quote = "半块刻着玄鸟纹的旧玉佩，指腹触到背面一道细小裂口";
  const hash = buildContentHash(ch3Prose);
  const anchor = buildVerifiedSetupAnchor({
    chapterId: "ch-3",
    chapterOrder: 3,
    chapterContent: ch3Prose,
    sourceContentHash: hash,
    candidateExcerpt: quote,
  });
  assert.ok(anchor);
  assert.equal(anchor.__hostMeta, "setup_anchor");

  // Exact match succeeds and returns Trim-Then-Delimit wrapped anchor
  const verified = readVerifiedSetupAnchorExcerpt({ anchor, chapterContent: ch3Prose });
  assert.ok(verified);
  assert.ok(verified.startsWith("<setup_anchor>\n"));
  assert.ok(verified.endsWith("\n</setup_anchor>"));
  assert.match(verified, /玄鸟纹/);

  // Adding a leading newline preserves normalized buildContentHash, yet excerptHash catches offset shift!
  const shiftedProse = `\n\n${ch3Prose}`;
  assert.equal(buildContentHash(shiftedProse), hash);
  assert.equal(readVerifiedSetupAnchorExcerpt({ anchor, chapterContent: shiftedProse }), null);

  // Ambiguous duplicate quotes are rejected
  const dupProse = `${quote}……后来他又看见${quote}`;
  assert.equal(buildVerifiedSetupAnchor({
    chapterId: "ch-3",
    chapterOrder: 3,
    chapterContent: dupProse,
    sourceContentHash: buildContentHash(dupProse),
    candidateExcerpt: quote,
  }), null);

  // Public evidence mapping strips __hostMeta without breaking PayoffLedgerEvidence contract
  const mergedJson = mergePayoffEvidenceWithHostMetadata({
    nextPublicEvidence: [{ summary: "第三章拾得半块玄鸟玉佩", chapterId: "ch-3", chapterOrder: 3 }],
    previousRawEvidenceJson: null,
    additionalAnchors: [anchor],
  });
  const mapped = mapPayoffLedgerRow({
    id: "p1",
    novelId: "n1",
    ledgerKey: "jade_origin",
    title: "玄鸟玉佩来历",
    summary: "半块玉佩背后隐藏灭门真相",
    scopeType: "book",
    currentStatus: "setup",
    targetStartChapterOrder: 60,
    targetEndChapterOrder: 80,
    firstSeenChapterOrder: 3,
    lastTouchedChapterOrder: 3,
    lastTouchedChapterId: "ch-3",
    setupChapterId: "ch-3",
    payoffChapterId: null,
    lastSnapshotId: null,
    sourceRefsJson: "[]",
    evidenceJson: mergedJson,
    riskSignalsJson: "[]",
    statusReason: null,
    confidence: 0.9,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  assert.equal(mapped.evidence.length, 1);
  assert.equal(mapped.evidence[0].summary, "第三章拾得半块玄鸟玉佩");
  assert.equal(splitPayoffEvidenceAndHostMetadata(mergedJson).setupAnchors.length, 1);
});

test("Phase 1 P2-P4: POV-protected Chinese semantic ledgerKey renders strictly as opaque [P01] handle with zero leakage", () => {
  const secretPayoff = {
    id: "p-secret",
    ledgerKey: "师父暗中勾结北境叛军",
    title: "师父暗中勾结北境叛军",
    summary: "揭示师父暗中勾结北境叛军",
    currentStatus: "pending_payoff",
    targetStartChapterOrder: 40,
    targetEndChapterOrder: 80,
    firstSeenChapterOrder: 3,
    lastTouchedChapterOrder: 10,
    statusReason: null,
  };
  const directives = resolveAuthorizedChapterPayoffDirectives({
    chapterOrder: 50,
    overduePayoffs: [],
    urgentPayoffs: [secretPayoff],
    pendingPayoffs: [],
    protectedSecrets: ["师父暗中勾结北境叛军"],
    authorizedPayoffPlans: [{
      ledgerKey: "师父暗中勾结北境叛军",
      operation: "payoff",
      reason: "尝试揭露师父暗中勾结北境叛军",
    }],
  });
  assert.equal(directives[0].operation, "forbid");
  assert.equal(directives[0].opaqueHandle, "P01");

  const line = formatPayoffDirectiveForPrompt(directives[0], {
    enforcePovIsolation: true,
    withheldSecrets: ["师父暗中勾结北境叛军"],
  });
  assert.match(line, /^-\s*\[P01\]\s*受保护悬念线索 \[forbid\]/);
  assert.doesNotMatch(line, /师父/);
  assert.doesNotMatch(line, /北境叛军/);
});

test("Phase 1 P2-P4: dormancy health distinguishes planned long-arc dormancy vs true dormant thread and ambiguous titles never auto-merge", () => {
  const plannedLongArc = computePayoffDormancyHealth({
    scopeType: "book",
    currentStatus: "setup",
    firstSeenChapterOrder: 5,
    lastTouchedChapterOrder: 5,
    targetStartChapterOrder: 150,
    targetEndChapterOrder: 200,
    currentChapterOrder: 60,
  });
  assert.equal(plannedLongArc.level, "planned_dormant");

  const trulyDormant = computePayoffDormancyHealth({
    scopeType: "book",
    currentStatus: "hinted",
    firstSeenChapterOrder: 5,
    lastTouchedChapterOrder: 5,
    targetStartChapterOrder: 20,
    targetEndChapterOrder: 120,
    currentChapterOrder: 45,
  });
  assert.equal(trulyDormant.level, "dormant");
  assert.equal(trulyDormant.chaptersSinceLastTouch, 40);

  // Ambiguous multi-candidate title must NOT auto-merge onto candidate[0]
  const resolvedKey = resolvePayoffLedgerSyncLedgerKey(
    {
      ledgerKey: "vol3_letter",
      title: "神秘来信",
      currentStatus: "setup",
      targetStartChapterOrder: 80,
      targetEndChapterOrder: 95,
      riskSignals: [],
    },
    [
      { ledgerKey: "vol1_letter", title: "神秘来信", currentStatus: "setup", targetStartChapterOrder: 1, targetEndChapterOrder: 20, lastTouchedChapterOrder: 4, updatedAt: new Date() },
      { ledgerKey: "vol2_letter", title: "神秘来信", currentStatus: "hinted", targetStartChapterOrder: 30, targetEndChapterOrder: 50, lastTouchedChapterOrder: 35, updatedAt: new Date() },
    ],
  );
  assert.equal(resolvedKey, "vol3_letter");
});

test("Phase 1 P2-P4: relevance ranking prioritizes chapter participants and authorized payoffs over array order", () => {
  const chars = Array.from({ length: 12 }, (_, idx) => ({
    characterId: `c-${idx + 1}`,
    name: `人物${idx + 1}`,
    summary: `状态${idx + 1}`,
  }));
  const rankedChars = rankCharactersByRelevance(chars, { participantIds: ["c-11"], participantNames: ["人物10"] }, 4);
  assert.equal(rankedChars[0].characterId, "c-11");
  assert.equal(rankedChars[1].characterId, "c-10");

  const payoffs = Array.from({ length: 12 }, (_, idx) => ({
    ledgerKey: `p-${idx + 1}`,
    title: `伏笔${idx + 1}`,
    currentStatus: "setup",
  }));
  const rankedPayoffs = rankForeshadowsByRelevance(payoffs, { authorizedLedgerKeys: ["p-12"] }, 4);
  assert.equal(rankedPayoffs[0].ledgerKey, "p-12");

  const conflicts = [
    { title: "远处琐事", severity: "low", affectedCharacterIds: ["c-1"] },
    { title: "关键人物危机", severity: "high", affectedCharacterIds: ["c-11"] },
  ];
  const rankedConflicts = rankConflictsByRelevance(conflicts, { participantIds: ["c-11"] }, 1);
  assert.equal(rankedConflicts[0].title, "关键人物危机");
});

test("Phase 1 P2-P4: Volume carryover temporal isolation (Ch. 90 paid_off stays open for Vol. 2 Ch. 40 without leaking answer), boundary Stage 2 overlay, out-of-window preservation, and user retirement lock", async () => {
  // 1. Out-of-window open items stay untouched and retired items stay locked
  const volumeRows = [
    { id: "v1", sortOrder: 1, title: "第一卷", summary: null, openPayoffsJson: "[]", chapters: [{ id: "c3", chapterOrder: 3, title: "雨夜", summary: null, payoffRefsJson: JSON.stringify(["far_arc_200"]) }] },
    { id: "v2", sortOrder: 2, title: "第二卷", summary: null, openPayoffsJson: "[]", chapters: [{ id: "c40", chapterOrder: 40, title: "暗涌", summary: null, payoffRefsJson: "[]" }] },
    { id: "v3", sortOrder: 3, title: "第三卷", summary: null, openPayoffsJson: "[]", chapters: [{ id: "c80", chapterOrder: 80, title: "破局", summary: null, payoffRefsJson: JSON.stringify(["vol3_key"]) }] },
  ];
  const retiredEvidence = mergePayoffEvidenceWithHostMetadata({
    nextPublicEvidence: [{ summary: "旧支线", chapterOrder: 5 }],
    setUserRetirement: { __hostMeta: "user_retirement", retiredAt: new Date().toISOString(), reason: "作者弃线" },
  });
  const existingRows = [
    { id: "r1", ledgerKey: "far_arc_200", title: "远期终局秘钥", summary: "第200章揭晓", currentStatus: "setup", targetStartChapterOrder: 180, targetEndChapterOrder: 200, firstSeenChapterOrder: 3, lastTouchedChapterOrder: 3, setupChapterId: "c3", payoffChapterId: null, evidenceJson: "[]" },
    { id: "r2", ledgerKey: "vol3_key", title: "第三卷主线悬念", summary: "第80章收束", currentStatus: "pending_payoff", targetStartChapterOrder: 70, targetEndChapterOrder: 85, firstSeenChapterOrder: 65, lastTouchedChapterOrder: 78, setupChapterId: null, payoffChapterId: null, evidenceJson: "[]" },
    { id: "r3", ledgerKey: "retired_key", title: "已弃旧线", summary: "弃线", currentStatus: "failed", targetStartChapterOrder: null, targetEndChapterOrder: null, firstSeenChapterOrder: 5, lastTouchedChapterOrder: 5, setupChapterId: null, payoffChapterId: null, evidenceJson: retiredEvidence },
  ];
  const win = buildBoundedReconcileWindow({
    volumeRows,
    existingRows,
    chapterOrder: 80,
    parsePayoffRefs: (j) => JSON.parse(j || "[]"),
    compactText: (v) => (v ?? "").trim(),
  });
  assert.equal(win.windowedLedgerKeys.has("vol3_key"), true);
  assert.equal(win.windowedLedgerKeys.has("far_arc_200"), false, "far Ch. 3->200 arc must remain out-of-window at Ch. 80");
  assert.equal(win.retiredLedgerKeys.has("retired_key"), true);
  assert.match(win.existingLedgerIndexText, /far_arc_200.*out_of_window_preserve/);
  assert.match(win.existingLedgerIndexText, /retired_key\(人工弃线\)/);

  // 2. Windowed OpenConflict sync never resolves out-of-window conflicts
  const resolvedIds = [];
  await syncWindowedLedgerOpenConflicts({
    novelId: "n1",
    items: [],
    scopedLedgerKeys: new Set(["vol3_key"]),
    dbClient: {
      openConflict: {
        findMany: async () => ([
          { id: "oc-far", conflictKey: "payoff:far_arc_200:payoff_missing_progress" },
          { id: "oc-in", conflictKey: "payoff:vol3_key:payoff_missing_progress" },
        ]),
        updateMany: async ({ where }) => {
          if (where.id?.in) resolvedIds.push(...where.id.in);
          return { count: 1 };
        },
        create: async () => ({}),
      },
    },
  });
  assert.deepEqual(resolvedIds, ["oc-in"], "out-of-window OpenConflict oc-far must NOT be touched");

  // 3. Volume carryover temporal isolation: Ch. 90 paid_off reverts to open when regenerating Vol. 2 (boundary Ch. 40)
  const mockDb = {
    chapter: {
      findMany: async ({ where }) => {
        const all = [
          { id: "ch-3", order: 3 },
          { id: "ch-39", order: 39 },
          { id: "ch-40", order: 40 },
          { id: "ch-90", order: 90 },
        ];
        if (where?.id?.in) return all.filter((c) => where.id.in.includes(c.id));
        return all;
      },
    },
    payoffLedgerItem: {
      findMany: async () => ([
        {
          id: "p-jade",
          ledgerKey: "jade_origin",
          title: "玉佩来历",
          summary: "第90章已揭晓答案是皇室信物",
          scopeType: "book",
          currentStatus: "paid_off",
          targetStartChapterOrder: 60,
          targetEndChapterOrder: 90,
          firstSeenChapterOrder: 3,
          lastTouchedChapterOrder: 90,
          lastTouchedChapterId: "ch-90",
          setupChapterId: "ch-3",
          payoffChapterId: "ch-90",
          sourceRefsJson: "[]",
          evidenceJson: JSON.stringify([
            { summary: "第3章拾得半块玉佩", chapterId: "ch-3", chapterOrder: 3 },
            { summary: "第90章确认是皇室信物", chapterId: "ch-90", chapterOrder: 90 },
          ]),
          riskSignalsJson: "[]",
          statusReason: "第90章已兑现",
        },
        {
          id: "p-retired",
          ledgerKey: "retired_key",
          title: "已弃旧线",
          summary: "不再推进",
          scopeType: "volume",
          currentStatus: "failed",
          targetStartChapterOrder: 10,
          targetEndChapterOrder: 30,
          firstSeenChapterOrder: 5,
          lastTouchedChapterOrder: 5,
          lastTouchedChapterId: null,
          setupChapterId: null,
          payoffChapterId: null,
          sourceRefsJson: "[]",
          evidenceJson: retiredEvidence,
          riskSignalsJson: "[]",
          statusReason: "弃线",
        },
      ]),
    },
    storyStateSnapshot: { findMany: async () => [] },
    novelHistoryBoundary: { findMany: async () => [] },
  };
  const volumes = [
    { id: "v1", sortOrder: 1, title: "第一卷", chapters: [{ id: "vc1", chapterId: "ch-3", chapterOrder: 1 }, { id: "vc39", chapterId: "ch-39", chapterOrder: 39 }] },
    { id: "v2", sortOrder: 2, title: "第二卷", chapters: [{ id: "vc40", chapterId: "ch-40", chapterOrder: 40 }] },
  ];
  const boundary = await resolveVolumeTemporalBoundaryOrder({ novelId: "n1", volumes, targetVolumeId: "v2", db: mockDb });
  assert.equal(boundary, 40);
  const carryover = await buildVolumeCarryoverContext({ novelId: "n1", volumes, targetVolumeId: "v2", db: mockDb });
  assert.ok(carryover.payoffCarryoverBlock);
  assert.match(carryover.payoffCarryoverBlock.content, /jade_origin/);
  assert.doesNotMatch(carryover.payoffCarryoverBlock.content, /皇室信物/, "Ch. 90 reveal must never leak into Vol. 2 Ch. 40 carryover");
  assert.doesNotMatch(carryover.payoffCarryoverBlock.content, /retired_key/, "User-retired payoff must stay out of carryover");

  // 4. User retirement & explicit restore lifecycle (P1-05 Novel lock + P1-06 exact conflict match & 409 guard)
  const storeRow = {
    id: "r-retire",
    novelId: "n1",
    ledgerKey: "a",
    currentStatus: "pending_payoff",
    statusReason: null,
    riskSignalsJson: JSON.stringify([{ code: "payoff_missing_progress", severity: "medium", summary: "滞后" }]),
    evidenceJson: JSON.stringify([{ summary: "第10章埋笔", chapterOrder: 10 }]),
  };
  const callOrder = [];
  const resolvedConflictIds = [];
  const retireDb = {
    $executeRaw: async () => {
      callOrder.push("lock_novel");
      return 1;
    },
    payoffLedgerItem: {
      findUnique: async () => {
        callOrder.push("find_payoff");
        return storeRow;
      },
      update: async ({ data }) => {
        Object.assign(storeRow, data);
        return storeRow;
      },
    },
    openConflict: {
      findMany: async () => ([
        { id: "oc-exact", conflictKey: "payoff:a:payoff_overdue" },
        { id: "oc-prefix-sibling", conflictKey: "payoff:a:b:payoff_overdue" },
      ]),
      updateMany: async (args) => {
        if (args.where?.id?.in) resolvedConflictIds.push(...args.where.id.in);
        return { count: 1 };
      },
    },
  };
  assert.equal(await retirePayoffLedgerItemByUser({ novelId: "n1", ledgerKey: "a", reason: "改纲砍掉", db: retireDb }), true);
  assert.deepEqual(callOrder.slice(0, 2), ["lock_novel", "find_payoff"], "P1-05: retire MUST lock Novel row before reading payoff row");
  assert.equal(storeRow.currentStatus, "failed");
  assert.equal(storeRow.riskSignalsJson, "[]", "P1-06: retire must clear stale riskSignalsJson");
  assert.equal(isUserRetiredPayoff(storeRow.evidenceJson), true);
  assert.deepEqual(resolvedConflictIds, ["oc-exact"], "P1-06: retiring key 'a' MUST NOT close sibling conflict 'payoff:a:b:...'");

  callOrder.length = 0;
  assert.equal(await restoreUserRetiredPayoffLedgerItem({ novelId: "n1", ledgerKey: "a", db: retireDb }), true);
  assert.deepEqual(callOrder.slice(0, 2), ["lock_novel", "find_payoff"], "P1-05: restore MUST lock Novel row before reading payoff row");
  assert.equal(storeRow.currentStatus, "pending_payoff");
  assert.equal(isUserRetiredPayoff(storeRow.evidenceJson), false);

  // P1-06: restoring non-user-retired rows (paid_off or system-failed) MUST reject with 409!
  storeRow.currentStatus = "paid_off";
  await assert.rejects(
    () => restoreUserRetiredPayoffLedgerItem({ novelId: "n1", ledgerKey: "a", db: retireDb }),
    (err) => err instanceof AppError && err.statusCode === 409,
  );
  storeRow.currentStatus = "failed"; // system-failed without __hostMeta: "user_retirement"
  await assert.rejects(
    () => restoreUserRetiredPayoffLedgerItem({ novelId: "n1", ledgerKey: "a", db: retireDb }),
    (err) => err instanceof AppError && err.statusCode === 409,
  );

  // 5. Stage 2 sequential history boundary overlay: Ch. 25 overlays verified Stage 1 snapshot without advancing boundary
  const ch25Content = "第二十五章新正文：玉佩裂口对上了密室石门。";
  const stage2Db = {
    novelHistoryBoundary: {
      findMany: async () => ([{
        id: "b1",
        novelId: "n1",
        boundaryRevision: 1,
        editedChapterOrder: 20,
        status: "active",
        cutoffVerdict: "changed",
        validatedThroughOrder: 24,
      }]),
    },
    storyStateSnapshot: {
      findMany: async () => [],
      findUnique: async ({ where }) => (where.id === "snap-ch25" ? {
        id: "snap-ch25",
        novelId: "n1",
        sourceChapterId: "ch-25",
        summary: "第25章重建摘要",
        sourceChapter: { id: "ch-25", order: 25, title: "石门", content: ch25Content },
        foreshadowStates: [{ title: "玄鸟玉佩", status: "pending_payoff", summary: "石门开启", setupChapterId: "ch-3", payoffChapterId: null }],
      } : null),
    },
    chapter: { findMany: async () => [] },
  };
  const foldedStage2 = await loadFoldedForeshadowsForStage2({
    novelId: "n1",
    chapterOrder: 25,
    sourceChapterId: "ch-25",
    expectedContentHash: buildContentHash(ch25Content),
    stage1StateSnapshotId: "snap-ch25",
    db: stage2Db,
  });
  assert.equal(foldedStage2.latestSnapshotId, "snap-ch25");
  assert.equal(foldedStage2.foreshadowStates.length, 1);
  assert.equal(foldedStage2.foreshadowStates[0].title, "玄鸟玉佩");
});

test("P1-04, P1-06, P1-07: uncapped Stage 2 identity index, strict out-of-window write guard, retirement temporal non-resurrection, and hyphenated Stage 1 key match", async () => {
  // 1. P1-04: 105 open rows + 75 closed rows -> ALL 180 keys appear in compact identity index,
  // while windowedLedgerKeys stays strictly bounded <= 60!
  const manyOpen = Array.from({ length: 105 }, (_, idx) => ({
    id: `open-${idx + 1}`,
    ledgerKey: `open_thread_${idx + 1}`,
    title: `未结伏笔${idx + 1}`,
    summary: `摘要${idx + 1}`,
    currentStatus: idx < 5 ? "overdue" : "pending_payoff",
    targetStartChapterOrder: 20,
    targetEndChapterOrder: 90,
    firstSeenChapterOrder: 5,
    lastTouchedChapterOrder: 60 + (idx % 20),
    setupChapterId: null,
    payoffChapterId: null,
    evidenceJson: "[]",
  }));
  const manyClosed = Array.from({ length: 75 }, (_, idx) => ({
    id: `closed-${idx + 1}`,
    ledgerKey: `closed_thread_${idx + 1}`,
    title: `已结伏笔${idx + 1}`,
    summary: "已完结",
    currentStatus: "paid_off",
    targetStartChapterOrder: 1,
    targetEndChapterOrder: 30,
    firstSeenChapterOrder: 1,
    lastTouchedChapterOrder: 25,
    setupChapterId: null,
    payoffChapterId: null,
    evidenceJson: "[]",
  }));
  const bounded = buildBoundedReconcileWindow({
    volumeRows: [],
    existingRows: [...manyOpen, ...manyClosed],
    chapterOrder: 80,
    parsePayoffRefs: () => [],
    compactText: (v) => (v ?? "").trim(),
  });
  assert.ok(bounded.windowedLedgerKeys.size <= 60, `windowedLedgerKeys must be bounded <= 60, got ${bounded.windowedLedgerKeys.size}`);
  assert.match(bounded.existingLedgerIndexText, /key=open_thread_105\b/, "open item #105 must NOT be truncated from identity index");
  assert.match(bounded.existingLedgerIndexText, /closed_thread_75\(paid_off\)/, "closed item #75 must NOT be truncated from identity index");

  // 2. P1-04: PayoffLedgerSyncService skips AI mutations targeting existing out-of-window rows
  const promptRunner = require("../dist/prompting/core/promptRunner.js");
  const originalRun = promptRunner.runStructuredPrompt;
  const originalPrisma = {
    transaction: prisma.$transaction,
    chapterFindMany: prisma.chapter.findMany,
  };
  const upsertedKeys = [];
  const syncService = new PayoffLedgerSyncService();
  const farRow = {
    id: "row-far",
    novelId: "n1",
    ledgerKey: "far_arc_200",
    title: "终局大伏笔",
    summary: "第200章揭晓",
    scopeType: "book",
    currentStatus: "setup",
    targetStartChapterOrder: 180,
    targetEndChapterOrder: 200,
    firstSeenChapterOrder: 3,
    lastTouchedChapterOrder: 3,
    lastTouchedChapterId: null,
    setupChapterId: null,
    payoffChapterId: null,
    lastSnapshotId: null,
    sourceRefsJson: "[]",
    evidenceJson: "[]",
    riskSignalsJson: "[]",
    statusReason: null,
    confidence: 0.9,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };
  const inWinRow = {
    ...farRow,
    id: "row-in",
    ledgerKey: "vol3_active",
    title: "当前卷悬念",
    currentStatus: "pending_payoff",
    targetStartChapterOrder: 70,
    targetEndChapterOrder: 85,
    lastTouchedChapterOrder: 78,
  };
  syncService.loadLedgerRows = async () => [farRow, inWinRow];
  syncService.buildSyncPromptInput = async () => ({
    chapterOrder: 80,
    latestSnapshotId: "snap-80",
    windowedLedgerKeys: new Set(["vol3_active"]),
    retiredLedgerKeys: new Set(),
    foldedTouchedTitles: new Set(),
    promptInput: { bookContractPayoffs: [] },
  });
  syncService.syncLedgerOpenConflicts = async () => {};
  prisma.chapter.findMany = async () => [{ id: "ch-80", order: 80 }];
  promptRunner.runStructuredPrompt = async () => ({
    output: {
      items: [
        {
          ledgerKey: "far_arc_200",
          title: "终局大伏笔",
          summary: "AI 在缺少证据情况下误改为 failed",
          scopeType: "book",
          currentStatus: "failed",
          sourceRefs: [],
          evidence: [],
          riskSignals: [],
        },
        {
          ledgerKey: "vol3_active",
          title: "当前卷悬念",
          summary: "第80章正常推进",
          scopeType: "volume",
          currentStatus: "paid_off",
          payoffChapterOrder: 80,
          sourceRefs: [],
          evidence: [{ summary: "第80章收束", chapterOrder: 80 }],
          riskSignals: [],
        },
      ],
    },
  });
  prisma.$transaction = async (cb) => cb({
    payoffLedgerItem: {
      findMany: async () => [farRow, inWinRow],
      upsert: async ({ where }) => {
        upsertedKeys.push(where.novelId_ledgerKey.ledgerKey);
        return {};
      },
      update: async () => ({}),
    },
  });
  try {
    await syncService.syncLedger("n1", { chapterOrder: 80 });
    assert.deepEqual(upsertedKeys, ["vol3_active"], "out-of-window row far_arc_200 MUST NOT be mutated by Stage 2 AI output");
  } finally {
    promptRunner.runStructuredPrompt = originalRun;
    prisma.$transaction = originalPrisma.transaction;
    prisma.chapter.findMany = originalPrisma.chapterFindMany;
  }

  // 3. P1-06: User-retired row touched at Ch. 90 projected onto Ch. 40 NEVER resurrects as overdue
  const retiredAtCh90Evidence = mergePayoffEvidenceWithHostMetadata({
    nextPublicEvidence: [
      { summary: "第5章埋下旧线", chapterOrder: 5 },
      { summary: "第90章复核决定弃线", chapterOrder: 90 },
    ],
    setUserRetirement: {
      __hostMeta: "user_retirement",
      retiredAt: "2026-12-26T00:00:00Z",
      reason: "作者明确弃线",
    },
  });
  const projectedRetired = projectPayoffRowsForChapterOrder([{
    id: "ret-ch90",
    novelId: "n1",
    ledgerKey: "retired_late",
    title: "后期弃线伏笔",
    summary: "旧线摘要",
    scopeType: "volume",
    currentStatus: "failed",
    targetStartChapterOrder: 10,
    targetEndChapterOrder: 30,
    firstSeenChapterOrder: 5,
    lastTouchedChapterOrder: 90,
    lastTouchedChapterId: null,
    setupChapterId: null,
    payoffChapterId: null,
    lastSnapshotId: null,
    sourceRefsJson: "[]",
    evidenceJson: retiredAtCh90Evidence,
    riskSignalsJson: JSON.stringify([{ code: "payoff_missing_progress", severity: "medium", summary: "旧告警" }]),
    statusReason: "作者明确弃线",
    confidence: 0.9,
    createdAt: new Date(),
    updatedAt: new Date(),
  }], 40);
  assert.equal(projectedRetired.length, 1);
  assert.equal(projectedRetired[0].currentStatus, "failed", "user-retired row MUST stay failed even when projected before lastTouchedChapterOrder");
  assert.equal(isUserRetiredPayoff(projectedRetired[0].evidenceJson), true, "user_retirement metadata MUST survive temporal projection");
  const mappedRetired = mapPayoffLedgerRow(projectedRetired[0]);
  assert.equal(mappedRetired.isUserRetired, true);
  assert.deepEqual(buildSyntheticPayoffIssues([mappedRetired], 40), [], "user-retired row MUST emit zero synthetic issues");

  // 4. P1-07: Stage 1 matches existing hyphenated ledgerKey ('jade-origin') and respects user retirement without creating duplicate 'jade_origin'
  assert.equal(resolveStage1PayoffLedgerKey("jade-origin", "玄鸟玉佩", 15, ["jade-origin"]), "jade-origin");
  assert.equal(resolveStage1PayoffLedgerKey("jade_origin", "玄鸟玉佩", 15, ["jade-origin"]), "jade-origin");
  assert.equal(resolveStage1PayoffLedgerKey("JADE-ORIGIN", "玄鸟玉佩", 15, ["jade-origin"]), "jade-origin");
  assert.equal(resolveStage1PayoffLedgerKey("new-clue", "新线索", 15, ["jade-origin"]), "new_clue");

  const { artifactPrisma } = require("../dist/services/novel/artifacts/infrastructure/ChapterSourceTransaction.js");
  const origArtifactTx = artifactPrisma.$transaction;
  let stage1UpsertCount = 0;
  let stage1MatchedKeys = [];
  artifactPrisma.$transaction = async (cb) => cb({
    payoffLedgerItem: {
      findMany: async () => [{ ledgerKey: "jade-origin" }],
      findUnique: async ({ where }) => {
        stage1MatchedKeys.push(where.novelId_ledgerKey.ledgerKey);
        return where.novelId_ledgerKey.ledgerKey === "jade-origin"
          ? { id: "r-jade", ledgerKey: "jade-origin", evidenceJson: retiredAtCh90Evidence }
          : null;
      },
      upsert: async () => {
        stage1UpsertCount += 1;
        return {};
      },
    },
  });
  try {
    const store = new ChapterArtifactStore();
    await store.applyPayoffDeltas({
      novelId: "n1",
      chapterId: "ch-15",
      chapterOrder: 15,
      chapterTitle: "暗巷",
      chapters: [{ id: "ch-15", order: 15, title: "暗巷" }],
      stateSnapshotId: "snap-15",
      output: {
        summary: "摘要",
        concreteFacts: [],
        payoffDeltas: [{
          ledgerKey: "jade-origin",
          title: "玄鸟玉佩",
          summary: "试图重新触碰已弃线的带连字符 key",
          scopeType: "book",
          currentStatus: "hinted",
          sourceRefs: [],
          evidence: [],
          riskSignals: [],
        }],
        characterStates: [],
        resourceUpdates: [],
        knowledgeStates: [],
      },
    });
    assert.deepEqual(stage1MatchedKeys, ["jade-origin"], "Stage 1 MUST look up exact existing hyphenated key 'jade-origin'");
    assert.equal(stage1UpsertCount, 0, "Stage 1 MUST skip user-retired 'jade-origin' instead of creating duplicate 'jade_origin'");
  } finally {
    artifactPrisma.$transaction = origArtifactTx;
  }
});
