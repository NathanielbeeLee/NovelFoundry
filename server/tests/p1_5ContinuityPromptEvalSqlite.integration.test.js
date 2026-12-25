const test = require("node:test");
const assert = require("node:assert/strict");
const { createHundredChapterSqliteFixture } = require("./helpers/hundredChapterEvalFixture");

function renderMessagesToText(messages) {
  return messages
    .map((msg) => {
      if (typeof msg?.content === "string") {
        return msg.content;
      }
      if (Array.isArray(msg?.content)) {
        return msg.content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("\n");
      }
      return String(msg?.content ?? "");
    })
    .join("\n\n");
}

let activePrismaClient = null;
const prismaProxy = new Proxy({}, {
  get(_target, prop) {
    if (!activePrismaClient) {
      throw new Error("No active SQLite test client configured");
    }
    const value = activePrismaClient[prop];
    return typeof value === "function" ? value.bind(activePrismaClient) : value;
  },
});

const dbModulePath = require.resolve("../dist/db/prisma.js");
const savedDbModule = require.cache[dbModulePath];
require.cache[dbModulePath] = {
  id: dbModulePath,
  filename: dbModulePath,
  loaded: true,
  exports: { prisma: prismaProxy },
};

test.after(() => {
  if (savedDbModule) {
    require.cache[dbModulePath] = savedDbModule;
  } else {
    delete require.cache[dbModulePath];
  }
});

