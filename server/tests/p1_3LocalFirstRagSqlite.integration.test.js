const test = require("node:test");
const assert = require("node:assert/strict");
const { createHundredChapterSqliteFixture } = require("./helpers/hundredChapterEvalFixture");

function createFakeVectorStore(options = {}) {
  const points = new Map();
  const calls = [];
  return {
    points,
    calls,
    offline: Boolean(options.offline),
    failDelete: Boolean(options.failDelete),
    onUpsert: options.onUpsert ?? null,
    async ensureCollection(dimension) {
      calls.push(["ensureCollection", dimension]);
      if (this.offline) {
        throw new Error("Qdrant 请求失败(503)：service unavailable");
      }
    },
    async upsertPoints(batch) {
      calls.push(["upsertPoints", batch.map((item) => item.id)]);
      if (this.offline) {
        throw new Error("Qdrant 请求失败(503)：service unavailable");
      }
      for (const point of batch) {
        points.set(point.id, point);
      }
      if (this.onUpsert) {
        await this.onUpsert(batch);
      }
    },
    async deletePoints(ids) {
      calls.push(["deletePoints", [...ids]]);
      if (this.offline || this.failDelete) {
        throw new Error("Qdrant 请求失败(503)：ECONNREFUSED");
      }
      for (const id of ids) {
        points.delete(id);
      }
    },
    async search(_vector, limit, filter) {
      calls.push(["search", limit, filter]);
      if (this.offline) {
        throw new Error("Qdrant 请求失败(503)：service unavailable");
      }
      return Array.from(points.values())
        .filter((pt) => {
          if (filter.tenantId && pt.payload.tenantId !== filter.tenantId) return false;
          if (filter.novelId && pt.payload.novelId !== filter.novelId) return false;
          if (filter.ownerTypes?.length && !filter.ownerTypes.includes(pt.payload.ownerType)) return false;
          if (filter.ownerIds?.length && !filter.ownerIds.includes(pt.payload.ownerId)) return false;
          return true;
        })
        .slice(0, limit)
        .map((pt, index) => ({
          id: pt.id,
          score: Math.max(0.5, 0.95 - index * 0.02),
          payload: pt.payload,
        }));
    },
  };
}

function createFakeEmbeddingService(options = {}) {
  const calls = [];
  return {
    calls,
    configured: options.configured ?? true,
    offline: Boolean(options.offline),
    provider: options.provider ?? "openai",
    model: options.model ?? "text-embedding-3-small",
    async isConfiguredForCurrentSettings() {
      return {
        configured: this.configured,
        provider: this.provider,
        model: this.model,
        ...(this.configured ? {} : { reason: "Embedding API key is not configured." }),
      };
    },
    async embedTexts(texts) {
      calls.push(["embedTexts", texts.length, this.provider, this.model]);
      if (!this.configured) {
        throw new Error(`Embedding API key is not configured for provider=${this.provider}.`);
      }
      if (this.offline) {
        throw new Error("Embedding network request failed: ECONNREFUSED.");
      }
      return {
        vectors: texts.map((_, index) => [1, (index + 1) * 0.01, 0.5, 0.25]),
        provider: this.provider,
        model: this.model,
      };
    },
  };
}

function withPatchedRagConfig(ragConfig, patch) {
  const previous = {};
  for (const key of Object.keys(patch)) {
    previous[key] = ragConfig[key];
    ragConfig[key] = patch[key];
  }
  return () => {
    for (const key of Object.keys(previous)) {
      ragConfig[key] = previous[key];
    }
  };
}

function installFixturePrisma(fixture) {
  const dbModulePath = require.resolve("../dist/db/prisma.js");
  const saved = require.cache[dbModulePath];
  const modulesToPurge = Object.keys(require.cache).filter((key) =>
    key.includes("/server/dist/services/rag/")
    || key.includes("/server/dist/services/knowledge/")
    || key.includes("/server/dist/services/novel/artifacts/")
    || key.includes("/server/dist/services/settings/")
    || key.includes("/server/dist/modules/novel/production/syncDiagnostics/"),
  );
  const savedModules = new Map();
  for (const key of modulesToPurge) {
    savedModules.set(key, require.cache[key]);
    delete require.cache[key];
  }
  require.cache[dbModulePath] = {
    id: dbModulePath,
    filename: dbModulePath,
    loaded: true,
    exports: { prisma: fixture.client },
  };
  return () => {
    for (const key of Object.keys(require.cache)) {
      if (
        key.includes("/server/dist/services/rag/")
        || key.includes("/server/dist/services/knowledge/")
        || key.includes("/server/dist/services/novel/artifacts/")
        || key.includes("/server/dist/services/settings/")
        || key.includes("/server/dist/modules/novel/production/syncDiagnostics/")
      ) {
        delete require.cache[key];
      }
    }
    if (saved) {
      require.cache[dbModulePath] = saved;
    } else {
      delete require.cache[dbModulePath];
    }
    for (const [key, mod] of savedModules.entries()) {
      if (mod) {
        require.cache[key] = mod;
      }
    }
  };
}

