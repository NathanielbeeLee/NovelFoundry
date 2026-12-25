const test = require("node:test");
const assert = require("node:assert/strict");
const { createHundredChapterSqliteFixture } = require("./helpers/hundredChapterEvalFixture");

test("P1.1 SQLite 100-chapter eval: unified trusted snapshot selector, temporal RAG & cross-book fence, and confirmed hard facts", async () => {
  const fixture = createHundredChapterSqliteFixture();
  const dbModulePath = require.resolve("../dist/db/prisma.js");
  const savedDbModule = require.cache[dbModulePath];
  require.cache[dbModulePath] = {
    id: dbModulePath,
    filename: dbModulePath,
    loaded: true,
    exports: { prisma: fixture.client },
  };

  try {
    const { buildContentHash } = require("../dist/services/novel/artifacts/persistence.js");
    const { StateService } = require("../dist/services/state/StateService.js");
    const { CanonicalStateService } = require("../dist/services/novel/state/CanonicalStateService.js");
    const { HybridRetrievalService } = require("../dist/services/rag/HybridRetrievalService.js");
    const { ragConfig } = require("../dist/config/rag.js");
    const { buildRuntimeCharacterHardFacts } = require("../dist/services/novel/characters/characterHardFacts.js");

    const { novelId, chapters } = await fixture.seed(buildContentHash);

    // 1. 60 consecutive stale snapshots (Ch 31-90) before Ch 91: BOTH StateService and CanonicalStateService recover Ch 30.
    const stateService = new StateService();
    const canonicalService = new CanonicalStateService();

    const stateBefore91 = await stateService.getLatestSnapshotBeforeChapter(novelId, 91);
    assert.equal(stateBefore91?.sourceChapter?.order, 30, "StateService must penetrate 60 stale snapshots to recover Ch 30");

    const canonicalBefore91 = await canonicalService.getSnapshot(novelId, {
      chapterId: "eval-ch-091",
      chapterOrder: 91,
      includeCurrentChapterState: false,
    });
    assert.equal(canonicalBefore91.sourceSnapshotId, "eval-snap-030", "CanonicalStateService must share trusted paginated selector");

    // 2. Late-created Ch 5 snapshot (createdAt newer than Ch 100) must NOT beat Ch 100 when querying before Ch 101.
    const stateBefore101 = await stateService.getLatestSnapshotBeforeChapter(novelId, 101);
    assert.equal(stateBefore101?.sourceChapter?.order, 100, "narrative chapter order must beat late backfill createdAt");

    // 3. Rewriting historical Ch 10 with later chapters written: CanonicalStateService must NOT leak Ch 100 Character.currentState.
    const canonicalAt10 = await canonicalService.getSnapshot(novelId, {
      chapterId: "eval-ch-010",
      chapterOrder: 10,
      includeCurrentChapterState: false,
    });
    const linqingAt10 = canonicalAt10.characters.find((c) => c.characterId === "char-linqing");
    assert.equal(linqingAt10.currentState, "第9章时点林青状态");
    assert.doesNotMatch(linqingAt10.currentState, /第100章/);
    const zhouhengAt10 = canonicalAt10.characters.find((c) => c.characterId === "char-zhouheng");
    assert.equal(zhouhengAt10.currentState, null, "missing historical snapshot state must not fall back to Ch 81 whole-book Character.currentState");

    // 4. Seed KnowledgeChunks across Ch 3, Ch 9, Ch 10, Ch 11, Ch 92, novel outline, legacy mixed bible, static bible,
    //    future consistency_fact, bound knowledge doc, and unbound Book B finale doc.
    const ch3 = chapters[2];
    const ch9 = chapters[8];
    const ch10 = chapters[9];
    const ch11 = chapters[10];
    const ch92 = chapters[91];

    const futureFact = await fixture.client.consistencyFact.create({
      data: {
        id: "fact-ch-92",
        novelId,
        chapterId: ch92.id,
        category: "plot",
        content: "铜钥匙终极秘密：谢长风是幕后主使",
        source: "chapter_auto_extract",
      },
    });
    const pastFact = await fixture.client.consistencyFact.create({
      data: {
        id: "fact-ch-03",
        novelId,
        chapterId: ch3.id,
        category: "plot",
        content: "林青在古井底拾得星纹铜钥匙",
        source: "chapter_auto_extract",
      },
    });

    const chunkRows = [
      {
        id: "chk-ch-03",
        tenantId: "default",
        ownerType: "chapter",
        ownerId: ch3.id,
        novelId,
        title: ch3.title,
        chunkText: ch3.content,
        chunkHash: "h-ch-03",
        chunkOrder: 0,
        tokenEstimate: 30,
        language: "zh",
        metadataJson: JSON.stringify({
          order: 3,
          chapterOrder: 3,
          sourceContentHash: buildContentHash(ch3.content),
          updatedAt: ch3.updatedAt.toISOString(),
        }),
        embedProvider: "test",
        embedModel: "test",
        embedVersion: 1,
      },
      {
        id: "chk-ch-09",
        tenantId: "default",
        ownerType: "chapter",
        ownerId: ch9.id,
        novelId,
        title: ch9.title,
        chunkText: `${ch9.content} 铜钥匙线索`,
        chunkHash: "h-ch-09",
        chunkOrder: 0,
        tokenEstimate: 30,
        language: "zh",
        metadataJson: JSON.stringify({
          order: 9,
          chapterOrder: 9,
          sourceContentHash: buildContentHash(ch9.content),
          updatedAt: ch9.updatedAt.toISOString(),
        }),
        embedProvider: "test",
        embedModel: "test",
        embedVersion: 1,
      },
      {
        id: "chk-ch-10",
        tenantId: "default",
        ownerType: "chapter",
        ownerId: ch10.id,
        novelId,
        title: ch10.title,
        chunkText: "第10章当前正文 铜钥匙",
        chunkHash: "h-ch-10",
        chunkOrder: 0,
        tokenEstimate: 20,
        language: "zh",
        metadataJson: JSON.stringify({
          order: 10,
          chapterOrder: 10,
          sourceContentHash: buildContentHash(ch10.content),
          updatedAt: ch10.updatedAt.toISOString(),
        }),
        embedProvider: "test",
        embedModel: "test",
        embedVersion: 1,
      },
      {
        id: "chk-ch-11",
        tenantId: "default",
        ownerType: "chapter",
        ownerId: ch11.id,
        novelId,
        title: ch11.title,
        chunkText: "第11章未来剧透 铜钥匙",
        chunkHash: "h-ch-11",
        chunkOrder: 0,
        tokenEstimate: 20,
        language: "zh",
        metadataJson: JSON.stringify({
          order: 11,
          chapterOrder: 11,
          sourceContentHash: buildContentHash(ch11.content),
          updatedAt: ch11.updatedAt.toISOString(),
        }),
        embedProvider: "test",
        embedModel: "test",
        embedVersion: 1,
      },
      {
        id: "chk-fact-03",
        tenantId: "default",
        ownerType: "consistency_fact",
        ownerId: pastFact.id,
        novelId,
        title: "fact-plot",
        chunkText: pastFact.content,
        chunkHash: "h-fact-03",
        chunkOrder: 0,
        tokenEstimate: 20,
        language: "zh",
        metadataJson: JSON.stringify({ chapterOrder: 3, updatedAt: pastFact.updatedAt.toISOString() }),
        embedProvider: "test",
        embedModel: "test",
        embedVersion: 1,
      },
      {
        id: "chk-fact-92",
        tenantId: "default",
        ownerType: "consistency_fact",
        ownerId: futureFact.id,
        novelId,
        title: "fact-plot",
        chunkText: futureFact.content,
        chunkHash: "h-fact-92",
        chunkOrder: 0,
        tokenEstimate: 20,
        language: "zh",
        metadataJson: JSON.stringify({ chapterOrder: 92, updatedAt: futureFact.updatedAt.toISOString() }),
        embedProvider: "test",
        embedModel: "test",
        embedVersion: 1,
      },
      {
        id: "chk-novel-outline",
        tenantId: "default",
        ownerType: "novel",
        ownerId: novelId,
        novelId,
        title: "全书大纲",
        chunkText: "第100章结局 铜钥匙 谢长风伏诛",
        chunkHash: "h-novel",
        chunkOrder: 0,
        tokenEstimate: 20,
        language: "zh",
        metadataJson: JSON.stringify({}),
        embedProvider: "test",
        embedModel: "test",
        embedVersion: 1,
      },
      {
        id: "chk-bible-legacy-mixed",
        tenantId: "default",
        ownerType: "bible",
        ownerId: novelId,
        novelId,
        title: "旧版混合圣经",
        chunkText: "旧版混合角色弧光剧透 铜钥匙",
        chunkHash: "h-bible-old",
        chunkOrder: 0,
        tokenEstimate: 20,
        language: "zh",
        metadataJson: JSON.stringify({}),
        embedProvider: "test",
        embedModel: "test",
        embedVersion: 1,
      },
      {
        id: "chk-bible-static",
        tenantId: "default",
        ownerType: "bible",
        ownerId: novelId,
        novelId,
        title: "世界规则圣经",
        chunkText: "星纹铜钥匙世界规则设定",
        chunkHash: "h-bible-static",
        chunkOrder: 1,
        tokenEstimate: 20,
        language: "zh",
        metadataJson: JSON.stringify({ bibleScope: "static_rules" }),
        embedProvider: "test",
        embedModel: "test",
        embedVersion: 1,
      },
      {
        id: "chk-doc-book-b",
        tenantId: "default",
        ownerType: "knowledge_document",
        ownerId: "doc-book-b-finale",
        novelId: null,
        title: "他书结局资料",
        chunkText: "book-B-finale 铜钥匙 终极剧透内容",
        chunkHash: "h-doc-b",
        chunkOrder: 0,
        tokenEstimate: 20,
        language: "zh",
        metadataJson: JSON.stringify({ activeVersionId: "ver-book-b-1" }),
        embedProvider: "test",
        embedModel: "test",
        embedVersion: 1,
      },
      {
        id: "chk-doc-book-a",
        tenantId: "default",
        ownerType: "knowledge_document",
        ownerId: "doc-book-a-lore",
        novelId: null,
        title: "苍梧风物志",
        chunkText: "苍梧城星纹铜钥匙的铸造古法记录",
        chunkHash: "h-doc-a",
        chunkOrder: 0,
        tokenEstimate: 20,
        language: "zh",
        metadataJson: JSON.stringify({ activeVersionId: "ver-book-a-1" }),
        embedProvider: "test",
        embedModel: "test",
        embedVersion: 1,
      },
    ];
    await fixture.client.knowledgeChunk.createMany({ data: chunkRows });

    const originalRagEnabled = ragConfig.enabled;
    const originalTraceRate = ragConfig.retrievalTraceSampleRate;
    assert.ok(ragConfig.keywordCandidates >= 20, "unset RAG_KEYWORD_CANDIDATES must use fallback default, not clamp empty string to 1");
    assert.ok(ragConfig.finalTopK >= 5, "unset RAG_FINAL_TOP_K must use fallback default, not clamp empty string to 1");
    ragConfig.enabled = true;
    ragConfig.retrievalTraceSampleRate = 0;
    try {
      const retrieval = new HybridRetrievalService(
        { embedTexts: async () => { throw new Error("offline"); } },
        { ensureCollection: async () => {}, search: async () => [] },
      );

      // Query for Ch 10 writing: must include <10 chapters/facts + static bible + bound lore,
      // and return ZERO hits from Ch 10, Ch 11, Ch 92, novel outline, legacy mixed bible, or unbound Book B doc!
      const hitsAt10 = await retrieval.retrieve("铜钥匙", {
        novelId,
        purpose: "chapter_writing",
        currentChapterOrder: 10,
        maxChapterOrder: 9,
        strictKnowledgeBindings: true,
        rerankerEnabled: false,
        finalTopK: 20,
      });
      const hitIdsAt10 = new Set(hitsAt10.map((h) => h.id));
      assert.equal(hitIdsAt10.has("chk-ch-03"), true, "Ch 3 evidence must be retrieved");
      assert.equal(hitIdsAt10.has("chk-ch-09"), true, "Ch 9 evidence must be retrieved");
      assert.equal(hitIdsAt10.has("chk-fact-03"), true, "Ch 3 fact must be retrieved");
      assert.equal(hitIdsAt10.has("chk-bible-static"), true, "static_rules bible must be retrieved");
      assert.equal(hitIdsAt10.has("chk-doc-book-a"), true, "explicitly bound knowledge doc must be retrieved");

      assert.equal(hitIdsAt10.has("chk-ch-10"), false, "current chapter must not re-enter historical RAG");
      assert.equal(hitIdsAt10.has("chk-ch-11"), false, "future Ch 11 must not leak into Ch 10 RAG");
      assert.equal(hitIdsAt10.has("chk-fact-92"), false, "future Ch 92 fact must not leak into Ch 10 RAG");
      assert.equal(hitIdsAt10.has("chk-novel-outline"), false, "whole-book novel outline must be excluded");
      assert.equal(hitIdsAt10.has("chk-bible-legacy-mixed"), false, "legacy mixed bible must be excluded");
      assert.equal(hitIdsAt10.has("chk-doc-book-b"), false, "unbound Book B knowledge doc must NEVER leak");

      // Unbound novel must NOT fall back to Book B's enabled knowledge doc either!
      const hitsForUnboundNovel = await retrieval.retrieve("铜钥匙", {
        novelId: "novel-other-book",
        purpose: "chapter_writing",
        currentChapterOrder: 5,
        maxChapterOrder: 4,
        strictKnowledgeBindings: true,
        rerankerEnabled: false,
        finalTopK: 10,
      });
      assert.equal(hitsForUnboundNovel.some((h) => h.id === "chk-doc-book-b"), false, "unbound novel must not inherit global enabled docs");

      // Chapter 1 (maxChapterOrder = 0) must return ZERO chapter/fact hits even if a legacy order=0 chapter exists.
      await fixture.client.chapter.create({
        data: {
          id: "eval-ch-000",
          novelId,
          order: 0,
          title: "序章",
          content: "序章 铜钥匙",
          updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)),
        },
      });
      await fixture.client.knowledgeChunk.create({
        data: {
          id: "chk-ch-00",
          tenantId: "default",
          ownerType: "chapter",
          ownerId: "eval-ch-000",
          novelId,
          title: "序章",
          chunkText: "序章 铜钥匙",
          chunkHash: "h-ch-00",
          chunkOrder: 0,
          tokenEstimate: 10,
          language: "zh",
          metadataJson: JSON.stringify({
            order: 0,
            chapterOrder: 0,
            sourceContentHash: buildContentHash("序章 铜钥匙"),
            updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(),
          }),
          embedProvider: "test",
          embedModel: "test",
          embedVersion: 1,
        },
      });
      const hitsAt1 = await retrieval.retrieve("铜钥匙", {
        novelId,
        purpose: "chapter_writing",
        currentChapterOrder: 1,
        maxChapterOrder: 0,
        strictKnowledgeBindings: true,
        rerankerEnabled: false,
        finalTopK: 20,
      });
      assert.equal(hitsAt1.some((h) => h.ownerType === "chapter" || h.ownerType === "consistency_fact"), false, "maxChapterOrder=0 must exclude order=0 and all chapter/fact chunks");

      // P1-04: chapter_audit without maxChapterOrder fails closed on chapter-scoped chunks; orphan timeline (chapterId=null) excluded.
      const orphanTimeline = await fixture.client.characterTimeline.create({
        data: {
          id: "tl-orphan-ch4",
          novelId,
          characterId: "char-linqing",
          chapterId: null,
          chapterOrder: 4,
          title: "已删章时间线",
          content: "已删章残留 铜钥匙",
          source: "chapter_extract",
        },
      });
      await fixture.client.knowledgeChunk.create({
        data: {
          id: "chk-tl-orphan",
          tenantId: "default",
          ownerType: "character_timeline",
          ownerId: orphanTimeline.id,
          novelId,
          title: orphanTimeline.title,
          chunkText: orphanTimeline.content,
          chunkHash: "h-tl-orphan",
          chunkOrder: 0,
          tokenEstimate: 10,
          language: "zh",
          metadataJson: JSON.stringify({
            chapterId: null,
            chapterOrder: 4,
            updatedAt: orphanTimeline.updatedAt.toISOString(),
          }),
          embedProvider: "test",
          embedModel: "test",
          embedVersion: 1,
        },
      });
      const auditNoBoundHits = await retrieval.retrieve("铜钥匙", {
        novelId,
        purpose: "chapter_audit",
        strictKnowledgeBindings: true,
        rerankerEnabled: false,
        finalTopK: 20,
      });
      assert.equal(
        auditNoBoundHits.some((h) => ["chapter", "chapter_summary", "consistency_fact", "character_timeline"].includes(h.ownerType)),
        false,
        "temporal audit without maxChapterOrder must fail closed for chapter-scoped owners",
      );
      const hitsWithOrphan = await retrieval.retrieve("铜钥匙", {
        novelId,
        purpose: "chapter_writing",
        currentChapterOrder: 10,
        maxChapterOrder: 9,
        strictKnowledgeBindings: true,
        rerankerEnabled: false,
        finalTopK: 20,
      });
      assert.equal(hitsWithOrphan.some((h) => h.id === "chk-tl-orphan"), false, "orphan timeline with chapterId=null must be excluded");

      // P1-05: explicit unbound knowledgeDocumentIds must be intersected with target bindings; concurrent unbind during reranker rejected.
      const explicitUnboundHits = await retrieval.retrieve("铜钥匙", {
        novelId,
        purpose: "chapter_writing",
        currentChapterOrder: 10,
        maxChapterOrder: 9,
        strictKnowledgeBindings: true,
        knowledgeDocumentIds: ["doc-book-b-finale"],
        rerankerEnabled: false,
        finalTopK: 10,
      });
      assert.equal(explicitUnboundHits.some((h) => h.id === "chk-doc-book-b"), false, "explicit unbound doc id must not bypass strictKnowledgeBindings");

      const rerankUnbindRetrieval = new HybridRetrievalService(
        { embedTexts: async () => { throw new Error("offline"); } },
        { ensureCollection: async () => {}, search: async () => [] },
        {
          rerank: async () => {
            await fixture.client.knowledgeBinding.deleteMany({
              where: { targetType: "novel", targetId: novelId, documentId: "doc-book-a-lore" },
            });
            return { used: false, results: [] };
          },
        },
      );
      const hitsAfterConcurrentUnbind = await rerankUnbindRetrieval.retrieve("铜钥匙", {
        novelId,
        purpose: "chapter_writing",
        currentChapterOrder: 10,
        maxChapterOrder: 9,
        strictKnowledgeBindings: true,
        rerankerEnabled: true,
        finalTopK: 20,
      });
      assert.equal(hitsAfterConcurrentUnbind.some((h) => h.id === "chk-doc-book-a"), false, "concurrently unbound doc during rerank must be dropped before return");
      // Restore binding for any subsequent checks.
      await fixture.client.knowledgeBinding.create({
        data: { targetType: "novel", targetId: novelId, documentId: "doc-book-a-lore" },
      });
    } finally {
      ragConfig.enabled = originalRagEnabled;
      ragConfig.retrievalTraceSampleRate = originalTraceRate;
    }

    // 5. Pending proposal must NOT overwrite confirmed character hard facts.
    const hardFacts = buildRuntimeCharacterHardFacts(
      {
        id: "char-linqing",
        name: "林青",
        role: "主角",
        importanceTier: "lead",
        currentState: "已确认：左手旧伤未愈",
        currentGoal: "已确认：追查古井铜钥匙来源",
        prohibitions: [],
      },
      {
        currentState: "待审未确认：已彻底痊愈",
        currentGoal: "待审未确认：放弃追查",
        pendingReviewFields: ["currentState", "currentGoal"],
      },
    );
    assert.equal(hardFacts.currentState, "已确认：左手旧伤未愈");
    assert.equal(hardFacts.currentGoal, "已确认：追查古井铜钥匙来源");
    assert.deepEqual(hardFacts.pendingReviewFields, ["currentState", "currentGoal"]);

    // 6. P1-01 + P1-A + P1-03 + P1-B + P1-C + P1-D + GenerationContextAssembler (real CharacterDynamicsQueryService + real PayoffLedgerSyncService, NO mocks!):
    //    - Relation stage at Ch 92 with chapterOrder=null must NOT leak; Ch 4 historical stage (isCurrent=false) must be preserved;
    //    - Moved chapter (order moved to 104 while stale chapterOrder=4) must NOT leak into Ch 10;
    //    - Ch 92 paid-off payoff must scrub mutated summary/evidence/riskSignals;
    //    - Ch 8 paid-off payoff touched again at Ch 92 must STAY paid_off at Ch 10 (never revert to overdue).
    await fixture.client.chapter.create({
      data: { id: "eval-ch-moved-104", novelId, order: 104, title: "第104章", content: "移章后内容" },
    });
    await fixture.client.characterRelationStage.createMany({
      data: [
        {
          id: "rel-ch4-ally",
          novelId,
          sourceCharacterId: "char-linqing",
          targetCharacterId: "char-zhouheng",
          chapterId: chapters[3].id,
          chapterOrder: 4,
          stageLabel: "第4章初盟",
          stageSummary: "第4章确立合作",
          sourceType: "chapter_extract",
          isCurrent: false,
        },
        {
          id: "rel-ch92-split-null-order",
          novelId,
          sourceCharacterId: "char-linqing",
          targetCharacterId: "char-zhouheng",
          chapterId: ch92.id,
          chapterOrder: null,
          stageLabel: "第92章决裂",
          stageSummary: "第92章公开对立",
          sourceType: "chapter_extract",
          isCurrent: true,
        },
        {
          id: "rel-moved-104",
          novelId,
          sourceCharacterId: "char-linqing",
          targetCharacterId: "char-shenming",
          chapterId: "eval-ch-moved-104",
          chapterOrder: 4,
          stageLabel: "已移至第104章的关系",
          stageSummary: "移章后不应进入第10章",
          sourceType: "chapter_extract",
          isCurrent: true,
        },
      ],
    });
    await fixture.client.payoffLedgerItem.createMany({
      data: [
        {
          id: "payoff-secret-reveal",
          novelId,
          ledgerKey: "xie-identity-reveal",
          title: "谢长风身份公开",
          summary: "第92章已揭晓真凶",
          scopeType: "book",
          currentStatus: "paid_off",
          firstSeenChapterOrder: 3,
          lastTouchedChapterOrder: 92,
          setupChapterId: ch3.id,
          payoffChapterId: ch92.id,
          lastTouchedChapterId: ch92.id,
          statusReason: "已在第92章附近兑现",
          evidenceJson: JSON.stringify([
            { summary: "第3章古井线索", chapterId: ch3.id },
            { summary: "第92章当众揭穿真凶", chapterId: ch92.id },
          ]),
          riskSignalsJson: JSON.stringify([
            { code: "future_signal", severity: "high", summary: "第92章终极风险" },
          ]),
        },
        {
          id: "payoff-early-paid",
          novelId,
          ledgerKey: "well-key-found",
          title: "古井寻钥",
          summary: "第92章回忆起第8章已兑现的旧事",
          scopeType: "chapter",
          currentStatus: "paid_off",
          firstSeenChapterOrder: 3,
          targetEndChapterOrder: 8,
          lastTouchedChapterOrder: 92,
          setupChapterId: ch3.id,
          payoffChapterId: chapters[7].id,
          lastTouchedChapterId: ch92.id,
          statusReason: "第92章再次提及",
          evidenceJson: JSON.stringify([
            { summary: "第8章已打开暗格兑现", chapterId: chapters[7].id },
            { summary: "第92章回顾", chapterId: ch92.id },
          ]),
        },
      ],
    });
    await fixture.client.creativeDecision.createMany({
      data: [
        {
          id: "dec-past-ch4",
          novelId,
          chapterId: chapters[3].id,
          category: "plot",
          content: "第4章确立：暂不暴露林青左伤",
          importance: "high",
        },
        {
          id: "dec-future-ch50",
          novelId,
          chapterId: chapters[49].id,
          category: "plot",
          content: "第50章确立：谢长风身份彻底败露",
          importance: "high",
        },
      ],
    });
    const { PayoffLedgerSyncService } = require("../dist/services/payoff/PayoffLedgerSyncService.js");
    const payoffService = new PayoffLedgerSyncService();
    const payoffAt10 = await payoffService.getPayoffLedger(novelId, { chapterOrder: 10, syncIfMissing: false });
    const projectedPayoff = payoffAt10.items.find((item) => item.ledgerKey === "xie-identity-reveal");
    assert.ok(projectedPayoff, "Ch 3 established payoff must still be visible at Ch 10");
    assert.notEqual(projectedPayoff.currentStatus, "paid_off", "Ch 92 payoff resolution must not leak into Ch 10");
    assert.equal(projectedPayoff.payoffChapterId, null);
    assert.equal(projectedPayoff.statusReason, null);
    assert.doesNotMatch(projectedPayoff.summary, /第92章已揭晓真凶/, "P1-B: mutated future payoff summary must be scrubbed");
    assert.equal(projectedPayoff.evidence.some((e) => /第92章/.test(e.summary)), false, "P1-B: future chapterId-only evidence must be stripped");
    assert.equal(projectedPayoff.riskSignals.length, 0, "P1-B: future risk signals must be scrubbed");

    const earlyPaidAt10 = payoffAt10.items.find((item) => item.ledgerKey === "well-key-found");
    assert.equal(earlyPaidAt10?.currentStatus, "paid_off", "P1-C: Ch 8 paid-off item touched at Ch 92 must STAY paid_off at Ch 10");
    assert.doesNotMatch(earlyPaidAt10?.summary ?? "", /第92章/, "P1-C: future summary text on early paid item must be scrubbed");

    // P1-D: empty ledger syncIfMissing=true must flow through the same historical projection on the first read.
    await fixture.client.novel.create({ data: { id: "novel-sync-first", title: "首次同步隔离测试" } });
    await fixture.client.chapter.createMany({
      data: [
        { id: "sf-ch-3", novelId: "novel-sync-first", order: 3, title: "第3章", content: "埋设" },
        { id: "sf-ch-92", novelId: "novel-sync-first", order: 92, title: "第92章", content: "兑现" },
      ],
    });
    const syncFirstService = new PayoffLedgerSyncService();
    syncFirstService.syncLedger = async () => {
      await fixture.client.payoffLedgerItem.create({
        data: {
          id: "sf-payoff-1",
          novelId: "novel-sync-first",
          ledgerKey: "sf-key",
          title: "首次同步伏笔",
          summary: "第92章剧透摘要",
          scopeType: "book",
          currentStatus: "paid_off",
          firstSeenChapterOrder: 3,
          lastTouchedChapterOrder: 92,
          setupChapterId: "sf-ch-3",
          payoffChapterId: "sf-ch-92",
          lastTouchedChapterId: "sf-ch-92",
          statusReason: "第92章兑现",
        },
      });
      return { summary: { totalCount: 1, pendingCount: 0, urgentCount: 0, overdueCount: 0, paidOffCount: 1, failedCount: 0, updatedAt: null }, items: [], updatedAt: null };
    };
    const firstRead = await syncFirstService.getPayoffLedger("novel-sync-first", { chapterOrder: 10, syncIfMissing: true });
    const secondRead = await syncFirstService.getPayoffLedger("novel-sync-first", { chapterOrder: 10, syncIfMissing: true });
    assert.notEqual(firstRead.items[0]?.currentStatus, "paid_off", "P1-D: first sync read must project historically");
    assert.equal(firstRead.items[0]?.currentStatus, secondRead.items[0]?.currentStatus, "P1-D: first and second read must match");

    // P1-E: Express GET /:id/payoff-ledger?chapterOrder=10 parses string "10" into numeric 10 (not raw string).
    const { registerNovelPlanningRoutes } = require("../dist/modules/novel/planning/http/novelPlanningRoutes.js");
    const { z } = require("zod");
    const capturedRouteHandlers = new Map();
    let capturedHttpChapterOrder = null;
    registerNovelPlanningRoutes({
      router: {
        get(routePath, ...handlers) { capturedRouteHandlers.set(`GET ${routePath}`, handlers); },
        post() {},
      },
      novelService: {
        async getPayoffLedger(_id, chapterOrder) {
          capturedHttpChapterOrder = chapterOrder;
          return payoffService.getPayoffLedger(novelId, { chapterOrder, includeCurrentChapter: true, syncIfMissing: false });
        },
      },
      idParamsSchema: z.object({ id: z.string() }),
      chapterParamsSchema: z.object({ id: z.string(), chapterId: z.string() }),
      arcPlanParamsSchema: z.object({ id: z.string(), arcId: z.string() }),
      llmGenerateSchema: z.object({}),
      replanSchema: z.object({}),
    });
    const payoffHandlers = capturedRouteHandlers.get("GET /:id/payoff-ledger");
    assert.ok(Array.isArray(payoffHandlers) && payoffHandlers.length >= 2);
    const fakeReq = { params: { id: novelId }, query: { chapterOrder: "10" } };
    let httpBody = null;
    const fakeRes = { status() { return { json(payload) { httpBody = payload; } }; } };
    await new Promise((resolve, reject) => {
      payoffHandlers[0](fakeReq, fakeRes, (err) => (err ? reject(err) : resolve()));
    });
    await payoffHandlers[1](fakeReq, fakeRes, (err) => { if (err) throw err; });
    assert.strictEqual(typeof capturedHttpChapterOrder, "number", "P1-E: route must pass numeric chapterOrder");
    assert.strictEqual(capturedHttpChapterOrder, 10);
    const httpPayoffItem = httpBody?.data?.items?.find((item) => item.ledgerKey === "xie-identity-reveal");
    assert.notEqual(httpPayoffItem?.currentStatus, "paid_off", "P1-E: HTTP ?chapterOrder=10 must isolate Ch 92 payoff");

    const { GenerationContextAssembler } = require("../dist/services/novel/runtime/GenerationContextAssembler.js");
    const { plannerService } = require("../dist/services/planner/PlannerService.js");
    const { ragServices } = require("../dist/services/rag/index.js");
    const { characterResourceLedgerService } = require("../dist/services/novel/characterResource/CharacterResourceLedgerService.js");

    const origEnsurePlan = plannerService.ensureChapterPlan;
    const origRagBuild = ragServices.hybridRetrievalService.buildContextBlock;
    const origResource = characterResourceLedgerService.buildContext;
    let capturedRagOptions = null;
    try {
      plannerService.ensureChapterPlan = async () => ({
        id: "plan-10",
        chapterId: ch10.id,
        planRole: "pressure",
        phaseLabel: "中段",
        title: "第10章计划",
        objective: "推进渡口线索",
        participantsJson: JSON.stringify(["林青", "周衡"]),
        revealsJson: "[]",
        riskNotesJson: "[]",
        mustAdvanceJson: "[]",
        mustPreserveJson: "[]",
        sourceIssueIdsJson: "[]",
        replannedFromPlanId: null,
        hookTarget: "尾钩",
        rawPlanJson: null,
        scenes: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      ragServices.hybridRetrievalService.buildContextBlock = async (_query, opts) => {
        capturedRagOptions = opts;
        return "";
      };
      characterResourceLedgerService.buildContext = async () => null;

      const assembler = new GenerationContextAssembler();
      assembler.worldContextGateway = { getWorldContextBlock: async () => null };
      assembler.continuationService = {
        buildChapterContextPack: async () => ({
          enabled: false,
          sourceType: null,
          sourceId: null,
          sourceTitle: null,
          systemRule: "",
          humanBlock: "",
          antiCopyCorpus: [],
        }),
      };
      assembler.styleBindingService = {
        resolveForGeneration: async () => ({
          matchedBindings: [],
          compiledBlocks: null,
          effectiveStyleProfileId: null,
          taskStyleProfileId: null,
          activeSourceTargets: [],
          activeSourceLabels: [],
          globalAntiAiRuleIds: [],
          styleAntiAiRuleIds: [],
          sanitizedGenerationProfile: null,
        }),
      };

      const assembled10 = await assembler.assemble(novelId, ch10.id, {}, "audit");
      assert.equal(capturedRagOptions?.purpose, "chapter_writing");
      assert.equal(capturedRagOptions?.maxChapterOrder, 9);
      assert.equal(capturedRagOptions?.strictKnowledgeBindings, true);

      const decisionIds = assembled10.contextPackage.creativeDecisions.map((d) => d.id);
      assert.equal(decisionIds.includes("dec-past-ch4"), true, "past chapter decision must be included");
      assert.equal(decisionIds.includes("dec-future-ch50"), false, "future chapter decision must be excluded");

      const rosterZhouheng = assembled10.contextPackage.characterRoster.find((c) => c.id === "char-zhouheng");
      assert.equal(rosterZhouheng.currentState, null, "CharacterRoster must not fall back to Ch 81 whole-book Character.currentState");
      const rosterLinqing = assembled10.contextPackage.characterRoster.find((c) => c.id === "char-linqing");
      assert.equal(rosterLinqing.currentState, "第9章时点林青状态");

      // P1-01 + P1-A + P1-B: Real characterDynamics + layered chapterWriteContext must NOT leak Ch 81/Ch 92/moved Ch 104,
      // and MUST preserve the historical Ch 4 alliance stage!
      const serializedWriteCtx = JSON.stringify(assembled10.contextPackage.chapterWriteContext);
      assert.doesNotMatch(serializedWriteCtx, /第81章已返回苍梧城/, "characterDynamics must not re-inject Ch 81 future state");
      assert.doesNotMatch(serializedWriteCtx, /第92章决裂/, "P1-A: Ch 92 relation stage with chapterOrder=null must not leak");
      assert.doesNotMatch(serializedWriteCtx, /已移至第104章的关系/, "P1-A: moved chapter relation stage must not leak");
      assert.doesNotMatch(serializedWriteCtx, /第92章已揭晓真凶/, "P1-B: mutated future payoff summary must not enter write context");
      assert.doesNotMatch(serializedWriteCtx, /第92章终极风险/, "P1-B: future payoff risk signals must not enter write context");
      assert.match(serializedWriteCtx, /第4章初盟/, "P1-A: historical Ch 4 relation stage must remain visible at Ch 10");
    } finally {
      plannerService.ensureChapterPlan = origEnsurePlan;
      ragServices.hybridRetrievalService.buildContextBlock = origRagBuild;
      characterResourceLedgerService.buildContext = origResource;
    }

    // 7. P1-F: Whitespace-only future chapters edge case INCLUDING duplicate chapter order across page boundary.
    const { hasNonBlankChapterAfter } = require("../dist/services/state/infrastructure/TrustedSnapshotSelector.js");
    await fixture.client.novel.create({ data: { id: "novel-ws", title: "空白章边界测试" } });
    await fixture.client.chapter.createMany({
      data: [
        { id: "ws-1", novelId: "novel-ws", order: 1, title: "第1章", content: "正文1" },
        { id: "ws-2a", novelId: "novel-ws", order: 2, title: "第2章A", content: "   " },
        { id: "ws-2b", novelId: "novel-ws", order: 2, title: "第2章B", content: "\n\t" },
        { id: "ws-2c", novelId: "novel-ws", order: 2, title: "第2章C", content: "同章序第3条真实正文" },
      ],
    });
    assert.equal(await hasNonBlankChapterAfter(fixture.client, "novel-ws", 1, 2), true, "P1-F: duplicate order across page boundary must not be skipped");
    assert.equal(await hasNonBlankChapterAfter(fixture.client, "novel-ws", 2, 2), false);
  } finally {
    if (savedDbModule) require.cache[dbModulePath] = savedDbModule;
    else delete require.cache[dbModulePath];
    await fixture.cleanup();
  }
});