test("P1.5 read-side historical folding: 5-way dispositions, tombstone non-resurrection, pending_review guard, and P1.4 boundary integration", async () => {
  const fixture = createHundredChapterSqliteFixture({ staleSnapshotRange: { start: 999, end: 999 } });
  activePrismaClient = fixture.client;

  try {
    const { buildContentHash } = require("../dist/services/novel/artifacts/persistence.js");
    const { loadFoldedHistoricalState } = require("../dist/services/state/folding/index.js");
    const { recordHistoricalBoundaryInTransaction } = require("../dist/services/state/history/index.js");

    const { novelId } = await fixture.seed(buildContentHash);

    // Ch 3: Lin Qing acquires copper key + initial goal for Shen Ming.
    await fixture.client.informationState.create({
      data: {
        snapshotId: "eval-snap-003",
        holderType: "reader",
        fact: "林青贴身持有星纹铜钥匙",
        status: "confirmed",
      },
    });
    await fixture.client.characterState.create({
      data: {
        snapshotId: "eval-snap-003",
        characterId: "char-shenming",
        currentGoal: "护送商队前往苍梧城",
        summary: "第3章沈明尚未卷入侯府暗潮",
      },
    });

    // Ch 5: Long-lived permanent injury stored in Lin Qing's knownFactsJson.
    await fixture.client.characterState.update({
      where: { snapshotId_characterId: { snapshotId: "eval-snap-005", characterId: "char-linqing" } },
      data: {
        knownFactsJson: JSON.stringify(["林青左手永久留下旧伤，无法再持重剑"]),
      },
    });

    // Ch 8: Asymmetric secret known ONLY by Lin Qing (not Shen Ming, not reader).
    await fixture.client.informationState.create({
      data: {
        snapshotId: "eval-snap-008",
        holderType: "character",
        holderRefId: "char-linqing",
        fact: "镇北侯府幕后主使是谢长风",
        status: "contained",
      },
    });

    // Ch 10 & Ch 12: Two foreshadowing threads (Ch 10 will be paid off at Ch 50; Ch 12 stays open until Ch 92).
    await fixture.client.foreshadowState.create({
      data: {
        snapshotId: "eval-snap-010",
        title: "边关假密信疑云",
        summary: "有人伪造边关密信挑拨离间",
        status: "setup",
      },
    });
    await fixture.client.foreshadowState.create({
      data: {
        snapshotId: "eval-snap-012",
        title: "青铜门三道残纹与星纹铜钥匙",
        summary: "青铜门三道残纹需以星纹铜钥匙开启",
        status: "setup",
      },
    });

    // Ch 24: Tombstone clears Ch 3 holder fact and transfers key to Shen Ming.
    await fixture.client.informationState.createMany({
      data: [
        {
          snapshotId: "eval-snap-024",
          holderType: "reader",
          fact: "林青贴身持有星纹铜钥匙",
          status: "cleared",
        },
        {
          snapshotId: "eval-snap-024",
          holderType: "reader",
          fact: "星纹铜钥匙现由沈明代为保管",
          status: "confirmed",
        },
      ],
    });

    // Ch 40: Pending review info must NEVER overwrite confirmed folded facts.
    await fixture.client.informationState.create({
      data: {
        snapshotId: "eval-snap-040",
        holderType: "reader",
        fact: "未确认传闻：青铜门其实不存在",
        status: "pending_review",
      },
    });

    // Ch 50: Terminal foreshadowing tombstone clears "边关假密信疑云".
    await fixture.client.foreshadowState.create({
      data: {
        snapshotId: "eval-snap-050",
        title: "边关假密信疑云",
        summary: "假密信已当众拆穿并彻底了结",
        status: "paid_off",
      },
    });

    // Ch 55: Explicit clear/unknown field disposition on Shen Ming's goal -> must clear Ch 3 goal without resurrecting!
    await fixture.client.characterState.create({
      data: {
        snapshotId: "eval-snap-055",
        characterId: "char-shenming",
        currentGoal: "__clear__",
        emotion: "__unknown__",
        summary: "第55章沈明暂时搁置商队护送目标",
      },
    });

    // Ch 92: Public reveal promotes Ch 8 secret to reader knowledge & pays off Ch 12 foreshadowing.
    await fixture.client.informationState.create({
      data: {
        snapshotId: "eval-snap-092",
        holderType: "reader",
        fact: "镇北侯府幕后主使是谢长风",
        status: "revealed",
      },
    });
    await fixture.client.foreshadowState.create({
      data: {
        snapshotId: "eval-snap-092",
        title: "青铜门三道残纹与星纹铜钥匙",
        summary: "第92章伏笔进入终局兑现",
        status: "paid_off",
      },
    });

    // Fold before Ch 80 (Chapters 1..79).
    const foldedBefore80 = await loadFoldedHistoricalState({
      novelId,
      beforeChapterOrder: 80,
      includeCurrentChapter: false,
      db: fixture.client,
    });
    assert.ok(foldedBefore80);
    assert.equal(foldedBefore80.latestTrustedChapterOrder, 79);

    const linqing80 = foldedBefore80.characterStates.find((c) => c.characterId === "char-linqing");
    assert.ok(linqing80);
    assert.ok(
      JSON.parse(linqing80.knownFactsJson).includes("林青左手永久留下旧伤，无法再持重剑"),
      "Ch 5 permanent injury must be inherited at Ch 80 even though Ch 6..79 did not repeat it",
    );

    const shenming80 = foldedBefore80.characterStates.find((c) => c.characterId === "char-shenming");
    assert.ok(shenming80);
    assert.equal(shenming80.currentGoal, null, "explicit __clear__ disposition at Ch 55 must clear Ch 3 goal without resurrection");
    assert.equal(shenming80.emotion, null, "explicit __unknown__ disposition at Ch 55 must keep emotion cleared/unknown");
    assert.equal(foldedBefore80.fieldDispositions["character:char-shenming:currentGoal"], "clear");
    assert.equal(foldedBefore80.fieldDispositions["character:char-shenming:emotion"], "unknown");

    assert.ok(
      foldedBefore80.confirmedPublicFacts.includes("星纹铜钥匙现由沈明代为保管"),
      "Ch 24 transfer fact must be active at Ch 80",
    );
    assert.ok(
      !foldedBefore80.confirmedPublicFacts.includes("林青贴身持有星纹铜钥匙"),
      "Ch 24 tombstone must prevent Ch 3 old holder fact from resurrecting at Ch 80",
    );
    assert.ok(
      !foldedBefore80.confirmedPublicFacts.includes("未确认传闻：青铜门其实不存在"),
      "pending_review information state must never enter confirmedPublicFacts",
    );
    assert.equal(foldedBefore80.pendingInformationStates.length, 1);

    // Ch 8 secret is still character-scoped to Lin Qing at Ch 80 (Ch 92 reveal is strictly in the future).
    assert.equal(foldedBefore80.characterScopedSecrets.length, 1);
    assert.equal(foldedBefore80.characterScopedSecrets[0].holderCharacterId, "char-linqing");
    assert.equal(foldedBefore80.characterScopedSecrets[0].fact, "镇北侯府幕后主使是谢长风");
    assert.ok(!foldedBefore80.confirmedPublicFacts.includes("镇北侯府幕后主使是谢长风"));

    // Foreshadowing: Ch 12 active, Ch 10->Ch 50 resolved tombstone never resurrects.
    assert.ok(foldedBefore80.foreshadowStates.some((f) => f.title === "青铜门三道残纹与星纹铜钥匙"));
    assert.ok(!foldedBefore80.foreshadowStates.some((f) => f.title === "边关假密信疑云"));

    // Fold after Ch 92 (before Ch 95): Ch 92 public reveal promotes Ch 8 secret & clears Ch 12 foreshadowing.
    const foldedBefore95 = await loadFoldedHistoricalState({
      novelId,
      beforeChapterOrder: 95,
      includeCurrentChapter: false,
      db: fixture.client,
    });
    assert.ok(foldedBefore95.confirmedPublicFacts.includes("镇北侯府幕后主使是谢长风"));
    assert.equal(foldedBefore95.characterScopedSecrets.length, 0, "public reveal at Ch 92 must clear character-only secret status");
    assert.ok(!foldedBefore95.foreshadowStates.some((f) => f.title === "青铜门三道残纹与星纹铜钥匙"));

    // P1.4 interaction: recording an active history boundary at Ch 15 excludes Ch 16..79 from folded state!
    await fixture.client.$transaction(async (tx) => {
      await recordHistoricalBoundaryInTransaction(tx, {
        novelId,
        editedChapterId: "eval-ch-015",
        editedChapterOrder: 15,
        editReason: "prose_edit",
        saveEventId: "p15-boundary-test",
        afterContentHash: buildContentHash("第15章：雨夜渡口议事，众人定下三日后北上苍梧城的路线。"),
      });
    });
    const foldedUnderBoundary = await loadFoldedHistoricalState({
      novelId,
      beforeChapterOrder: 80,
      includeCurrentChapter: false,
      db: fixture.client,
    });
    assert.equal(foldedUnderBoundary.latestTrustedChapterOrder, 15, "active P1.4 boundary at Ch 15 must exclude unvalidated Ch 16..79 from folded state");
    assert.ok(foldedUnderBoundary.confirmedPublicFacts.includes("林青贴身持有星纹铜钥匙"));
    assert.ok(!foldedUnderBoundary.confirmedPublicFacts.includes("星纹铜钥匙现由沈明代为保管"));
  } finally {
    activePrismaClient = null;
    await fixture.cleanup();
  }
});