test("P1.3 SQLite: local-first commit, offline lexical recall, offline delete, fingerprint gating, 3 backfill triggers, and race fence", async () => {
  const fixture = createHundredChapterSqliteFixture();
  const restoreCache = installFixturePrisma(fixture);

  try {
    const { ragConfig } = require("../dist/config/rag.js");
    const { buildContentHash } = require("../dist/services/novel/artifacts/persistence.js");
    const { RagIndexService } = require("../dist/services/rag/RagIndexService.js");
    const { RagWorker } = require("../dist/services/rag/RagWorker.js");
    const { HybridRetrievalService } = require("../dist/services/rag/HybridRetrievalService.js");
    const {
      buildActiveVectorConfigFingerprint,
      readChunkVectorMetadata,
      LOCAL_EMBED_PROVIDER,
    } = require("../dist/services/rag/indexing/sourceIdentity.js");
    const {
      ChapterSyncDiagnosticsService,
    } = require("../dist/modules/novel/production/syncDiagnostics/application/ChapterSyncDiagnosticsService.js");
    const {
      ChapterSyncDiagnosticsRepository,
    } = require("../dist/modules/novel/production/syncDiagnostics/infrastructure/ChapterSyncDiagnosticsRepository.js");
    const { saveRagEmbeddingSettings } = require("../dist/services/settings/RagSettingsService.js");
    const { estimateTokenCount } = require("../dist/services/rag/utils.js");
    const { resolveEmbeddingChunkTokenBudget } = require("../dist/services/rag/embeddingModelLimits.js");

    const restoreConfig = withPatchedRagConfig(ragConfig, {
      enabled: true,
      defaultTenantId: "default",
      embeddingProvider: "openai",
      embeddingModel: "text-embedding-3-small",
      embeddingVersion: 1,
      qdrantUrl: "http://127.0.0.1:6333",
      qdrantCollection: "p1_3_coll_a",
      retrievalTraceSampleRate: 0,
      rerankerEnabled: false,
      contextualRetrievalEnabled: false,
      workerMaxAttempts: 3,
      workerRetryBaseMs: 50,
    });

    try {
      await saveRagEmbeddingSettings({
        embeddingProvider: "openai",
        embeddingModel: "text-embedding-3-small",
        collectionMode: "manual",
        collectionName: "p1_3_coll_a",
        collectionTag: "kb",
        autoReindexOnChange: true,
        embeddingBatchSize: 32,
        embeddingTimeoutMs: 10000,
        embeddingMaxRetries: 0,
        embeddingRetryBaseMs: 100,
        embeddingConcurrency: 2,
      });

      const novel = await fixture.client.novel.create({
        data: {
          id: "p13-novel",
          title: "苍梧夜行录",
          description: "本地优先检索测试小说",
        },
      });
      const ch1 = await fixture.client.chapter.create({
        data: {
          id: "p13-ch-1",
          novelId: novel.id,
          order: 1,
          title: "第一章 枯井残钥",
          content: "林青在苍梧城北废院枯井底拾得半枚刻有星纹的后门铜钥匙，井壁刻着寒鸦宗旧徽。",
        },
      });
      const ch2 = await fixture.client.chapter.create({
        data: {
          id: "p13-ch-2",
          novelId: novel.id,
          order: 2,
          title: "第二章 客栈风声",
          content: "林青在客栈二楼听到掌柜低声议论寒鸦宗十年前血洗青云坊的旧事。",
        },
      });
      const summary1 = await fixture.client.chapterSummary.create({
        data: {
          chapterId: ch1.id,
          novelId: novel.id,
          summary: "林青发现刻有星纹的后门铜钥匙与寒鸦宗旧徽。",
          sourceContentHash: buildContentHash(ch1.content),
        },
      });
      const kdoc = await fixture.client.knowledgeDocument.create({
        data: {
          id: "p13-kdoc-1",
          title: "寒鸦宗密档",
          fileName: "hanya.md",
          status: "enabled",
          latestIndexStatus: "queued",
          activeVersionNumber: 1,
        },
      });
      const kver = await fixture.client.knowledgeDocumentVersion.create({
        data: {
          id: "p13-kver-1",
          documentId: kdoc.id,
          versionNumber: 1,
          content: "寒鸦宗以星纹铜钥匙作为地宫暗门信物，钥匙缺口对应北院石碑。",
          contentHash: buildContentHash("寒鸦宗以星纹铜钥匙作为地宫暗门信物，钥匙缺口对应北院石碑。"),
          charCount: 30,
        },
      });
      await fixture.client.knowledgeDocument.update({
        where: { id: kdoc.id },
        data: { activeVersionId: kver.id },
      });
      await fixture.client.knowledgeBinding.create({
        data: {
          targetType: "novel",
          targetId: novel.id,
          documentId: kdoc.id,
        },
      });

      // --- 1. Unconfigured embedding + offline Qdrant -> local chunks commit & lexical recall works immediately ---
      const embeddingService = createFakeEmbeddingService({ configured: false, offline: true });
      const vectorStore = createFakeVectorStore({ offline: true });
      const ragIndexService = new RagIndexService(embeddingService, vectorStore);
      const ragWorker = new RagWorker(ragIndexService, {
        backfillCooldownMs: 0,
        backfillMaxOwnersPerTick: 1,
      });
      const retrieval = new HybridRetrievalService(embeddingService, vectorStore);
      const diagnosticsService = new ChapterSyncDiagnosticsService(new ChapterSyncDiagnosticsRepository());

      await ragIndexService.enqueueUpsert("chapter", ch1.id);
      await ragIndexService.enqueueUpsert("chapter_summary", ch1.id);
      await ragIndexService.enqueueUpsert("knowledge_document", kdoc.id);

      await ragWorker.runTickOnce();
      await ragWorker.runTickOnce();
      await ragWorker.runTickOnce();

      const ch1Chunks = await fixture.client.knowledgeChunk.findMany({
        where: { ownerType: "chapter", ownerId: ch1.id },
      });
      assert.equal(ch1Chunks.length, 1, "local chapter chunk must commit without embedding/Qdrant");
      assert.equal(ch1Chunks[0].embedProvider, LOCAL_EMBED_PROVIDER);
      assert.ok(ch1Chunks[0].indexedAt instanceof Date);
      assert.equal(readChunkVectorMetadata(ch1Chunks[0].metadataJson).vectorStatus, "local_only");
      assert.equal(vectorStore.calls.length, 0, "unconfigured vector path must not call Qdrant");

      const updatedKdoc = await fixture.client.knowledgeDocument.findUnique({ where: { id: kdoc.id } });
      assert.equal(updatedKdoc.latestIndexStatus, "succeeded", "knowledge_document must succeed locally so recall test works offline");

      // Local lexical search works with unspaced Chinese query while offline
      const offlineHits = await retrieval.retrieve("谁知道后门铜钥匙和寒鸦宗旧徽", {
        novelId: novel.id,
        purpose: "chapter_writing",
        currentChapterOrder: 3,
        maxChapterOrder: 2,
        strictKnowledgeBindings: true,
        finalTopK: 5,
      });
      assert.ok(offlineHits.some((h) => h.ownerType === "chapter" && h.ownerId === ch1.id), "offline lexical recall must find Ch 1");
      assert.ok(offlineHits.some((h) => h.ownerType === "knowledge_document" && h.ownerId === kdoc.id), "offline lexical recall must find bound doc");

      // Sync diagnostics must report degraded (local ready, vector not yet generated), never false current or failed
      const diagLocalOnly = await diagnosticsService.get(novel.id, ch1.id);
      assert.equal(diagLocalOnly.items.find((i) => i.key === "ragChapter").status, "degraded");
      assert.equal(diagLocalOnly.items.find((i) => i.key === "ragSummary").status, "degraded");

      // --- 2. Configured embedding + Qdrant 503 failure -> local ch2 still commits, vectorStatus="failed", no retry storm ---
      embeddingService.configured = true;
      embeddingService.offline = false;
      vectorStore.offline = true;
      const ch2Job = await ragIndexService.enqueueUpsert("chapter", ch2.id);
      await ragWorker.runTickOnce();

      const ch2JobAfter = await fixture.client.ragIndexJob.findUnique({ where: { id: ch2Job.id } });
      assert.equal(ch2JobAfter.status, "succeeded", "local-first upsert succeeds even when Qdrant returns 503");
      const ch2Chunks = await fixture.client.knowledgeChunk.findMany({
        where: { ownerType: "chapter", ownerId: ch2.id },
      });
      assert.equal(ch2Chunks.length, 1);
      const ch2VectorMeta = readChunkVectorMetadata(ch2Chunks[0].metadataJson);
      assert.equal(ch2VectorMeta.vectorStatus, "failed");
      assert.equal(ch2VectorMeta.vectorErrorCode, "qdrant_unavailable");

      const diagVectorFailed = await diagnosticsService.get(novel.id, ch2.id);
      assert.equal(diagVectorFailed.items.find((i) => i.key === "ragChapter").status, "degraded");

      // --- 3. Offline local-first delete -> immediate local removal even when Qdrant deletePoints throws ---
      const tempChapter = await fixture.client.chapter.create({
        data: {
          id: "p13-ch-temp",
          novelId: novel.id,
          order: 3,
          title: "第三章 临时删稿",
          content: "独一无二删稿暗号紫霄玉佩。",
        },
      });
      await ragIndexService.enqueueUpsert("chapter", tempChapter.id);
      await ragWorker.runTickOnce();
      const beforeDeleteHits = await retrieval.retrieve("紫霄玉佩", { novelId: novel.id, finalTopK: 5 });
      assert.ok(beforeDeleteHits.some((h) => h.ownerId === tempChapter.id));

      // Even with Qdrant offline, delete job removes local rows immediately
      const delJob = await ragIndexService.enqueueDelete("chapter", tempChapter.id);
      await ragWorker.runTickOnce();
      assert.equal((await fixture.client.ragIndexJob.findUnique({ where: { id: delJob.id } })).status, "succeeded");
      assert.equal(
        await fixture.client.knowledgeChunk.count({ where: { ownerType: "chapter", ownerId: tempChapter.id } }),
        0,
        "offline delete must remove local chunks immediately",
      );
      const afterDeleteHits = await retrieval.retrieve("紫霄玉佩", { novelId: novel.id, finalTopK: 5 });
      assert.equal(afterDeleteHits.length, 0, "deleted chapter must be immediately unsearchable");

      // --- 4. Qdrant comes online -> Trigger 3 opportunistic piggyback backfill + bounded budget (1 owner/tick) ---
      vectorStore.offline = false;
      const ch4 = await fixture.client.chapter.create({
        data: {
          id: "p13-ch-4",
          novelId: novel.id,
          order: 4,
          title: "第四章 向量恢复",
          content: "林青在山门前遇见了背负古剑的沈惊鸿。",
        },
      });
      await ragIndexService.enqueueUpsert("chapter", ch4.id);
      await ragWorker.runTickOnce(); // Normal upsert succeeds with vectorStatus="ready" -> arms Trigger 3!

      const ch4Chunk = await fixture.client.knowledgeChunk.findFirst({ where: { ownerType: "chapter", ownerId: ch4.id } });
      const fpA = buildActiveVectorConfigFingerprint();
      assert.equal(readChunkVectorMetadata(ch4Chunk.metadataJson).vectorStatus, "ready");
      assert.equal(readChunkVectorMetadata(ch4Chunk.metadataJson).vectorConfigFingerprint, fpA);
      assert.equal((await diagnosticsService.get(novel.id, ch4.id)).items.find((i) => i.key === "ragChapter").status, "current");

      // Count remaining pending owners before idle tick (ch1, summary1, kdoc, ch2 = 4 owners)
      const countReadyBefore = async () => {
        const all = await fixture.client.knowledgeChunk.findMany({ where: { tenantId: "default" } });
        return all.filter((r) => readChunkVectorMetadata(r.metadataJson).vectorStatus === "ready").length;
      };
      const readyBeforeIdle = await countReadyBefore();
      assert.equal(readyBeforeIdle, 1);

      // Single idle tick processes STRICTLY 1 owner (fixed budget maxOwnersPerTick=1)!
      await ragWorker.runTickOnce();
      assert.equal(await countReadyBefore(), 2, "idle piggyback must respect maxOwnersPerTick=1 budget");

      // Drain remaining 3 owners across 3 idle ticks
      await ragWorker.runTickOnce();
      await ragWorker.runTickOnce();
      await ragWorker.runTickOnce();
      assert.equal(await countReadyBefore(), 5, "all pending local chunks must reach vector ready via idle backfill");

      // Next idle tick marks exhausted; subsequent idle tick does ZERO extra embedding calls
      const embedCallsBeforeExhausted = embeddingService.calls.length;
      await ragWorker.runTickOnce();
      await ragWorker.runTickOnce();
      assert.equal(embeddingService.calls.length, embedCallsBeforeExhausted, "exhausted backfill must stop scanning/embedding");

      // Stale summary (sourceContentHash cleared after manual prose edit) must burn 0 embedding calls and back off cleanly
      await fixture.client.chapterSummary.update({
        where: { chapterId: ch1.id },
        data: { sourceContentHash: null },
      });
      await fixture.client.knowledgeChunk.updateMany({
        where: { ownerType: "chapter_summary", ownerId: ch1.id },
        data: {
          embedProvider: LOCAL_EMBED_PROVIDER,
          metadataJson: JSON.stringify({
            sourceContentHash: buildContentHash(ch1.content),
            sourceSummaryHash: "stale-summary-hash",
            vectorStatus: "local_only",
            vectorConfigFingerprint: null,
          }),
        },
      });
      ragWorker.notifyVectorConfigUpdated();
      const embedCallsBeforeStaleSkip = embeddingService.calls.length;
      await ragWorker.runTickOnce();
      await ragWorker.runTickOnce();
      assert.equal(
        embeddingService.calls.length,
        embedCallsBeforeStaleSkip,
        "stale summary chunk must be skipped before calling embedTexts and backed off cleanly",
      );
      // Restore ch1 summary hash so later diagnostics checks remain consistent
      await fixture.client.chapterSummary.update({
        where: { chapterId: ch1.id },
        data: { sourceContentHash: buildContentHash(ch1.content) },
      });
      const ch1SummaryReindex = await ragIndexService.enqueueUpsert("chapter_summary", ch1.id);
      await ragIndexService.processJob(ch1SummaryReindex);
      await ragIndexService.updateJobStatus(ch1SummaryReindex.id, { status: "succeeded" });

      // Diagnostics for ch1 and ch1 summary now upgrade from degraded -> current!
      const diagCh1Ready = await diagnosticsService.get(novel.id, ch1.id);
      assert.equal(diagCh1Ready.items.find((i) => i.key === "ragChapter").status, "current");
      assert.equal(diagCh1Ready.items.find((i) => i.key === "ragSummary").status, "current");
      assert.ok(summary1.chapterId === ch1.id);

      // --- 5. Config switch (fingerprint mismatch): stale vector-only hits REJECTED, keyword hits preserved, Trigger 2 backfill upgrades ---
      await saveRagEmbeddingSettings({
        embeddingProvider: "siliconflow",
        embeddingModel: "BAAI/bge-m3",
        collectionMode: "manual",
        collectionName: "p1_3_coll_b",
        collectionTag: "kb",
        autoReindexOnChange: true,
        embeddingBatchSize: 32,
        embeddingTimeoutMs: 10000,
        embeddingMaxRetries: 0,
        embeddingRetryBaseMs: 100,
        embeddingConcurrency: 2,
      });
      embeddingService.provider = "siliconflow";
      embeddingService.model = "BAAI/bge-m3";
      const fpB = buildActiveVectorConfigFingerprint();
      assert.notEqual(fpB, fpA);

      // Simulate vector-only query (terms not matching lexical text) while Qdrant still holds old coll_a points
      const staleVectorOnlyHits = await retrieval.retrieve("完全不匹配的纯语义向量词", {
        novelId: novel.id,
        ownerTypes: ["chapter"],
        finalTopK: 5,
      });
      assert.equal(staleVectorOnlyHits.length, 0, "stale vector points with old fingerprint must be rejected from fusion");

      // Diagnostics reflects config mismatch as degraded
      const diagMismatch = await diagnosticsService.get(novel.id, ch1.id);
      assert.equal(diagMismatch.items.find((i) => i.key === "ragChapter").status, "degraded");

      // Trigger 2: explicit vector_backfill queues mismatched owners & normal upsert takes priority over backfill!
      const backfillQueued = await ragIndexService.enqueueVectorBackfill({ scope: "novel", id: novel.id });
      assert.ok(backfillQueued.count >= 4);

      const urgentCh = await fixture.client.chapter.create({
        data: {
          id: "p13-ch-urgent",
          novelId: novel.id,
          order: 5,
          title: "第五章 优先队列测试",
          content: "林青发现高优新章应当插队先于向量补建执行。",
        },
      });
      const urgentJob = await ragIndexService.enqueueUpsert("chapter", urgentCh.id);
      const nextPicked = await ragIndexService.getNextRunnableJob();
      assert.equal(nextPicked.id, urgentJob.id, "normal upsert must always preempt queued vector_backfill jobs");

      // Fail a vector_backfill job on knowledge_document and prove latestIndexStatus stays "succeeded"
      vectorStore.offline = true;
      const kdocBackfill = await ragIndexService.enqueueOwnerJob("rebuild", "knowledge_document", kdoc.id, {
        payload: { mode: "vector_backfill" },
        maxAttempts: 1,
      });
      // Process urgentCh first (normal upsert succeeds locally), then drain until kdocBackfill fails
      await ragWorker.runTickOnce();
      await ragIndexService.updateJobStatus(kdocBackfill.id, { status: "failed", lastError: "qdrant offline" });
      const kdocAfterBackfillFail = await fixture.client.knowledgeDocument.findUnique({ where: { id: kdoc.id } });
      assert.equal(
        kdocAfterBackfillFail.latestIndexStatus,
        "succeeded",
        "failed vector_backfill must never revoke knowledge_document local recall status",
      );

      // --- 6. Race guard: prose updated mid-backfill MUST NOT publish old vectors & cleans up Qdrant ---
      vectorStore.offline = false;
      const raceChapter = await fixture.client.chapter.create({
        data: {
          id: "p13-ch-race",
          novelId: novel.id,
          order: 6,
          title: "第六章 并发改稿竞态",
          content: "初版正文包含旧秘密墨玉令牌。",
        },
      });
      // Commit local-only first
      embeddingService.configured = false;
      const raceUpsert = await ragIndexService.enqueueUpsert("chapter", raceChapter.id);
      await ragIndexService.processJob(raceUpsert);
      await ragIndexService.updateJobStatus(raceUpsert.id, { status: "succeeded" });

      const raceChunkBefore = await fixture.client.knowledgeChunk.findFirst({
        where: { ownerType: "chapter", ownerId: raceChapter.id },
      });
      assert.equal(readChunkVectorMetadata(raceChunkBefore.metadataJson).vectorStatus, "local_only");

      // Enable vector sync and mutate chapter prose in SQLite right inside upsertPoints!
      embeddingService.configured = true;
      vectorStore.onUpsert = async () => {
        await fixture.client.chapter.update({
          where: { id: raceChapter.id },
          data: {
            content: "新版正文已彻底删除旧秘密，改为白鹤玉佩。",
            updatedAt: new Date(Date.now() + 5000),
          },
        });
      };
      const raceBackfillJob = await ragIndexService.enqueueOwnerJob("rebuild", "chapter", raceChapter.id, {
        payload: { mode: "vector_backfill" },
      });
      const raceOutcome = await ragIndexService.processJob(raceBackfillJob);
      vectorStore.onUpsert = null;

      assert.equal(raceOutcome.skipped, true, "stale backfill after concurrent prose edit must abort publication");
      assert.equal(vectorStore.points.has(raceChunkBefore.id), false, "stale Qdrant point must be cleaned up immediately");
      const raceChunkAfter = await fixture.client.knowledgeChunk.findUnique({ where: { id: raceChunkBefore.id } });
      assert.notEqual(
        readChunkVectorMetadata(raceChunkAfter.metadataJson).vectorStatus,
        "ready",
        "stale chunk must NEVER be marked vectorStatus=ready after prose drift",
      );

      // --- 7. Smaller model token budget (bge-large-zh-v1.5 = 435 tokens) triggers automatic re-chunk on backfill ---
      const longChapter = await fixture.client.chapter.create({
        data: {
          id: "p13-ch-long",
          novelId: novel.id,
          order: 7,
          title: "第七章 长章重切分",
          content: "深宫夜雨，长灯未熄，旧怨与新局同时压来，寒鸦宗旧部暗中潜伏。".repeat(30),
        },
      });
      // Commit under OpenAI (800-char chunk fits into 1 chunk > 435 tokens)
      await saveRagEmbeddingSettings({
        embeddingProvider: "openai",
        embeddingModel: "text-embedding-3-small",
        collectionMode: "manual",
        collectionName: "p1_3_coll_a",
        collectionTag: "kb",
        autoReindexOnChange: true,
        embeddingBatchSize: 32,
        embeddingTimeoutMs: 10000,
        embeddingMaxRetries: 0,
        embeddingRetryBaseMs: 100,
        embeddingConcurrency: 2,
      });
      embeddingService.configured = false;
      const longJob = await ragIndexService.enqueueUpsert("chapter", longChapter.id);
      await ragIndexService.processJob(longJob);
      await ragIndexService.updateJobStatus(longJob.id, { status: "succeeded" });
      const beforeRechunk = await fixture.client.knowledgeChunk.findMany({
        where: { ownerType: "chapter", ownerId: longChapter.id },
      });
      assert.ok(
        beforeRechunk.some((r) => estimateTokenCount(r.chunkText) > resolveEmbeddingChunkTokenBudget("siliconflow", "BAAI/bge-large-zh-v1.5")),
        "precondition: initial local chunk exceeds bge-large-zh-v1.5 token budget",
      );

      // Switch to siliconflow bge-large-zh-v1.5 and run vector_backfill
      await saveRagEmbeddingSettings({
        embeddingProvider: "siliconflow",
        embeddingModel: "BAAI/bge-large-zh-v1.5",
        collectionMode: "manual",
        collectionName: "p1_3_coll_bge",
        collectionTag: "kb",
        autoReindexOnChange: true,
        embeddingBatchSize: 32,
        embeddingTimeoutMs: 10000,
        embeddingMaxRetries: 0,
        embeddingRetryBaseMs: 100,
        embeddingConcurrency: 2,
      });
      embeddingService.configured = true;
      embeddingService.provider = "siliconflow";
      embeddingService.model = "BAAI/bge-large-zh-v1.5";
      const bgeBackfillJob = await ragIndexService.enqueueOwnerJob("rebuild", "chapter", longChapter.id, {
        payload: { mode: "vector_backfill" },
      });
      const bgeResult = await ragIndexService.processJob(bgeBackfillJob);
      assert.equal(bgeResult.vectorStatus, "ready");
      const afterRechunk = await fixture.client.knowledgeChunk.findMany({
        where: { ownerType: "chapter", ownerId: longChapter.id },
      });
      const budget = resolveEmbeddingChunkTokenBudget("siliconflow", "BAAI/bge-large-zh-v1.5");
      assert.ok(afterRechunk.length > beforeRechunk.length, "backfill must auto-rechunk oversized local chunks for smaller token limit");
      assert.ok(afterRechunk.every((r) => estimateTokenCount(r.chunkText) <= budget));
      assert.ok(afterRechunk.every((r) => readChunkVectorMetadata(r.metadataJson).vectorStatus === "ready"));
    } finally {
      restoreConfig();
    }
  } finally {
    restoreCache();
    await fixture.cleanup();
  }
});