test("P1.5 100-chapter SQLite FINAL RENDERED PROMPT eval across writer, planning, extraction, audit, and repair", async () => {
  const fixture = createHundredChapterSqliteFixture({ staleSnapshotRange: { start: 999, end: 999 } });
  activePrismaClient = fixture.client;

  const {
    preparePromptExecution,
    setPromptRunnerStructuredInvokerForTests,
  } = require("../dist/prompting/core/promptRunner.js");

  try {
    const { buildContentHash } = require("../dist/services/novel/artifacts/persistence.js");
    const { GenerationContextAssembler } = require("../dist/services/novel/runtime/GenerationContextAssembler.js");
    const { generateChapterPlanDocument } = require("../dist/services/planner/chapter/chapterPlanGenerator.js");
    const { buildChapterExecutionContractHash } = require("../dist/services/planner/plannerPersistence.js");
    const { ChapterArtifactDeltaService } = require("../dist/services/novel/artifacts/application/ChapterArtifactDeltaService.js");
    const { createContextBlock } = require("../dist/prompting/core/contextBudget.js");
    const {
      buildChapterWriterContextBlocks,
      buildChapterReviewContextBlocks,
      buildChapterRepairContextBlocks,
      sanitizeWriterContextBlocks,
    } = require("../dist/prompting/prompts/novel/chapterLayeredContext.js");
    const { chapterWriterPrompt } = require("../dist/prompting/prompts/novel/chapterWriter.prompts.js");
    const { auditChapterPrompt } = require("../dist/prompting/prompts/audit/audit.prompts.js");
    const { chapterPatchRepairPrompt } = require("../dist/prompting/prompts/novel/chapterPatchRepair.prompts.js");

    const { novelId } = await fixture.seed(buildContentHash);

    // Configure limited third-person POV on the novel.
    await fixture.client.novel.update({
      where: { id: novelId },
      data: { narrativePov: "third_person" },
    });

    // Seed rich multi-chapter continuity anchors across the 100-chapter book:
    // Ch 3: Lin Qing gets copper key (both snapshot InformationState & CharacterResourceLedger + Event).
    await fixture.client.informationState.create({
      data: {
        snapshotId: "eval-snap-003",
        holderType: "reader",
        fact: "林青贴身持有星纹铜钥匙",
        status: "confirmed",
      },
    });
    const keyResource = await fixture.client.characterResourceLedgerItem.create({
      data: {
        id: "res-copper-key",
        novelId,
        resourceKey: "star_copper_key",
        name: "星纹铜钥匙",
        summary: "第24章已转交沈明代为保管的星纹铜钥匙",
        resourceType: "physical_item",
        narrativeFunction: "key",
        ownerType: "character",
        ownerId: "char-linqing",
        ownerName: "林青",
        ownerCharacterId: "char-linqing",
        holderCharacterId: "char-shenming",
        holderCharacterName: "沈明",
        status: "available",
        introducedChapterId: "eval-ch-003",
        introducedChapterOrder: 3,
        lastTouchedChapterId: "eval-ch-024",
        lastTouchedChapterOrder: 24,
      },
    });
    await fixture.client.characterResourceEvent.createMany({
      data: [
        {
          novelId,
          resourceId: keyResource.id,
          chapterId: "eval-ch-003",
          chapterOrder: 3,
          eventType: "acquired",
          actorCharacterId: "char-linqing",
          toHolderCharacterId: "char-linqing",
          summary: "第3章林青在古井底拾得星纹铜钥匙并贴身收好",
          createdAt: new Date(Date.UTC(2026, 0, 1, 3, 0, 0)),
        },
        {
          novelId,
          resourceId: keyResource.id,
          chapterId: "eval-ch-024",
          chapterOrder: 24,
          eventType: "transferred",
          actorCharacterId: "char-linqing",
          fromHolderCharacterId: "char-linqing",
          toHolderCharacterId: "char-shenming",
          summary: "第24章林青将星纹铜钥匙转交沈明代为保管",
          createdAt: new Date(Date.UTC(2026, 0, 1, 24, 0, 0)),
        },
      ],
    });

    // Ch 5: Long-lived permanent injury on Lin Qing (not repeated in Ch 6..79).
    await fixture.client.characterState.update({
      where: { snapshotId_characterId: { snapshotId: "eval-snap-005", characterId: "char-linqing" } },
      data: {
        knownFactsJson: JSON.stringify(["林青左手永久留下旧伤，无法再持重剑"]),
      },
    });

    // Ch 8: Asymmetric secret known ONLY by Lin Qing (NOT Shen Ming!), plus Lin Qing private mind snapshot.
    await fixture.client.informationState.create({
      data: {
        snapshotId: "eval-snap-008",
        holderType: "character",
        holderRefId: "char-linqing",
        fact: "镇北侯府幕后主使是谢长风",
        status: "contained",
      },
    });
    await fixture.client.characterMindSnapshot.create({
      data: {
        novelId,
        characterId: "char-linqing",
        sourceChapterId: "eval-ch-008",
        sourceType: "chapter_extract",
        isCurrent: true,
        currentInterpretation: "已查实镇北侯府幕后主使是谢长风",
        privateIntent: "暂时向沈明隐瞒谢长风的真实身份，暗中取证",
        activePlan: "继续北上并暗查谢长风旧部",
        emotionalStance: "克制隐忍",
        actionTendency: "秘而不宣",
        decisionTrigger: "拿到实证前绝不打草惊蛇",
        beliefsJson: JSON.stringify(["镇北侯府幕后主使是谢长风"]),
        misbeliefsJson: JSON.stringify([]),
        evidenceJson: JSON.stringify(["第8章私下查明"]),
        confidence: 0.95,
      },
    });

    // Ch 10 & Ch 12: Foreshadowing threads + Payoff ledger item resolved in Ch 92.
    await fixture.client.foreshadowState.create({
      data: {
        snapshotId: "eval-snap-010",
        title: "边关假密信疑云",
        summary: "有人伪造密信离间众人",
        status: "setup",
      },
    });
    await fixture.client.foreshadowState.create({
      data: {
        snapshotId: "eval-snap-012",
        title: "青铜门三道残纹与星纹铜钥匙",
        summary: "青铜门三道残纹与星纹铜钥匙严丝合缝",
        status: "setup",
      },
    });
    await fixture.client.payoffLedgerItem.create({
      data: {
        novelId,
        ledgerKey: "bronze_gate_three_marks",
        title: "青铜门三道残纹",
        summary: "第92章大殿揭晓并在第100章彻底开启青铜门",
        scopeType: "book",
        currentStatus: "paid_off",
        targetStartChapterOrder: 12,
        targetEndChapterOrder: 100,
        firstSeenChapterOrder: 12,
        lastTouchedChapterOrder: 92,
        setupChapterId: "eval-ch-012",
        payoffChapterId: "eval-ch-092",
        statusReason: "第92章揭露谢长风后兑现",
      },
    });

    // Ch 24: Tombstone clears Ch 3 holder fact & establishes Shen Ming as current holder.
    await fixture.client.informationState.createMany({
      data: [
        {
          snapshotId: "eval-snap-024",
          holderType: "reader",
          fact: "林青贴身持有星纹铜钥匙",
          status: "cleared",
        },
        {
          snapshotId: "eval-snap-024",
          holderType: "reader",
          fact: "星纹铜钥匙现由沈明代为保管",
          status: "confirmed",
        },
      ],
    });

    // Ch 37: Shen Ming state & relation rift.
    await fixture.client.characterState.create({
      data: {
        snapshotId: "eval-snap-037",
        characterId: "char-shenming",
        currentGoal: "查清寒鸦谷旧案真相",
        summary: "沈明保管星纹铜钥匙并追查寒鸦谷旧案",
      },
    });

    // Ch 40: Pending proposal (must NOT overwrite confirmed facts) + Local Quality Debt (must remain visible & NOT block Ch 41/80).
    await fixture.client.chapter.update({
      where: { id: "eval-ch-040" },
      data: { chapterStatus: "needs_repair" },
    });
    const ch40Report = await fixture.client.auditReport.create({
      data: {
        novelId,
        chapterId: "eval-ch-040",
        auditType: "plot",
        overallScore: 68,
        summary: "第40章存在局部节奏债务，但正文可用。",
      },
    });
    await fixture.client.auditIssue.create({
      data: {
        reportId: ch40Report.id,
        auditType: "plot",
        severity: "medium",
        code: "local_pacing_debt_ch40",
        description: "第40章对话节奏偏慢（局部质量债务）",
        evidence: "渡口客栈对话连绵三段未切动作。",
        fixSuggestion: "压缩重复寒暄，保留关键交易信息。",
        status: "open",
      },
    });
    await fixture.client.stateChangeProposal.create({
      data: {
        novelId,
        chapterId: "eval-ch-040",
        sourceType: "chapter_extract",
        proposalType: "character_state_update",
        riskLevel: "high",
        status: "pending_review",
        summary: "待确认提案：林青公开背叛镇北侯府",
        payloadJson: JSON.stringify({
          characterId: "char-linqing",
          currentState: "未确认提案：林青已公开背叛镇北侯府",
          currentGoal: "未确认提案：投靠北境叛军",
        }),
      },
    });
    await fixture.client.informationState.create({
      data: {
        snapshotId: "eval-snap-040",
        holderType: "reader",
        fact: "未确认传闻：青铜门其实不存在",
        status: "pending_review",
      },
    });

    // Ch 50: Resolve Ch 10 foreshadowing tombstone so it never resurrects at Ch 80.
    await fixture.client.foreshadowState.create({
      data: {
        snapshotId: "eval-snap-050",
        title: "边关假密信疑云",
        summary: "假密信已彻底查明了结",
        status: "paid_off",
      },
    });

    // Ch 81: Future character resource (must NEVER leak into Ch 15 or Ch 80).
    await fixture.client.characterResourceLedgerItem.create({
      data: {
        id: "res-ch81-report",
        novelId,
        resourceKey: "frontier_secret_scroll",
        name: "边关密报羊皮卷",
        summary: "第81章周衡带回的边关绝密羊皮卷",
        resourceType: "clue",
        narrativeFunction: "proof",
        ownerType: "character",
        ownerId: "char-zhouheng",
        ownerName: "周衡",
        ownerCharacterId: "char-zhouheng",
        holderCharacterId: "char-zhouheng",
        holderCharacterName: "周衡",
        status: "available",
        introducedChapterId: "eval-ch-081",
        introducedChapterOrder: 81,
        lastTouchedChapterId: "eval-ch-081",
        lastTouchedChapterOrder: 81,
      },
    });

    // Ch 92: Future plot beat & future public reveal.
    await fixture.client.plotBeat.create({
      data: {
        novelId,
        chapterOrder: 92,
        beatType: "climax",
        title: "第92章大殿揭穿谢长风",
        content: "第92章大殿对质公开谢长风幕后主使身份",
      },
    });
    await fixture.client.informationState.create({
      data: {
        snapshotId: "eval-snap-092",
        holderType: "reader",
        fact: "镇北侯府幕后主使是谢长风",
        status: "revealed",
      },
    });

    // Pre-create StoryPlans (with matching executionContractHash + scenes) so GenerationContextAssembler uses them directly.
    const defaultContractHash = buildChapterExecutionContractHash({
      expectation: null,
      targetWordCount: null,
      conflictLevel: null,
      revealLevel: null,
      mustAvoid: null,
      taskSheet: null,
      sceneCards: null,
      hook: null,
    });
    const syncedRawPlanJson = JSON.stringify({ executionContractHash: defaultContractHash });
    await fixture.client.storyPlan.create({
      data: {
        id: "plan-ch-015",
        novelId,
        chapterId: "eval-ch-015",
        sourceStateSnapshotId: "eval-snap-014",
        rawPlanJson: syncedRawPlanJson,
        level: "chapter",
        planRole: "progress",
        title: "第15章渡口议事计划",
        objective: "敲定北上苍梧城路线",
        participantsJson: JSON.stringify(["林青", "沈明"]),
        revealsJson: JSON.stringify(["确认三日后启程"]),
        riskNotesJson: JSON.stringify(["保持行路悬念"]),
        mustAdvanceJson: JSON.stringify(["定下北上路线"]),
        mustPreserveJson: JSON.stringify(["林青左手旧伤不可逆"]),
        hookTarget: "雨夜渡口出现不明追踪者",
        status: "active",
        scenes: {
          create: [{
            sortOrder: 1,
            title: "渡口定线",
            objective: "确定北上苍梧城路线",
            conflict: "雨夜封渡",
            reveal: "确认三日后启程",
            emotionBeat: "凝重",
          }],
        },
      },
    });
    await fixture.client.storyPlan.create({
      data: {
        id: "plan-ch-040",
        novelId,
        chapterId: "eval-ch-040",
        sourceStateSnapshotId: "eval-snap-039",
        rawPlanJson: syncedRawPlanJson,
        level: "chapter",
        planRole: "pressure",
        title: "第40章渡口试探计划",
        objective: "在猜忌压力下试探情报来源",
        participantsJson: JSON.stringify(["林青", "沈明"]),
        revealsJson: JSON.stringify([]),
        riskNotesJson: JSON.stringify(["避免对话拖沓"]),
        mustAdvanceJson: JSON.stringify(["推进寒鸦谷线"]),
        mustPreserveJson: JSON.stringify(["铜钥匙归属连贯"]),
        hookTarget: "账房突然失火",
        status: "active",
        scenes: {
          create: [{
            sortOrder: 1,
            title: "客栈试探",
            objective: "核实线人线索",
            conflict: "言语试探",
            reveal: "发现线人失踪",
            emotionBeat: "紧绷",
          }],
        },
      },
    });
    await fixture.client.storyPlan.create({
      data: {
        id: "plan-ch-080",
        novelId,
        chapterId: "eval-ch-080",
        sourceStateSnapshotId: "eval-snap-079",
        rawPlanJson: syncedRawPlanJson,
        level: "chapter",
        planRole: "pressure",
        title: "第80章苍梧暗夜计划",
        objective: "沈明持铜钥匙夜探苍梧密库外围",
        participantsJson: JSON.stringify(["沈明", "林青"]),
        revealsJson: JSON.stringify(["密库守卫换防规律"]),
        riskNotesJson: JSON.stringify(["不得提前揭露：镇北侯府幕后主使是谢长风"]),
        mustAdvanceJson: JSON.stringify(["摸清密库守卫路线"]),
        mustPreserveJson: JSON.stringify(["林青左手旧伤不可逆", "铜钥匙现由沈明保管"]),
        hookTarget: "暗巷深处传来陌生脚步声",
        status: "active",
        scenes: {
          create: [{
            sortOrder: 1,
            title: "密库外围夜探",
            objective: "摸清换防时间",
            conflict: "巡逻暗哨逼近",
            reveal: "确认换防空窗",
            emotionBeat: "警惕",
          }],
        },
      },
    });

    // Clear Ch 80 prose so it acts as an active upcoming chapter right after Ch 40 debt + Ch 1..79 history.
    await fixture.client.chapter.update({
      where: { id: "eval-ch-080" },
      data: { content: null, chapterStatus: "unplanned", generationState: "planned" },
    });

    const assembler = new GenerationContextAssembler();
    const writingPlatformBlock = createContextBlock({
      id: "writing_platform",
      group: "writing_platform",
      priority: 105,
      required: true,
      content: "沿用通用中文商业网文写法，保持情节推进、人物主动、因果清晰和章节回报。",
    });

    // =========================================================================
    // 1A. FINAL RENDERED WRITER PROMPT — Ch 80, Shen Ming POV (character B does NOT know secret!)
    // =========================================================================
    const assembled80ShenMing = await assembler.assemble(novelId, "eval-ch-080", {
      povCharacterId: "char-shenming",
    });
    assert.equal(
      assembled80ShenMing.contextPackage.nextAction,
      "write_chapter",
      "Ch 40 local quality debt must NOT block Ch 80 continuation",
    );
    const writerBlocks80B = sanitizeWriterContextBlocks([
      writingPlatformBlock,
      ...buildChapterWriterContextBlocks(assembled80ShenMing.contextPackage.chapterWriteContext),
    ]).allowedBlocks;
    const writerPrepared80B = preparePromptExecution({
      asset: chapterWriterPrompt,
      promptInput: {
        novelTitle: assembled80ShenMing.novel.title,
        chapterOrder: 80,
        chapterTitle: assembled80ShenMing.chapter.title,
        mode: "draft",
        targetWordCount: 3000,
      },
      contextBlocks: writerBlocks80B,
    });
    const renderedWriter80B = renderMessagesToText(writerPrepared80B.messages);

    // Positive long-range recall in final rendered Writer prompt:
    assert.match(renderedWriter80B, /林青左手永久留下旧伤，无法再持重剑/, "Ch 5 permanent injury must appear in Ch 80 rendered Writer prompt");
    assert.match(renderedWriter80B, /青铜门三道残纹与星纹铜钥匙/, "Ch 12 foreshadowing must appear in Ch 80 rendered Writer prompt");
    assert.match(renderedWriter80B, /星纹铜钥匙现由沈明代为保管/, "Ch 24 current holder must appear in Ch 80 rendered Writer prompt");
    // Tombstone non-resurrection:
    assert.doesNotMatch(renderedWriter80B, /林青贴身持有星纹铜钥匙/, "Ch 3 cleared holder must NEVER resurrect in Ch 80 Writer prompt");
    assert.doesNotMatch(renderedWriter80B, /边关假密信疑云/, "Ch 10->Ch 50 resolved foreshadowing must NEVER resurrect in Ch 80 Writer prompt");
    // POV secret non-leakage (ZERO raw secret text, even in negative constraints!):
    assert.doesNotMatch(renderedWriter80B, /谢长风/, "Ch 8 Lin Qing-only secret must NEVER leak into Shen Ming POV rendered Writer prompt");
    assert.doesNotMatch(renderedWriter80B, /镇北侯府幕后主使是谢长风/, "Raw secret text must NEVER appear in negative constraints");
    assert.match(renderedWriter80B, /信息隔离约束.*沈明.*尚未掌握未公开隐情/, "Secret-text-free behavioral guardrail must replace raw secret text");
    // Zero future leakage:
    assert.doesNotMatch(renderedWriter80B, /边关密报羊皮卷/, "Ch 81 future resource must NEVER leak into Ch 80 Writer prompt");
    assert.doesNotMatch(renderedWriter80B, /第100章大结局后已归隐山林/, "Ch 100 endgame state must NEVER leak into Ch 80 Writer prompt");
    // Pending proposal non-overwrite:
    assert.doesNotMatch(renderedWriter80B, /未确认提案：林青已公开背叛镇北侯府/, "Pending proposal must NEVER overwrite confirmed hard facts");
    assert.doesNotMatch(renderedWriter80B, /未确认传闻：青铜门其实不存在/, "Pending info state must NEVER enter confirmed Writer prompt");

    // =========================================================================
    // 1B. FINAL RENDERED WRITER PROMPT — Ch 80, Lin Qing POV (character A DOES hold Ch 8 secret!)
    // =========================================================================
    const assembled80LinQing = await assembler.assemble(novelId, "eval-ch-080", {
      povCharacterId: "char-linqing",
    });
    const writerBlocks80A = sanitizeWriterContextBlocks([
      writingPlatformBlock,
      ...buildChapterWriterContextBlocks(assembled80LinQing.contextPackage.chapterWriteContext),
    ]).allowedBlocks;
    const renderedWriter80A = renderMessagesToText(preparePromptExecution({
      asset: chapterWriterPrompt,
      promptInput: {
        novelTitle: assembled80LinQing.novel.title,
        chapterOrder: 80,
        chapterTitle: assembled80LinQing.chapter.title,
        mode: "draft",
        targetWordCount: 3000,
      },
      contextBlocks: writerBlocks80A,
    }).messages);
    assert.match(
      renderedWriter80A,
      /当前视角角色（林青）私下掌握的已知隐情[\s\S]*镇北侯府幕后主使是谢长风/,
      "Lin Qing POV at Ch 80 must retain access to his own Ch 8 secret",
    );
    assert.doesNotMatch(renderedWriter80A, /边关密报羊皮卷/, "Ch 81 future resource must still never leak into Lin Qing POV");

    // =========================================================================
    // 1C. FINAL RENDERED WRITER PROMPT — Ch 15 historical rebuild (zero future states!)
    // =========================================================================
    const assembled15 = await assembler.assemble(novelId, "eval-ch-015", {
      povCharacterId: "char-linqing",
    });
    const writerBlocks15 = sanitizeWriterContextBlocks([
      writingPlatformBlock,
      ...buildChapterWriterContextBlocks(assembled15.contextPackage.chapterWriteContext),
    ]).allowedBlocks;
    const renderedWriter15 = renderMessagesToText(preparePromptExecution({
      asset: chapterWriterPrompt,
      promptInput: {
        novelTitle: assembled15.novel.title,
        chapterOrder: 15,
        chapterTitle: assembled15.chapter.title,
        mode: "draft",
        targetWordCount: 3000,
      },
      contextBlocks: writerBlocks15,
    }).messages);
    assert.match(renderedWriter15, /林青贴身持有星纹铜钥匙/, "Ch 15 rebuild must still see Ch 3 holder Lin Qing");
    assert.match(renderedWriter15, /林青左手永久留下旧伤，无法再持重剑/, "Ch 15 rebuild must recall Ch 5 permanent injury");
    assert.match(renderedWriter15, /青铜门三道残纹与星纹铜钥匙/, "Ch 15 rebuild must recall Ch 12 foreshadowing");
    assert.match(renderedWriter15, /holder=林青/, "Ch 15 resource context must project back to Ch 3 holder Lin Qing");
    assert.doesNotMatch(renderedWriter15, /星纹铜钥匙现由沈明代为保管/, "Ch 24 transfer must NEVER leak into Ch 15 rebuild");
    assert.doesNotMatch(renderedWriter15, /查清寒鸦谷旧案真相/, "Ch 37 state must NEVER leak into Ch 15 rebuild");
    assert.doesNotMatch(renderedWriter15, /边关密报羊皮卷/, "Ch 81 resource must NEVER leak into Ch 15 rebuild");
    assert.doesNotMatch(renderedWriter15, /第100章大结局后已归隐山林/, "Ch 100 endgame state must NEVER leak into Ch 15 rebuild");

    // =========================================================================
    // 2. FINAL RENDERED PLANNING PROMPT (planner.chapter.plan) — Ch 15 & Ch 41
    // =========================================================================
    let capturedPlanPrompt15 = "";
    let capturedPlanPrompt41 = "";
    setPromptRunnerStructuredInvokerForTests(async (invokeArgs) => {
      const text = renderMessagesToText(invokeArgs.messages);
      if (text.includes("章节规划：第15章")) {
        capturedPlanPrompt15 = text;
      } else if (text.includes("章节规划：第41章")) {
        capturedPlanPrompt41 = text;
      }
      const data = {
        title: "测试规划",
        objective: "推进当前章节主线",
        participants: ["林青", "沈明"],
        reveals: ["局部线索"],
        riskNotes: ["保持节奏"],
        hookTarget: "新线索浮现",
        planRole: "progress",
        phaseLabel: "北上推进期",
        mustAdvance: ["推进主线"],
        mustPreserve: ["保持人物状态一致"],
        scenes: [{
          title: "场景一",
          objective: "推进",
          conflict: "阻力",
          reveal: "变化",
          emotionBeat: "紧绷",
        }],
      };
      return {
        data,
        repairUsed: false,
        repairAttempts: 0,
        rawContent: JSON.stringify(data),
        strategy: "json_object",
        fallbackUsed: false,
        reasoningForcedOff: false,
      };
    });

    const noopStyleSummary = async () => "";
    await generateChapterPlanDocument(novelId, "eval-ch-015", {}, noopStyleSummary);
    assert.ok(capturedPlanPrompt15.length > 0, "Planning prompt for Ch 15 must be rendered");
    assert.match(capturedPlanPrompt15, /林青左手永久留下旧伤，无法再持重剑/, "Ch 15 Planning prompt must recall Ch 5 injury");
    assert.match(capturedPlanPrompt15, /青铜门三道残纹与星纹铜钥匙/, "Ch 15 Planning prompt must recall Ch 12 foreshadowing");
    assert.doesNotMatch(capturedPlanPrompt15, /星纹铜钥匙现由沈明代为保管/, "Ch 15 Planning prompt must not leak Ch 24 handoff");
    assert.doesNotMatch(capturedPlanPrompt15, /第92章大殿揭穿谢长风/, "Ch 15 Planning prompt must not leak Ch 92 PlotBeat");
    assert.doesNotMatch(capturedPlanPrompt15, /全书结局剧透：第100章谢长风伏诛/, "Ch 15 Planning prompt must isolate spoiler legacy outline");
    assert.doesNotMatch(capturedPlanPrompt15, /第100章大结局后已归隐山林/, "Ch 15 Planning prompt must not leak Ch 100 character state");

    // Ch 41 (right after Ch 40's local quality debt): clear Ch 41 content to simulate continuing next chapter!
    await fixture.client.chapter.update({
      where: { id: "eval-ch-041" },
      data: { content: null },
    });
    await generateChapterPlanDocument(novelId, "eval-ch-041", {}, noopStyleSummary);
    assert.ok(capturedPlanPrompt41.length > 0, "Planning prompt for Ch 41 must be rendered");
    assert.match(capturedPlanPrompt41, /第40章对话节奏偏慢（局部质量债务）/, "Ch 40 local quality debt must stay visible in Ch 41 Planning prompt");
    assert.match(capturedPlanPrompt41, /recommended_next_action=write_chapter/, "Ch 40 local quality debt must NOT block Ch 41 continuation");
    assert.match(capturedPlanPrompt41, /星纹铜钥匙现由沈明代为保管/, "Ch 41 Planning prompt must reflect Ch 24 transfer");
    assert.doesNotMatch(capturedPlanPrompt41, /林青贴身持有星纹铜钥匙/, "Ch 41 Planning prompt must not resurrect cleared Ch 3 holder");

    // =========================================================================
    // 3. FINAL RENDERED ARTIFACT DELTA EXTRACTION PROMPT — Ch 15 rebuild
    // =========================================================================
    let capturedDeltaPrompt15 = "";
    setPromptRunnerStructuredInvokerForTests(async (invokeArgs) => {
      capturedDeltaPrompt15 = renderMessagesToText(invokeArgs.messages);
      const data = {
        summary: "第15章雨夜渡口议事，定下北上苍梧城路线。",
        concreteFacts: [],
        stateDeltas: {
          summary: "第15章议事完成",
          characterStates: [],
          relationStates: [],
          informationStates: [],
          foreshadowStates: [],
        },
        characterResourceDeltas: [],
        payoffDeltas: [],
        characterDynamics: [],
        characterKnowledgeStates: [],
        characterMindDeltas: [],
        characterDialogueInfluenceResolutions: [],
        syncPlan: {
          stateSnapshot: "skip",
          characterResources: "skip",
          payoffLedger: "skip",
          characterDynamics: "skip",
        },
        requiresFullReconcile: false,
        confidence: 0.9,
      };
      return {
        data,
        repairUsed: false,
        repairAttempts: 0,
        rawContent: JSON.stringify(data),
        strategy: "json_object",
        fallbackUsed: false,
        reasoningForcedOff: false,
      };
    });

    const deltaService = new ChapterArtifactDeltaService();
    await deltaService.syncChapterArtifacts({
      novelId,
      chapterId: "eval-ch-015",
      content: "第15章：雨夜渡口议事，众人定下三日后北上苍梧城的路线。",
    });
    assert.ok(capturedDeltaPrompt15.length > 0, "Artifact delta extraction prompt for Ch 15 must be rendered");
    assert.match(capturedDeltaPrompt15, /林青左手永久留下旧伤，无法再持重剑/, "Ch 15 Extraction prompt must recall Ch 5 injury via folded state");
    assert.match(capturedDeltaPrompt15, /青铜门三道残纹与星纹铜钥匙/, "Ch 15 Extraction prompt must recall Ch 12 foreshadowing");
    assert.match(capturedDeltaPrompt15, /星纹铜钥匙 \| holder=林青/, "Ch 15 Extraction prompt must project copper key holder back to Ch 3 Lin Qing");
    assert.doesNotMatch(capturedDeltaPrompt15, /星纹铜钥匙现由沈明代为保管/, "Ch 15 Extraction prompt must not leak Ch 24 handoff");
    assert.doesNotMatch(capturedDeltaPrompt15, /边关密报羊皮卷/, "Ch 15 Extraction prompt must not leak Ch 81 resource");
    assert.doesNotMatch(capturedDeltaPrompt15, /第92章揭露谢长风后兑现/, "Ch 15 Extraction prompt must not leak Ch 92 payoff resolution");
    assert.doesNotMatch(capturedDeltaPrompt15, /第100章大结局后已归隐山林/, "Ch 15 Extraction prompt must not leak Ch 100 mutable character state");

    // =========================================================================
    // 4. FINAL RENDERED AUDIT PROMPT (audit.chapter.full) — Ch 15 & Ch 40
    // =========================================================================
    const assembled40 = await assembler.assemble(novelId, "eval-ch-040", {
      povCharacterId: "char-linqing",
    });
    const renderedAudit15 = renderMessagesToText(preparePromptExecution({
      asset: auditChapterPrompt,
      promptInput: {
        novelTitle: assembled15.novel.title,
        chapterTitle: assembled15.chapter.title,
        requestedTypes: ["continuity", "character", "plot"],
        storyModeContext: "",
        content: assembled15.chapter.content ?? "",
        ragContext: "",
      },
      contextBlocks: buildChapterReviewContextBlocks(assembled15.contextPackage.chapterReviewContext),
    }).messages);
    assert.match(renderedAudit15, /林青左手永久留下旧伤，无法再持重剑/, "Ch 15 Audit prompt must recall Ch 5 injury");
    assert.match(renderedAudit15, /青铜门三道残纹与星纹铜钥匙/, "Ch 15 Audit prompt must recall Ch 12 foreshadowing");
    assert.doesNotMatch(renderedAudit15, /星纹铜钥匙现由沈明代为保管/, "Ch 15 Audit prompt must not leak Ch 24 transfer");
    assert.doesNotMatch(renderedAudit15, /边关密报羊皮卷/, "Ch 15 Audit prompt must not leak Ch 81 resource");
    assert.doesNotMatch(renderedAudit15, /第100章大结局后已归隐山林/, "Ch 15 Audit prompt must not leak Ch 100 endgame state");

    const renderedAudit40 = renderMessagesToText(preparePromptExecution({
      asset: auditChapterPrompt,
      promptInput: {
        novelTitle: assembled40.novel.title,
        chapterTitle: assembled40.chapter.title,
        requestedTypes: ["continuity", "pacing"],
        storyModeContext: "",
        content: assembled40.chapter.content ?? "",
        ragContext: "",
      },
      contextBlocks: buildChapterReviewContextBlocks(assembled40.contextPackage.chapterReviewContext),
    }).messages);
    assert.match(renderedAudit40, /第40章对话节奏偏慢（局部质量债务）/, "Ch 40 Audit prompt must keep local quality debt visible");
    assert.match(renderedAudit40, /星纹铜钥匙现由沈明代为保管/, "Ch 40 Audit prompt must reflect Ch 24 holder");
    assert.doesNotMatch(renderedAudit40, /林青贴身持有星纹铜钥匙/, "Ch 40 Audit prompt must never resurrect Ch 3 cleared holder");
    assert.doesNotMatch(renderedAudit40, /未确认提案：林青已公开背叛镇北侯府/, "Ch 40 Audit prompt must never let pending proposal overwrite confirmed hard facts");

    // =========================================================================
    // 5. FINAL RENDERED REPAIR PROMPT (novel.review.patch) — Ch 80 Shen Ming POV & Ch 40 debt
    // =========================================================================
    const renderedRepair80B = renderMessagesToText(preparePromptExecution({
      asset: chapterPatchRepairPrompt,
      promptInput: {
        novelTitle: assembled80ShenMing.novel.title,
        chapterTitle: assembled80ShenMing.chapter.title,
        chapterContent: "第80章草稿：沈明摸了摸袖中的星纹铜钥匙，抬头望向苍梧密库高墙。",
        issuesJson: JSON.stringify([{
          severity: "medium",
          category: "pacing",
          evidence: "开场动作略短。",
          fixSuggestion: "补充沈明观察守卫换岗的具体动作细节。",
        }]),
      },
      contextBlocks: buildChapterRepairContextBlocks(assembled80ShenMing.contextPackage.chapterRepairContext),
    }).messages);
    assert.match(renderedRepair80B, /林青左手永久留下旧伤，无法再持重剑/, "Ch 80 Repair prompt must retain Ch 5 injury");
    assert.match(renderedRepair80B, /星纹铜钥匙现由沈明代为保管/, "Ch 80 Repair prompt must retain Ch 24 holder");
    assert.doesNotMatch(renderedRepair80B, /林青贴身持有星纹铜钥匙/, "Ch 80 Repair prompt must not resurrect Ch 3 cleared holder");
    assert.doesNotMatch(renderedRepair80B, /谢长风/, "Ch 80 Shen Ming POV Repair prompt must NEVER leak Ch 8 secret text");
    assert.doesNotMatch(renderedRepair80B, /边关密报羊皮卷/, "Ch 80 Repair prompt must not leak Ch 81 future resource");
    assert.match(renderedRepair80B, /do not disclose: 严格遵守当前视角的保密边界/, "Repair prompt must use secret-text-free negative boundary");

    const renderedRepair40 = renderMessagesToText(preparePromptExecution({
      asset: chapterPatchRepairPrompt,
      promptInput: {
        novelTitle: assembled40.novel.title,
        chapterTitle: assembled40.chapter.title,
        chapterContent: assembled40.chapter.content ?? "",
        issuesJson: JSON.stringify([{
          severity: "medium",
          category: "pacing",
          evidence: "第40章对话节奏偏慢（局部质量债务）",
          fixSuggestion: "压缩重复寒暄，保留关键交易信息。",
        }]),
      },
      contextBlocks: buildChapterRepairContextBlocks(assembled40.contextPackage.chapterRepairContext),
    }).messages);
    assert.match(renderedRepair40, /第40章对话节奏偏慢（局部质量债务）/, "Ch 40 Repair prompt must surface local quality debt cleanly");
  } finally {
    setPromptRunnerStructuredInvokerForTests();
    activePrismaClient = null;
    await fixture.cleanup();
  }
});