test("P1.3 SQLite 100-chapter Chinese cross-chapter Recall@5 baseline (zero vector / pure offline lexical mode)", async () => {
  const fixture = createHundredChapterSqliteFixture();
  const restoreCache = installFixturePrisma(fixture);

  try {
    const { ragConfig } = require("../dist/config/rag.js");
    const { buildContentHash } = require("../dist/services/novel/artifacts/persistence.js");
    const { HybridRetrievalService } = require("../dist/services/rag/HybridRetrievalService.js");
    const { LOCAL_EMBED_MODEL, LOCAL_EMBED_PROVIDER, LOCAL_EMBED_VERSION } = require("../dist/services/rag/indexing/sourceIdentity.js");

    const restoreConfig = withPatchedRagConfig(ragConfig, {
      enabled: true,
      defaultTenantId: "default",
      keywordCandidates: 40,
      finalTopK: 5,
      retrievalTraceSampleRate: 0,
      rerankerEnabled: false,
    });

    try {
      const { novelId, chapters } = await fixture.seed(buildContentHash);

      // Plant distinct deterministic evidence at Ch 3, 5, 8, 12, 24, 37, and a weak recent distractor at Ch 79.
      // Crucially, EVERY chapter 1..100 contains protagonist "林青" to stress-test high-frequency candidate truncation!
      const planted = new Map([
        [3, "第三章正文：林青在苍梧城废院古井底拾得一枚星纹铜钥匙，后门铜钥匙背面刻着寒鸦徽记。"],
        [5, "第五章正文：林青遭玄冰掌击中左肩，寒毒入脉导致雨夜旧伤复发，需赤阳草压制。"],
        [8, "第八章正文：林青潜入藏书阁夹层发现谢长风写给北境监军的密信与密道暗门图纸。"],
        [12, "第十二章正文：老掌柜临终前将青冥剑谱残页托付给林青，叮嘱查清十年前灭门之约真相。"],
        [24, "第二十四章正文：林青在渡口雨幕中将玄铁令牌亲手转交给苏瑶保管，约定三日后城南汇合。"],
        [37, "第三十七章正文：苍梧商盟长老突然撕毁盟约，在血契大堂设伏围攻林青一行。"],
        [79, "第七十九章正文：林青站在客栈窗边望向远山，盘算明日赶路行程，夜风微凉。"],
      ]);

      const nowBase = Date.UTC(2026, 0, 1, 0, 0, 0);
      const chunkRows = [];
      for (const ch of chapters) {
        const content = planted.get(ch.order)
          ?? `第${ch.order}章正文：林青沿青石长街巡查市集风声，随手记下往来商队行踪。`;
        const updatedAt = new Date(nowBase + ch.order * 60_000);
        await fixture.client.chapter.update({
          where: { id: ch.id },
          data: { content, updatedAt },
        });
        chunkRows.push({
          id: `p13-chk-${String(ch.order).padStart(3, "0")}`,
          tenantId: "default",
          ownerType: "chapter",
          ownerId: ch.id,
          novelId,
          title: ch.title,
          chunkText: content,
          chunkHash: `hash-${ch.order}`,
          chunkOrder: 0,
          tokenEstimate: 40,
          language: "zh",
          metadataJson: JSON.stringify({
            order: ch.order,
            chapterOrder: ch.order,
            sourceContentHash: buildContentHash(content),
            updatedAt: updatedAt.toISOString(),
            vectorStatus: "local_only",
            vectorConfigFingerprint: null,
          }),
          embedProvider: LOCAL_EMBED_PROVIDER,
          embedModel: LOCAL_EMBED_MODEL,
          embedVersion: LOCAL_EMBED_VERSION,
          indexedAt: updatedAt,
          updatedAt,
        });
      }
      await fixture.client.knowledgeChunk.createMany({ data: chunkRows });

      // Pure offline mode: embedding throws, Qdrant throws
      const offlineEmbedding = createFakeEmbeddingService({ configured: false, offline: true });
      const offlineVectorStore = createFakeVectorStore({ offline: true });
      const retrieval = new HybridRetrievalService(offlineEmbedding, offlineVectorStore);

      // 1. Regression: Ch 80 query — Ch 3 exact evidence MUST decisively beat Ch 79 weak hit despite distance=77!
      const ch80ExactVsRecent = await retrieval.retrieve("林青 谢长风 星纹铜钥匙", {
        novelId,
        purpose: "chapter_writing",
        currentChapterOrder: 80,
        maxChapterOrder: 79,
        narrativeDecayRate: 0.05,
        strictKnowledgeBindings: true,
        finalTopK: 5,
      });
      assert.ok(ch80ExactVsRecent.length > 0);
      assert.equal(
        ch80ExactVsRecent[0].ownerId,
        "eval-ch-003",
        `Ch 3 exact evidence must rank #1 over Ch 79 weak hit; got ${ch80ExactVsRecent.map((h) => `${h.ownerId}:${h.score.toFixed(4)}`).join(", ")}`,
      );
      const ch79Hit = ch80ExactVsRecent.find((h) => h.ownerId === "eval-ch-079");
      if (ch79Hit) {
        assert.ok(ch80ExactVsRecent[0].score > ch79Hit.score * 1.5, "Ch 3 exact score must stay substantially higher than Ch 79 weak mention");
      }

      // 2. Regression: Historical Ch 10 rewrite immune to 90 newer future chapters filling LIMIT 40!
      const ch10Rewrite = await retrieval.retrieve("林青 铜钥匙", {
        novelId,
        purpose: "chapter_writing",
        currentChapterOrder: 10,
        maxChapterOrder: 9,
        strictKnowledgeBindings: true,
        finalTopK: 5,
      });
      assert.equal(ch10Rewrite[0]?.ownerId, "eval-ch-003", "historical Ch 10 rewrite must recall Ch 3 despite 90 newer chapters");
      assert.ok(
        ch10Rewrite.every((h) => Number(h.ownerId.replace("eval-ch-", "")) <= 9),
        "historical Ch 10 rewrite must never leak chapters >= 10",
      );

      // 3. 6-query Chinese cross-chapter Recall@5 benchmark from Ch 80 (including unspaced natural sentences!)
      const benchmarkCases = [
        { name: "Ch 3 unspaced key question", query: "谁知道后门铜钥匙的存在", expectedChapterId: "eval-ch-003" },
        { name: "Ch 5 long-term injury", query: "林青之前左肩寒毒入脉需要什么草药压制", expectedChapterId: "eval-ch-005" },
        { name: "Ch 8 secret letter & tunnel", query: "藏书阁夹层里的谢长风密信和密道暗门图纸", expectedChapterId: "eval-ch-008" },
        { name: "Ch 12 foreshadowing promise", query: "青冥剑谱残页与十年前灭门之约的来历", expectedChapterId: "eval-ch-012" },
        { name: "Ch 24 token handoff", query: "林青把玄铁令牌转交给苏瑶的渡口约定", expectedChapterId: "eval-ch-024" },
        { name: "Ch 37 faction betrayal", query: "苍梧商盟在血契大堂撕毁盟约围攻", expectedChapterId: "eval-ch-037" },
      ];

      let hitsInTop5 = 0;
      for (const item of benchmarkCases) {
        const results = await retrieval.retrieve(item.query, {
          novelId,
          purpose: "chapter_writing",
          currentChapterOrder: 80,
          maxChapterOrder: 79,
          narrativeDecayRate: 0.05,
          strictKnowledgeBindings: true,
          finalTopK: 5,
        });
        const topIds = results.map((r) => r.ownerId);
        assert.ok(
          topIds.includes(item.expectedChapterId),
          `Recall@5 miss for [${item.name}]: expected ${item.expectedChapterId} in [${topIds.join(", ")}]`,
        );
        hitsInTop5 += 1;
      }
      assert.equal(hitsInTop5, benchmarkCases.length, "100-chapter offline Chinese Recall@5 baseline must hit 6/6");
    } finally {
      restoreConfig();
    }
  } finally {
    restoreCache();
    await fixture.cleanup();
  }
});
