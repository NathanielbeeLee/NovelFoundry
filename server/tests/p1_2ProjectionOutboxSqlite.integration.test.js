const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { PrismaClient } = require("@prisma/client");
const { PrismaBetterSqlite3 } = require("@prisma/adapter-better-sqlite3");

function createTempSqliteClient() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "novelfoundry-p1-2-outbox-"));
  const file = path.join(dir, "p1_2.sqlite");
  const serverCwd = path.join(__dirname, "..");
  const ddl = execFileSync(
    "pnpm",
    ["exec", "prisma", "migrate", "diff", "--from-empty", "--to-schema", "src/prisma/schema.sqlite.prisma", "--script"],
    { cwd: serverCwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
  );
  const sqlite = new Database(file);
  try {
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("synchronous = NORMAL");
    sqlite.exec(ddl);
  } finally {
    sqlite.close();
  }
  const client = new PrismaClient({
    adapter: new PrismaBetterSqlite3({ url: `file:${file}`, timeout: 5000 }),
  });
  return {
    client,
    file,
    async cleanup() {
      await client.$disconnect();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function buildDeltaOutput(summary, options = {}) {
  return {
    summary,
    concreteFacts: [
      {
        category: "completed",
        text: `${summary}-事实`,
      },
    ],
    stateDeltas: {
      summary,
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
      payoffLedger: options.requiresFullReconcile ? "full_reconcile" : "skip",
      characterDynamics: "skip",
    },
    requiresFullReconcile: Boolean(options.requiresFullReconcile),
    confidence: 0.95,
  };
}

test("P1.2 SQLite fault-injection: durable outbox, lease recovery/fencing, A1->B2->A3, stage checkpoints, stale classification, and all write paths", async () => {
  const env = createTempSqliteClient();
  const dbModulePath = require.resolve("../dist/db/prisma.js");
  const savedDbModule = require.cache[dbModulePath];
  require.cache[dbModulePath] = {
    id: dbModulePath,
    filename: dbModulePath,
    loaded: true,
    exports: { prisma: env.client },
  };

  const promptRunner = require("../dist/prompting/core/promptRunner.js");
  const savedRunStructuredPrompt = promptRunner.runStructuredPrompt;

  try {
    const {
      persistChapterUpdate,
    } = require("../dist/services/novel/coreCrud/infrastructure/ChapterUpdatePersistence.js");
    const {
      restoreSnapshotContent,
    } = require("../dist/services/novel/coreCrud/infrastructure/SnapshotRestorePersistence.js");
    const {
      NovelCoreCrudService,
    } = require("../dist/services/novel/coreCrud/application/NovelCoreCrudService.js");
    const {
      VolumeChapterSyncService,
    } = require("../dist/services/novel/volume/VolumeChapterSyncService.js");
    const {
      hasActivePolishWork,
    } = require("../dist/modules/novel/quality/infrastructure/polish/PolishUndoStore.js");
    const {
      ChapterArtifactSyncService,
    } = require("../dist/services/novel/runtime/ChapterArtifactSyncService.js");
    const {
      ChapterArtifactBackgroundSyncService,
    } = require("../dist/services/novel/runtime/ChapterArtifactBackgroundSyncService.js");
    const {
      NovelSideEffectJobService,
    } = require("../dist/events/sideEffects/NovelSideEffectJobService.js");
    const {
      NovelSideEffectJobHandlers,
    } = require("../dist/events/sideEffects/NovelSideEffectJobHandlers.js");
    const {
      NovelSideEffectWorker,
    } = require("../dist/events/sideEffects/NovelSideEffectWorker.js");
    const {
      buildContentHash,
    } = require("../dist/services/novel/artifacts/persistence.js");
    const {
      SideEffectLeaseLostError,
    } = require("../dist/events/sideEffects/NovelSideEffectJobTypes.js");

    const novel = await env.client.novel.create({
      data: {
        id: "novel-p12",
        title: "P1.2 持久化投影验证书",
      },
    });
    const ch1 = await env.client.chapter.create({
      data: {
        id: "ch-1",
        novelId: novel.id,
        order: 1,
        title: "第一章 初入苍梧",
        content: "",
      },
    });
    const ch2 = await env.client.chapter.create({
      data: {
        id: "ch-2",
        novelId: novel.id,
        order: 2,
        title: "第二章 铜钥初现",
        content: "初始第二章正文。",
      },
    });

    // Helper to build an isolated worker bound to our real SQLite client + dynamic monotonic clock.
    let currentTime = new Date(Date.now() + 5_000);
    const createWorker = (workerId, overrides = {}) => {
      const bgSync = new ChapterArtifactBackgroundSyncService();
      const jobService = new NovelSideEffectJobService({
        db: env.client,
        now: overrides.now ?? (() => currentTime),
        random: () => 0,
        retryBaseMs: 500,
        retryMaxMs: 2000,
        retryJitterMs: 0,
      });
      const handlers = overrides.handlers ?? new NovelSideEffectJobHandlers({
        runChapterProjectionSync: (novelId, chapterId, content, options) => (
          bgSync.runChapterSyncNow(novelId, chapterId, content, options)
        ),
      });
      const worker = new NovelSideEffectWorker(jobService, handlers, {
        workerId,
        leaseMs: overrides.leaseMs ?? 1000,
        pollMs: 1000,
        recoverIntervalMs: overrides.recoverIntervalMs ?? 500,
        now: overrides.now ?? (() => currentTime),
      });
      return { worker, jobService, handlers, bgSync };
    };

    // -------------------------------------------------------------------------
    // Scenario 1: Atomic outbox enqueue on prose save + post-crash recovery
    // -------------------------------------------------------------------------
    const proseA = "第一章正文A：林青在古井底拾得星纹铜钥匙，转身离开雾巷。";
    await persistChapterUpdate(env.client, novel.id, ch1.id, {
      content: proseA,
      expectedContent: "",
    });
    const jobsAfterSave = await env.client.novelSideEffectJob.findMany({
      where: { novelId: novel.id, jobType: "chapter.projectionSync" },
    });
    assert.equal(jobsAfterSave.length, 1, "prose save must atomically enqueue chapter.projectionSync");
    assert.equal(jobsAfterSave[0].status, "pending");
    const save1Payload = JSON.parse(jobsAfterSave[0].payloadJson);
    assert.equal(save1Payload.contentHash, buildContentHash(proseA));

    // Simulate crash immediately after DB commit: a fresh worker recovers without re-saving prose.
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.chapter.artifact_delta.extract") {
        return { output: buildDeltaOutput("A1摘要") };
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };
    const recovered1 = createWorker("worker-recover-1");
    await recovered1.worker.tick();

    const job1After = await env.client.novelSideEffectJob.findUnique({ where: { id: jobsAfterSave[0].id } });
    assert.equal(job1After.status, "succeeded", `job1 failed with: ${job1After.lastError}`);
    assert.equal(job1After.lastError, null);
    const summary1 = await env.client.chapterSummary.findUnique({ where: { chapterId: ch1.id } });
    assert.equal(summary1?.summary, "A1摘要");
    assert.equal(summary1?.sourceContentHash, buildContentHash(proseA));
    const ckpt1 = await env.client.chapterArtifactSyncCheckpoint.findFirst({
      where: { novelId: novel.id, chapterId: ch1.id, artifactType: "artifact_delta" },
    });
    assert.equal(ckpt1?.status, "succeeded");
    assert.equal(JSON.parse(ckpt1.metadataJson).saveEventId, save1Payload.saveEventId);
    const ragJobsAfter1 = await env.client.ragIndexJob.findMany({
      where: { ownerId: ch1.id },
    });
    assert.ok(
      ragJobsAfter1.some((row) => row.ownerType === "chapter")
        && ragJobsAfter1.some((row) => row.ownerType === "chapter_summary"),
      "chapter and chapter_summary RAG index jobs must be enqueued in the same source-locked transaction",
    );

    // -------------------------------------------------------------------------
    // Scenario 2: Expired lease recovery & maxAttempts -> dead exhaustion
    // -------------------------------------------------------------------------
    const crashJob = await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "pending",
        idempotencyKey: "chapter.projectionSync:novel-p12:ch-crash-test:ev-crash",
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch1.id,
          saveEventId: "ev-crash",
          contentHash: buildContentHash(proseA),
          artifactSyncMode: "adaptive",
        }),
        attempts: 0,
        maxAttempts: 2,
        runAfter: currentTime,
      },
    });
    const svcLease = new NovelSideEffectJobService({
      db: env.client,
      now: () => currentTime,
    });
    const leased1 = await svcLease.leaseNext({ workerId: "crashed-w1", leaseMs: 1000, now: currentTime });
    assert.equal(leased1.id, crashJob.id);
    assert.equal(leased1.attempts, 1);
    assert.ok(leased1.leaseOwner.startsWith("crashed-w1:"));

    // Advance clock past lease expiry: recovery requeues (attempts 1 < maxAttempts 2) and worker-2 leases with new token.
    currentTime = new Date(currentTime.getTime() + 2000);
    const recoveredCount1 = await svcLease.recoverExpiredRunningJobs(currentTime);
    assert.equal(recoveredCount1, 1);
    const afterRecover1 = await env.client.novelSideEffectJob.findUnique({ where: { id: crashJob.id } });
    assert.equal(afterRecover1.status, "failed");

    const leased2 = await svcLease.leaseNext({ workerId: "crashed-w1", leaseMs: 1000, now: currentTime });
    assert.equal(leased2.attempts, 2);
    assert.notEqual(leased2.leaseOwner, leased1.leaseOwner, "reclaimed lease must use a fresh unique claim token");

    // Crash again -> advance past lease expiry -> attempts (2) >= maxAttempts (2) -> dead!
    currentTime = new Date(currentTime.getTime() + 2000);
    const recoveredCount2 = await svcLease.recoverExpiredRunningJobs(currentTime);
    assert.equal(recoveredCount2, 1);
    const deadJob = await env.client.novelSideEffectJob.findUnique({ where: { id: crashJob.id } });
    assert.equal(deadJob.status, "dead");
    assert.ok(deadJob.finishedAt instanceof Date);

    // -------------------------------------------------------------------------
    // Scenario 3: A1 -> B2 -> A3 (same contentHash!) lease-fenced late commit + checkpoint isolation
    // -------------------------------------------------------------------------
    const proseA1 = "第一章A1与A3同文正文：夜雨落于青铜古门。";
    const proseB2 = "第一章B2临时改写正文：烈日映照铁索桥。";

    await persistChapterUpdate(env.client, novel.id, ch1.id, {
      content: proseA1,
      expectedContent: proseA,
    });

    let releaseA1;
    let a1EnteredLlm;
    const a1Paused = new Promise((resolve) => { releaseA1 = resolve; });
    const a1Started = new Promise((resolve) => { a1EnteredLlm = resolve; });
    let deltaPromptCount = 0;

    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.chapter.artifact_delta.extract") {
        deltaPromptCount += 1;
        if (deltaPromptCount === 1) {
          a1EnteredLlm();
          await a1Paused;
          return { output: buildDeltaOutput("迟到的A1脏结果") };
        }
        return { output: buildDeltaOutput("新鲜的A3结果") };
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };

    const workerA1 = createWorker("worker-a1", { leaseMs: 60_000 });
    const a1TickPromise = workerA1.worker.tick();
    await a1Started;

    // While A1 is paused mid-LLM, save B2 then revert to A3 (exact same prose/contentHash as A1!).
    await persistChapterUpdate(env.client, novel.id, ch1.id, {
      content: proseB2,
      expectedContent: proseA1,
    });
    await persistChapterUpdate(env.client, novel.id, ch1.id, {
      content: proseA1,
      expectedContent: proseB2,
    });

    // Release A1: even though chapter.content equals proseA1, A1's lease was revoked by B2/A3!
    releaseA1();
    await a1TickPromise;

    const summaryAfterLateA1 = await env.client.chapterSummary.findUnique({ where: { chapterId: ch1.id } });
    assert.equal(summaryAfterLateA1?.sourceContentHash, null, "superseded A1 worker must be fenced out even when A3 restored identical contentHash");
    assert.notEqual(summaryAfterLateA1?.summary, "迟到的A1脏结果", "superseded A1 worker must never overwrite summary");

    // Now fresh worker processes A3 and must NOT skip extraction despite identical contentHash.
    const workerA3 = createWorker("worker-a3", { leaseMs: 60_000 });
    await workerA3.worker.tick();

    const summaryAfterA3 = await env.client.chapterSummary.findUnique({ where: { chapterId: ch1.id } });
    assert.equal(summaryAfterA3?.summary, "新鲜的A3结果");
    assert.equal(deltaPromptCount, 2, "A3 must execute fresh extraction with its own saveEventId");

    // -------------------------------------------------------------------------
    // Scenario 4: Stage-independent checkpoints (Stage 1 succeeds, Stage 2 crashes -> replay skips Stage 1)
    // -------------------------------------------------------------------------
    const proseStage = "第一章需要全量伏笔对账的正文内容。";
    await persistChapterUpdate(env.client, novel.id, ch1.id, {
      content: proseStage,
      expectedContent: proseA1,
    });

    let stage1Calls = 0;
    let stage2Calls = 0;
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.chapter.artifact_delta.extract") {
        stage1Calls += 1;
        return { output: buildDeltaOutput("阶段一摘要", { requiresFullReconcile: true }) };
      }
      if (asset.id === "novel.payoff_ledger.sync") {
        stage2Calls += 1;
        if (stage2Calls === 1) {
          throw new Error("simulated stage 2 crash during payoff reconcile");
        }
        return {
          output: {
            items: [
              {
                ledgerKey: "star_copper_key",
                title: "星纹铜钥匙",
                summary: "第一章埋设的铜钥匙伏笔。",
                scopeType: "book",
                currentStatus: "setup",
                targetStartChapterOrder: 1,
                targetEndChapterOrder: 30,
                firstSeenChapterOrder: 1,
                lastTouchedChapterOrder: 1,
                setupChapterOrder: 1,
                payoffChapterOrder: null,
                sourceRefs: [],
                evidence: [],
                riskSignals: [],
                statusReason: "已埋设",
                confidence: 0.9,
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };

    const stageWorker1 = createWorker("worker-stage-1", { leaseMs: 60_000 });
    await stageWorker1.worker.tick();

    assert.equal(stage1Calls, 1);
    assert.equal(stage2Calls, 1);
    const stageJobsAfterFail = await env.client.novelSideEffectJob.findMany({
      where: { novelId: novel.id, jobType: "chapter.projectionSync", status: "failed" },
    });
    assert.equal(stageJobsAfterFail.length, 1, "Stage 2 failure must leave side-effect job retryable");
    const stage1Ckpt = await env.client.chapterArtifactSyncCheckpoint.findFirst({
      where: { novelId: novel.id, chapterId: ch1.id, contentHash: buildContentHash(proseStage), artifactType: "artifact_delta" },
    });
    assert.equal(stage1Ckpt?.status, "succeeded");
    assert.equal(JSON.parse(stage1Ckpt.metadataJson).requiresFullReconcile, true);

    // Advance past retry backoff -> replay must skip Stage 1 and complete Stage 2!
    currentTime = new Date(stageJobsAfterFail[0].runAfter.getTime() + 100);
    const stageWorker2 = createWorker("worker-stage-2", { leaseMs: 60_000 });
    await stageWorker2.worker.tick();

    assert.equal(stage1Calls, 1, "Stage 1 artifact_delta must NOT re-run when already committed");
    assert.equal(stage2Calls, 2, "Stage 2 payoff_ledger_full_reconcile must resume independently");
    const stageJobFinal = await env.client.novelSideEffectJob.findUnique({ where: { id: stageJobsAfterFail[0].id } });
    assert.equal(stageJobFinal.status, "succeeded");
    const stage2Ckpt = await env.client.chapterArtifactSyncCheckpoint.findFirst({
      where: { novelId: novel.id, chapterId: ch1.id, contentHash: buildContentHash(proseStage), artifactType: "payoff_ledger_full_reconcile" },
    });
    assert.equal(stage2Ckpt?.status, "succeeded");
    const ledgerRows = await env.client.payoffLedgerItem.findMany({ where: { novelId: novel.id } });
    assert.equal(ledgerRows.length, 1);
    assert.equal(ledgerRows[0].ledgerKey, "star_copper_key");

    // -------------------------------------------------------------------------
    // Scenario 5: StaleChapterSourceError classification (metadata shift & upstream edit -> retryable, NOT false success)
    // -------------------------------------------------------------------------
    const proseCh2 = "第二章正文：承接第一章铜钥匙，来到城门。";
    await persistChapterUpdate(env.client, novel.id, ch2.id, {
      content: proseCh2,
      expectedContent: "初始第二章正文。",
    });

    let staleAttempt = 0;
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.chapter.artifact_delta.extract") {
        staleAttempt += 1;
        if (staleAttempt === 1) {
          // Metadata-only shift on ch2 (prose unchanged!) during LLM call -> must retry, not silently succeed!
          await env.client.chapter.update({
            where: { id: ch2.id },
            data: { title: "第二章 铜钥初现（改标题）", updatedAt: new Date(Date.now() + 5000) },
          });
        } else if (staleAttempt === 2) {
          // Upstream dependency ch1 prose changed during ch2 LLM call -> must retry, not silently succeed!
          await env.client.chapter.update({
            where: { id: ch1.id },
            data: { content: `${proseStage}（上游微调）` },
          });
        }
        return { output: buildDeltaOutput(`第二章摘要-第${staleAttempt}次`) };
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };

    const staleWorker = createWorker("worker-stale", { leaseMs: 60_000 });
    await staleWorker.worker.tick();
    const ch2JobsAfterMeta = await env.client.novelSideEffectJob.findMany({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch2.id}:` },
        status: "failed",
      },
    });
    assert.equal(ch2JobsAfterMeta.length, 1, "metadata-only StaleChapterSourceError must be retryable, not false success");

    currentTime = new Date(ch2JobsAfterMeta[0].runAfter.getTime() + 100);
    await staleWorker.worker.tick();
    const ch2JobAfterUpstream = await env.client.novelSideEffectJob.findUnique({ where: { id: ch2JobsAfterMeta[0].id } });
    assert.equal(ch2JobAfterUpstream.status, "failed", "upstream dependency StaleChapterSourceError must be retryable");

    currentTime = new Date(ch2JobAfterUpstream.runAfter.getTime() + 100);
    await staleWorker.worker.tick();
    const ch2JobFinal = await env.client.novelSideEffectJob.findUnique({ where: { id: ch2JobsAfterMeta[0].id } });
    assert.equal(ch2JobFinal.status, "succeeded");
    assert.equal(staleAttempt, 3);
    const ch2Summary = await env.client.chapterSummary.findUnique({ where: { chapterId: ch2.id } });
    assert.equal(ch2Summary?.summary, "第二章摘要-第3次");

    // -------------------------------------------------------------------------
    // Scenario 6: Manual fact preservation + contentProvenance="debt" survival + syncArtifacts=false suppression
    // -------------------------------------------------------------------------
    const manualFact = await env.client.consistencyFact.create({
      data: {
        novelId: novel.id,
        chapterId: ch2.id,
        category: "rule",
        content: "作者手写铁律：青铜门只能由星纹钥匙开启。",
        source: "manual",
      },
    });
    const artifactSyncService = new ChapterArtifactSyncService();

    // Intermediate draft (syncArtifacts: false) must supersede prior jobs and NOT enqueue a new projection job.
    const pendingBeforeDraft = await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "pending",
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch2.id}:stale-before-draft`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch2.id,
          saveEventId: "stale-before-draft",
          contentHash: buildContentHash(proseCh2),
          artifactSyncMode: "adaptive",
        }),
        runAfter: currentTime,
      },
    });
    const draftProse = "第二章中间草稿正文：林青在雨夜检查城门机关。";
    await artifactSyncService.saveDraftAndArtifacts(novel.id, ch2.id, draftProse, "drafted", {
      syncArtifacts: false,
      scheduleBackgroundSync: false,
    });
    const oldBeforeDraftAfter = await env.client.novelSideEffectJob.findUnique({ where: { id: pendingBeforeDraft.id } });
    assert.equal(oldBeforeDraftAfter.status, "succeeded");
    assert.equal(oldBeforeDraftAfter.lastError, "superseded_by_working_draft");
    const activeCh2AfterDraft = await env.client.novelSideEffectJob.findMany({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch2.id}:` },
        status: { in: ["pending", "failed", "running"] },
      },
    });
    assert.equal(activeCh2AfterDraft.length, 0, "syncArtifacts=false intermediate draft must not enqueue AI projection sync");

    // Final retained sync with contentProvenance="debt" must preserve manual facts & carry provenance through outbox.
    await artifactSyncService.syncChapterArtifacts(novel.id, ch2.id, draftProse, {
      scheduleBackgroundSync: true,
      artifactSyncMode: "adaptive",
      contentProvenance: "debt",
    });
    const manualFactStillThere = await env.client.consistencyFact.findUnique({ where: { id: manualFact.id } });
    assert.ok(manualFactStillThere, "ChapterArtifactSyncService must never delete source='manual' ConsistencyFact rows");

    const debtJobs = await env.client.novelSideEffectJob.findMany({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch2.id}:` },
        status: "pending",
      },
    });
    assert.equal(debtJobs.length, 1);
    assert.equal(JSON.parse(debtJobs[0].payloadJson).contentProvenance, "debt");

    promptRunner.runStructuredPrompt = async () => ({ output: buildDeltaOutput("降级债务摘要") });
    const debtWorker = createWorker("worker-debt", { leaseMs: 60_000 });
    await debtWorker.worker.tick();

    const debtCkpt = await env.client.chapterArtifactSyncCheckpoint.findFirst({
      where: {
        novelId: novel.id,
        chapterId: ch2.id,
        contentHash: buildContentHash(draftProse),
        artifactType: "artifact_delta",
      },
    });
    assert.equal(debtCkpt?.status, "succeeded");
    assert.equal(JSON.parse(debtCkpt.metadataJson).contentProvenance, "debt", "debt provenance must survive outbox replay without upgrading to confirmed");
    const autoFactsForCh2 = await env.client.consistencyFact.findMany({
      where: { novelId: novel.id, chapterId: ch2.id, source: "chapter_auto_extract" },
    });
    if (autoFactsForCh2.length > 0) {
      const factRagJobs = await env.client.ragIndexJob.findMany({
        where: { ownerType: "consistency_fact", ownerId: { in: autoFactsForCh2.map((item) => item.id) } },
      });
      assert.ok(factRagJobs.length >= 1, "chapter_auto_extract consistency_fact must be enqueued into RAG outbox");
    }

    // -------------------------------------------------------------------------
    // Scenario 7: Snapshot restore, Volume clearContent, CRUD create/delete, and PolishUndoStore active guard
    // -------------------------------------------------------------------------
    await restoreSnapshotContent(novel.id, {
      chapters: [{ id: ch2.id, content: "快照恢复后的第二章正文。" }],
    });
    const ch2SummaryAfterRestore = await env.client.chapterSummary.findUnique({ where: { chapterId: ch2.id } });
    assert.equal(ch2SummaryAfterRestore?.sourceContentHash, null, "snapshot restore must invalidate stale chapterSummary sourceContentHash atomically");
    const restoreJobs = await env.client.novelSideEffectJob.findMany({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch2.id}:` },
        status: "pending",
      },
    });
    assert.equal(restoreJobs.length, 1, "snapshot restore must enqueue durable chapter.projectionSync");

    // Volume clearContent must invalidate and supersede pending projection job.
    const volumeService = new VolumeChapterSyncService({
      ensureVolumeWorkspace: async () => ({
        novelId: novel.id,
        source: "volume",
        activeVersionId: null,
        volumes: [
          {
            id: "vol-1",
            sortOrder: 1,
            title: "第一卷",
            summary: "卷一",
            openPayoffs: [],
            chapters: [
              {
                id: "vc-1",
                chapterId: ch1.id,
                chapterOrder: 1,
                title: ch1.title,
                summary: "一",
                payoffRefs: [],
              },
              {
                id: "vc-2",
                chapterId: ch2.id,
                chapterOrder: 2,
                title: "第二章重置",
                summary: "二",
                payoffRefs: [],
              },
            ],
          },
        ],
      }),
      ensureActiveVersionRecord: async (tx, nid, doc) => {
        const version = await tx.volumePlanVersion.create({
          data: { novelId: nid, version: 1, status: "active", contentJson: JSON.stringify(doc) },
        });
        return { versionId: version.id, version: version.version };
      },
      emitVolumeUpdated: () => {},
      syncPayoffLedger: () => {},
    });
    await volumeService.syncVolumeChaptersWithOptions(novel.id, {
      volumes: [
        {
          id: "vol-1",
          sortOrder: 1,
          title: "第一卷",
          summary: "卷一",
          openPayoffs: [],
          chapters: [
            { id: "vc-1", chapterId: ch1.id, chapterOrder: 1, title: ch1.title, summary: "一", payoffRefs: [] },
            { id: "vc-2", chapterId: ch2.id, chapterOrder: 2, title: "第二章重置", summary: "二", payoffRefs: [] },
          ],
        },
      ],
      preserveContent: false,
      applyDeletes: false,
      allowIncompleteExecutionContracts: true,
    });
    const restoreJobAfterClear = await env.client.novelSideEffectJob.findUnique({ where: { id: restoreJobs[0].id } });
    assert.equal(restoreJobAfterClear.status, "succeeded");
    assert.equal(restoreJobAfterClear.lastError, "chapter_cleared");

    // PolishUndoStore.hasActivePolishWork must block undo while a chapter.projectionSync job is running.
    const runningJob = await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "running",
        leaseOwner: "worker-polish-block:tok1",
        leaseExpiresAt: new Date(currentTime.getTime() + 60_000),
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch1.id}:running-guard`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch1.id,
          saveEventId: "running-guard",
          contentHash: buildContentHash("x"),
          artifactSyncMode: "adaptive",
        }),
        runAfter: currentTime,
      },
    });
    assert.equal(await hasActivePolishWork(novel.id, env.client), true);
    await env.client.novelSideEffectJob.update({
      where: { id: runningJob.id },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    assert.equal(await hasActivePolishWork(novel.id, env.client), false);

    // NovelCoreCrudService.createChapter enqueues durable outbox atomically; deleteChapter supersedes pending jobs.
    const crud = Object.create(NovelCoreCrudService.prototype);
    crud.volumeService = { mirrorChapterIntoWorkspace: async () => {} };
    const ch3 = await crud.createChapter(novel.id, {
      title: "第三章 新建带正文",
      order: 3,
      content: "第三章新建时的正文内容。",
    });
    const ch3Jobs = await env.client.novelSideEffectJob.findMany({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch3.id}:` },
        status: "pending",
      },
    });
    assert.equal(ch3Jobs.length, 1, "createChapter with non-blank prose must enqueue durable outbox atomically");

    const ch4 = await env.client.chapter.create({
      data: { id: "ch-4", novelId: novel.id, order: 4, title: "第四章 空章", content: "" },
    });
    const ch4Job = await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "pending",
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch4.id}:del-test`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch4.id,
          saveEventId: "del-test",
          contentHash: buildContentHash("old"),
          artifactSyncMode: "adaptive",
        }),
        runAfter: currentTime,
      },
    });
    await crud.deleteChapter(novel.id, ch4.id);
    const ch4JobAfterDelete = await env.client.novelSideEffectJob.findUnique({ where: { id: ch4Job.id } });
    assert.equal(ch4JobAfterDelete.status, "succeeded");
    assert.equal(ch4JobAfterDelete.lastError, "chapter_deleted");

    // -------------------------------------------------------------------------
    // Scenario 8: Lease renewal keeps active job alive AND aborts signal when superseded mid-flight
    // -------------------------------------------------------------------------
    let observedAbortError = null;
    const renewalWorker = createWorker("worker-renew", {
      leaseMs: 180,
      now: () => new Date(),
      handlers: {
        async execute(job, context) {
          const beforeExpiry = job.leaseExpiresAt.getTime();
          await new Promise((resolve) => setTimeout(resolve, 140));
          const refreshed = await env.client.novelSideEffectJob.findUnique({ where: { id: job.id } });
          assert.ok(
            refreshed.leaseExpiresAt.getTime() > beforeExpiry,
            "periodic lease renewal must extend leaseExpiresAt while handler executes",
          );
          // Now simulate another save superseding this job mid-flight!
          await env.client.novelSideEffectJob.update({
            where: { id: job.id },
            data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null, lastError: "superseded_mid_flight" },
          });
          await new Promise((resolve) => setTimeout(resolve, 120));
          if (context.signal?.aborted) {
            observedAbortError = context.signal.reason;
            throw context.signal.reason;
          }
        },
      },
    });
    // Ensure ch3Jobs[0] is eligible right now under wall-clock `now`.
    await env.client.novelSideEffectJob.update({
      where: { id: ch3Jobs[0].id },
      data: { runAfter: new Date(Date.now() - 1000) },
    });
    await renewalWorker.worker.tick();
    assert.ok(
      observedAbortError instanceof SideEffectLeaseLostError,
      "superseded lease must trigger AbortSignal with SideEffectLeaseLostError during renewal",
    );

    // -------------------------------------------------------------------------
    // Scenario 9 (P1-01): Hard process crash after claiming checkpoint -> reclaimed immediately after 125s lease expiry (NOT dead after 5x900s!)
    // -------------------------------------------------------------------------
    const proseHardCrash = "第一章硬崩溃恢复测试正文：风雪夜归人。";
    await env.client.chapter.update({
      where: { id: ch1.id },
      data: { content: proseHardCrash },
    });
    const hardCrashHash = buildContentHash(proseHardCrash);
    const hardCrashJob = await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "running",
        leaseOwner: "dead-worker-1:tok-dead-1",
        leaseExpiresAt: new Date(currentTime.getTime() + 120_000),
        attempts: 1,
        maxAttempts: 5,
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch1.id}:ev-hard-crash`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch1.id,
          saveEventId: "ev-hard-crash",
          contentHash: hardCrashHash,
          artifactSyncMode: "adaptive",
        }),
        runAfter: currentTime,
      },
    });
    // Simulate hard SIGKILL leaving checkpoint stuck in "running" bound to dead-worker-1!
    await env.client.chapterArtifactSyncCheckpoint.create({
      data: {
        novelId: novel.id,
        chapterId: ch1.id,
        contentHash: hardCrashHash,
        artifactType: "artifact_delta",
        syncMode: "adaptive",
        status: "running",
        metadataJson: JSON.stringify({
          saveEventId: "ev-hard-crash",
          claimToken: "claim-dead-1",
          leaseJobId: hardCrashJob.id,
          leaseOwner: "dead-worker-1:tok-dead-1",
        }),
        updatedAt: currentTime,
      },
    });
    // Advance only 125s (past 120s job lease, far below 900s checkpoint TTL).
    currentTime = new Date(currentTime.getTime() + 125_000);
    // Orphaned running checkpoint whose job lease expired must NOT permanently lock PolishUndoStore.
    const RealDate = global.Date;
    const frozenNowMs = currentTime.getTime();
    global.Date = class MockDate extends RealDate {
      constructor(...args) {
        super(...(args.length === 0 ? [frozenNowMs] : args));
      }
      static now() {
        return frozenNowMs;
      }
    };
    try {
      assert.equal(
        await hasActivePolishWork(novel.id, env.client),
        false,
        "expired job + orphaned running checkpoint must NOT permanently block PolishUndoStore",
      );
    } finally {
      global.Date = RealDate;
    }

    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.chapter.artifact_delta.extract") {
        return { output: buildDeltaOutput("硬崩溃后一次接管成功") };
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };
    const hardCrashRecoveryWorker = createWorker("worker-hard-recover", { leaseMs: 120_000 });
    await hardCrashRecoveryWorker.worker.tick();

    const hardCrashJobAfter = await env.client.novelSideEffectJob.findUnique({ where: { id: hardCrashJob.id } });
    assert.equal(hardCrashJobAfter.status, "succeeded", `hard crash job must recover on first retry, got: ${hardCrashJobAfter.lastError}`);
    assert.equal(hardCrashJobAfter.attempts, 2, "must not burn attempts into dead waiting for 900s checkpoint TTL");
    const hardCrashSummary = await env.client.chapterSummary.findUnique({ where: { chapterId: ch1.id } });
    assert.equal(hardCrashSummary?.summary, "硬崩溃后一次接管成功");

    // -------------------------------------------------------------------------
    // Scenario 10 (P1-02): leaseNext cannot leak W2's token to paused W1; expired lease fails renew & commit fence
    // -------------------------------------------------------------------------
    const {
      assertSideEffectJobLeaseInTransaction,
    } = require("../dist/services/novel/artifacts/infrastructure/ChapterProjectionOutbox.js");
    const expiredJob = await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "running",
        leaseOwner: "w-expired:tok-exp",
        leaseExpiresAt: new Date(currentTime.getTime() - 1000),
        attempts: 1,
        maxAttempts: 5,
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch1.id}:ev-expired-fence`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch1.id,
          saveEventId: "ev-expired-fence",
          contentHash: hardCrashHash,
          artifactSyncMode: "adaptive",
        }),
        runAfter: currentTime,
      },
    });
    const expiredSvc = new NovelSideEffectJobService({ db: env.client, now: () => currentTime });
    assert.equal(
      await expiredSvc.renewLease(expiredJob, 10_000, currentTime),
      false,
      "expired lease must not be renewable even before recovery runs",
    );
    await assert.rejects(
      () => assertSideEffectJobLeaseInTransaction(env.client, {
        jobId: expiredJob.id,
        leaseOwner: expiredJob.leaseOwner,
        now: () => currentTime,
      }),
      SideEffectLeaseLostError,
      "expired lease must fail commit fence even before recovery runs",
    );
    await env.client.novelSideEffectJob.update({
      where: { id: expiredJob.id },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });

    // -------------------------------------------------------------------------
    // Scenario 11 (P1-03): Reverse-order A1 -> B2 -> A3 where A3 SUCCEEDS BEFORE late A1 calls claimCheckpoint!
    // -------------------------------------------------------------------------
    const {
      ChapterArtifactSyncCheckpointStore,
    } = require("../dist/services/novel/artifacts/infrastructure/ChapterArtifactSyncCheckpointStore.js");
    const proseRev = "第一章逆序A1与A3正文：雪停月明。";
    await persistChapterUpdate(env.client, novel.id, ch1.id, {
      content: proseRev,
      expectedContent: proseHardCrash,
    });
    const revA1Job = await env.client.novelSideEffectJob.findFirst({
      where: { novelId: novel.id, jobType: "chapter.projectionSync", status: "pending" },
      orderBy: { createdAt: "desc" },
    });
    const revA1Leased = await expiredSvc.leaseNext({ workerId: "w-rev-a1", leaseMs: 60_000, now: currentTime });
    assert.equal(revA1Leased.id, revA1Job.id);

    // Before A1 even calls claimCheckpoint, save B2 then revert to A3, and let A3 SUCCEED completely!
    await persistChapterUpdate(env.client, novel.id, ch1.id, { content: "第一章临时B2正文", expectedContent: proseRev });
    await persistChapterUpdate(env.client, novel.id, ch1.id, { content: proseRev, expectedContent: "第一章临时B2正文" });
    const revA3Job = await env.client.novelSideEffectJob.findFirst({
      where: { novelId: novel.id, jobType: "chapter.projectionSync", status: "pending" },
      orderBy: { createdAt: "desc" },
    });
    const revA3SaveEventId = JSON.parse(revA3Job.payloadJson).saveEventId;
    currentTime = new Date(Date.now() + 300_000);
    promptRunner.runStructuredPrompt = async () => ({ output: buildDeltaOutput("A3先完成摘要") });
    const revA3Worker = createWorker("w-rev-a3", { leaseMs: 60_000 });
    await revA3Worker.worker.tick();

    const ckptA3BeforeLateA1 = await env.client.chapterArtifactSyncCheckpoint.findFirst({
      where: { novelId: novel.id, chapterId: ch1.id, contentHash: buildContentHash(proseRev), artifactType: "artifact_delta" },
    });
    assert.equal(ckptA3BeforeLateA1?.status, "succeeded");
    assert.equal(JSON.parse(ckptA3BeforeLateA1.metadataJson).saveEventId, revA3SaveEventId);

    // Now late A1 wakes up and tries to claim the checkpoint -> must throw SideEffectLeaseLostError and NOT corrupt A3!
    const ckptStore = new ChapterArtifactSyncCheckpointStore();
    await assert.rejects(
      () => ckptStore.claimCheckpointWithReceipt({
        novelId: novel.id,
        chapterId: ch1.id,
        contentHash: buildContentHash(proseRev),
        artifactType: "artifact_delta",
        syncMode: "adaptive",
        saveEventId: JSON.parse(revA1Job.payloadJson).saveEventId,
        claimToken: "late-a1-tok",
        sideEffectFence: { jobId: revA1Leased.id, leaseOwner: revA1Leased.leaseOwner, now: () => currentTime },
      }),
      SideEffectLeaseLostError,
    );
    const ckptA3AfterLateA1 = await env.client.chapterArtifactSyncCheckpoint.findFirst({
      where: { novelId: novel.id, chapterId: ch1.id, contentHash: buildContentHash(proseRev), artifactType: "artifact_delta" },
    });
    assert.equal(ckptA3AfterLateA1?.status, "succeeded", "late A1 must never hijack or fail A3's succeeded checkpoint");
    assert.equal(JSON.parse(ckptA3AfterLateA1.metadataJson).saveEventId, revA3SaveEventId);

    // -------------------------------------------------------------------------
    // Scenario 12 (P1-04): Late inline awaitArtifactDelta=true yields to active same-hash outbox job instead of cancelling it
    // -------------------------------------------------------------------------
    const proseInline = "第一章内联交接测试正文：青铜门微震。";
    await persistChapterUpdate(env.client, novel.id, ch1.id, {
      content: proseInline,
      expectedContent: proseRev,
    });
    const activeInlineJob = await env.client.novelSideEffectJob.findFirst({
      where: { novelId: novel.id, jobType: "chapter.projectionSync", status: "pending" },
      orderBy: { createdAt: "desc" },
    });
    assert.ok(activeInlineJob);
    await artifactSyncService.syncChapterArtifacts(novel.id, ch1.id, proseInline, {
      awaitArtifactDelta: true,
      scheduleBackgroundSync: true,
      contentProvenance: "debt",
    });
    const activeInlineJobAfter = await env.client.novelSideEffectJob.findUnique({ where: { id: activeInlineJob.id } });
    assert.equal(activeInlineJobAfter.status, "pending", "late inline sync must yield to active same-hash durable job instead of superseding it");
    assert.equal(JSON.parse(activeInlineJobAfter.payloadJson).contentProvenance, "confirmed");
    // Drain it cleanly.
    currentTime = new Date(Date.now() + 400_000);
    promptRunner.runStructuredPrompt = async () => ({ output: buildDeltaOutput("内联交接后由Outbox完成") });
    await createWorker("w-inline-drain", { leaseMs: 60_000 }).worker.tick();

    // -------------------------------------------------------------------------
    // Scenario 13 (P1-08): Snapshot creation persists debt provenance; legacy snapshot defaults conservatively to debt
    // -------------------------------------------------------------------------
    const { NovelCoreSnapshotService } = require("../dist/services/novel/novelCoreSnapshotService.js");
    const snapSvc = new NovelCoreSnapshotService();
    const debtProseSnap = "第二章债务快照测试正文：尚未通过审校。";
    await env.client.chapter.update({
      where: { id: ch2.id },
      data: { content: debtProseSnap, chapterStatus: "needs_repair" },
    });
    const createdSnap = await snapSvc.createNovelSnapshot(novel.id, "manual", "debt-snap");
    const snapJson = JSON.parse(createdSnap.snapshotData);
    const ch2InSnap = snapJson.chapters.find((c) => c.id === ch2.id);
    assert.equal(ch2InSnap.contentProvenance, "debt", "createNovelSnapshot must record debt provenance");

    await env.client.chapter.update({ where: { id: ch2.id }, data: { content: "第二章临时覆盖正文" } });
    await restoreSnapshotContent(novel.id, snapJson);
    const debtRestoreJob = await env.client.novelSideEffectJob.findFirst({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch2.id}:` },
        status: "pending",
      },
      orderBy: { createdAt: "desc" },
    });
    assert.equal(JSON.parse(debtRestoreJob.payloadJson).contentProvenance, "debt", "restored debt snapshot must NOT upgrade to confirmed");

    // Legacy snapshot with NO contentProvenance and NO checkpoint must conservatively default to "debt".
    await restoreSnapshotContent(novel.id, {
      chapters: [{ id: ch2.id, content: "第二章无来源证据的旧快照正文。" }],
    });
    const legacyRestoreJob = await env.client.novelSideEffectJob.findFirst({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch2.id}:` },
        status: "pending",
      },
      orderBy: { createdAt: "desc" },
    });
    assert.equal(JSON.parse(legacyRestoreJob.payloadJson).contentProvenance, "debt", "unverified legacy snapshot must default conservatively to debt");

    // -------------------------------------------------------------------------
    // Scenario 14 (P1-10 + Legacy SQLite integer timestamp + c_B vs cXB LIKE wildcard + Stage 2 concurrent ledger)
    // -------------------------------------------------------------------------
    // 14a. Worker DB error must NOT cause unhandled Promise rejection.
    const failingWorker = new NovelSideEffectWorker(
      {
        recoverExpiredRunningJobs: async () => 0,
        leaseNext: async () => { throw new Error("simulated DB outage"); },
      },
      { execute: async () => {} },
      { workerId: "w-db-err", leaseMs: 1000, pollMs: 1000 },
    );
    await assert.doesNotReject(() => failingWorker.tick(), "worker tick must catch DB errors without unhandled rejection");

    // 14b. SQLite legacy integer epoch timestamp on ChapterArtifactSyncCheckpoint is cleanly reclaimed via TEXT CAS!
    const legacyIntHash = buildContentHash("旧整数时间戳检查点正文");
    const rawSqlite = new Database(env.file);
    try {
      rawSqlite.prepare(
        `INSERT INTO "ChapterArtifactSyncCheckpoint" ("id", "novelId", "chapterId", "contentHash", "artifactType", "syncMode", "status", "metadataJson", "createdAt", "updatedAt")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "ckpt-legacy-int",
        novel.id,
        ch1.id,
        legacyIntHash,
        "artifact_delta",
        "adaptive",
        "running",
        JSON.stringify({ legacy: true }),
        1700000000000,
        1700000000000,
      );
    } finally {
      rawSqlite.close();
    }
    const legacyClaim = await ckptStore.claimCheckpointWithReceipt({
      novelId: novel.id,
      chapterId: ch1.id,
      contentHash: legacyIntHash,
      artifactType: "artifact_delta",
      syncMode: "adaptive",
      claimToken: "reclaim-legacy-int",
    });
    assert.equal(legacyClaim.status, "claimed", "TEXT CAS must cleanly reclaim SQLite legacy integer-timestamp checkpoint");

    // 14c. SQLite LIKE wildcard safety: superseding chapter `c_B` must NOT supersede `cXB`!
    const { supersedePendingChapterProjectionJobs } = require("../dist/services/novel/artifacts/infrastructure/ChapterProjectionOutbox.js");
    const jobUnderscore = await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "pending",
        idempotencyKey: `chapter.projectionSync:${novel.id}:c_B:ev1`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({ novelId: novel.id, chapterId: "c_B", saveEventId: "ev1", contentHash: "h1", artifactSyncMode: "adaptive" }),
        runAfter: currentTime,
      },
    });
    const jobWildcardOther = await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "pending",
        idempotencyKey: `chapter.projectionSync:${novel.id}:cXB:ev2`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({ novelId: novel.id, chapterId: "cXB", saveEventId: "ev2", contentHash: "h2", artifactSyncMode: "adaptive" }),
        runAfter: currentTime,
      },
    });
    const supersededCount = await supersedePendingChapterProjectionJobs(env.client, novel.id, "c_B", "wildcard_test");
    assert.equal(supersededCount, 1);
    assert.equal((await env.client.novelSideEffectJob.findUnique({ where: { id: jobUnderscore.id } })).status, "succeeded");
    assert.equal((await env.client.novelSideEffectJob.findUnique({ where: { id: jobWildcardOther.id } })).status, "pending", "c_B prefix must never match cXB under SQLite LIKE");

    // 14d. Stage 2 PayoffLedgerSyncService detects concurrent payoffLedgerItem updates during AI call!
    const { PayoffLedgerSyncService } = require("../dist/services/payoff/PayoffLedgerSyncService.js");
    const payoffSvc = new PayoffLedgerSyncService();
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.payoff_ledger.sync") {
        // Concurrent update by another chapter while Stage 2 AI is running!
        await env.client.payoffLedgerItem.updateMany({
          where: { novelId: novel.id, ledgerKey: "star_copper_key" },
          data: { currentStatus: "paid_off", updatedAt: new Date(Date.now() + 60_000) },
        });
        return { output: { items: [] } };
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };
    await assert.rejects(
      () => payoffSvc.syncLedger(novel.id, {
        chapterOrder: 1,
        sourceChapterId: ch1.id,
        expectedContentHash: buildContentHash(proseInline),
      }),
      /伏笔账本在 AI 对账期间已被其他章节更新/,
    );

    // -------------------------------------------------------------------------
    // Scenario 15 (R01): VolumeChapterSyncService rejects clearContent when concurrent author edited prose
    // -------------------------------------------------------------------------
    const chConcurrent = await env.client.chapter.create({
      data: {
        id: "ch-r01",
        novelId: novel.id,
        order: 5,
        title: "第五章 卷同步并发保护",
        content: "旧草稿正文",
      },
    });
    let concurrentAuthorJobId = null;
    const savedChapterFindMany = env.client.chapter.findMany.bind(env.client.chapter);
    let injectedAuthorSave = false;
    env.client.chapter.findMany = async (...args) => {
      const result = await savedChapterFindMany(...args);
      if (!injectedAuthorSave) {
        injectedAuthorSave = true;
        // Author saves new prose AFTER VolumeChapterSyncService read existingChapters, BEFORE its tx starts!
        await persistChapterUpdate(env.client, novel.id, chConcurrent.id, {
          content: "作者刚刚保存的最新正文！",
          expectedContent: "旧草稿正文",
        });
        const authorJob = await env.client.novelSideEffectJob.findFirst({
          where: {
            novelId: novel.id,
            jobType: "chapter.projectionSync",
            idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${chConcurrent.id}:` },
            status: "pending",
          },
          orderBy: { createdAt: "desc" },
        });
        concurrentAuthorJobId = authorJob.id;
      }
      return result;
    };
    const racingVolumeService = new VolumeChapterSyncService({
      ensureVolumeWorkspace: async () => ({
        novelId: novel.id,
        source: "volume",
        activeVersionId: null,
        volumes: [
          {
            id: "vol-r01",
            sortOrder: 1,
            title: "第一卷",
            summary: "卷一",
            openPayoffs: [],
            chapters: [
              { id: "vc-r01", chapterId: chConcurrent.id, chapterOrder: 5, title: "第五章 重写", summary: "五", payoffRefs: [] },
            ],
          },
        ],
      }),
      ensureActiveVersionRecord: async (tx, nid, doc) => {
        const version = await tx.volumePlanVersion.create({
          data: { novelId: nid, version: 99, status: "active", contentJson: JSON.stringify(doc) },
        });
        return { versionId: version.id, version: version.version };
      },
      emitVolumeUpdated: () => {},
      syncPayoffLedger: () => {},
    });
    try {
      await assert.rejects(
        () => racingVolumeService.syncVolumeChaptersWithOptions(novel.id, {
          volumes: [
            {
              id: "vol-r01",
              sortOrder: 1,
              title: "第一卷",
              summary: "卷一",
              openPayoffs: [],
              chapters: [
                { id: "vc-r01", chapterId: chConcurrent.id, chapterOrder: 5, title: "第五章 重写", summary: "五", payoffRefs: [] },
              ],
            },
          ],
          preserveContent: false,
          applyDeletes: false,
          allowIncompleteExecutionContracts: true,
        }),
        /章节已变更/,
        "R01: volume sync clearContent must reject and preserve concurrent author prose",
      );
    } finally {
      env.client.chapter.findMany = savedChapterFindMany;
    }
    const chConcurrentAfter = await env.client.chapter.findUnique({ where: { id: chConcurrent.id } });
    assert.equal(chConcurrentAfter.content, "作者刚刚保存的最新正文！");
    const authorJobAfter = await env.client.novelSideEffectJob.findUnique({ where: { id: concurrentAuthorJobId } });
    assert.equal(authorJobAfter.status, "pending", "R01: author's outbox job must stay pending when volume sync conflicts");

    // -------------------------------------------------------------------------
    // Scenario 16 (R03 + R04): Unfenced PayoffLedgerSyncService cannot revert newer ledger; Stage 2 detects order drift
    // -------------------------------------------------------------------------
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.payoff_ledger.sync") {
        await env.client.payoffLedgerItem.updateMany({
          where: { novelId: novel.id, ledgerKey: "star_copper_key" },
          data: { summary: "较新的已兑现总结", updatedAt: new Date(Date.now() + 120_000) },
        });
        return {
          output: {
            items: [
              {
                ledgerKey: "star_copper_key",
                title: "星纹铜钥匙",
                summary: "旧的埋设总结",
                scopeType: "book",
                currentStatus: "setup",
                targetStartChapterOrder: 1,
                targetEndChapterOrder: 30,
                firstSeenChapterOrder: 1,
                lastTouchedChapterOrder: 1,
                setupChapterOrder: 1,
                payoffChapterOrder: null,
                sourceRefs: [],
                evidence: [],
                riskSignals: [],
                statusReason: "旧状态",
                confidence: 0.8,
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };
    await assert.rejects(
      () => payoffSvc.syncLedger(novel.id),
      /伏笔账本在 AI 对账期间已被其他章节更新/,
      "R03: unfenced syncLedger must reject concurrent ledger modification instead of reverting paid_off to setup",
    );
    const ledgerStillPaidOff = await env.client.payoffLedgerItem.findFirst({
      where: { novelId: novel.id, ledgerKey: "star_copper_key" },
    });
    assert.equal(ledgerStillPaidOff.currentStatus, "paid_off");

    // R04: Source chapter order changes from 1 -> 10 with unchanged prose during Stage 2 AI -> rejected as stale!
    const { StaleChapterSourceError } = require("../dist/services/novel/artifacts/persistence.js");
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.payoff_ledger.sync") {
        await env.client.chapter.update({
          where: { id: ch1.id },
          data: { order: 10 },
        });
        return { output: { items: [] } };
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };
    await assert.rejects(
      () => payoffSvc.syncLedger(novel.id, {
        chapterOrder: 1,
        sourceChapterId: ch1.id,
        expectedContentHash: buildContentHash(proseInline),
      }),
      (err) => err instanceof StaleChapterSourceError && err.chapterId === "__payoff_upstream_order_changed__",
      "R04: Stage 2 must detect source chapter order drift even when prose is unchanged",
    );
    await env.client.chapter.update({ where: { id: ch1.id }, data: { order: 1 } });

    // -------------------------------------------------------------------------
    // Scenario 17 (R05): Non-leased inline running checkpoint does NOT burn durable job maxAttempts into dead
    // -------------------------------------------------------------------------
    const proseR05 = "第一章内联占坑延后重试测试正文。";
    const hashR05 = buildContentHash(proseR05);
    await env.client.chapter.update({ where: { id: ch1.id }, data: { content: proseR05 } });
    // Clear any pending jobs first.
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    const r05JobTime = new Date(Date.now() + 500_000);
    const r05Job = await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "pending",
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch1.id}:ev-r05`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch1.id,
          saveEventId: "ev-r05",
          contentHash: hashR05,
          artifactSyncMode: "adaptive",
        }),
        attempts: 0,
        maxAttempts: 2,
        createdAt: r05JobTime,
        runAfter: r05JobTime,
      },
    });
    // Non-leased inline checkpoint created AFTER r05Job (actively running right now!).
    await env.client.chapterArtifactSyncCheckpoint.create({
      data: {
        novelId: novel.id,
        chapterId: ch1.id,
        contentHash: hashR05,
        artifactType: "artifact_delta",
        syncMode: "adaptive",
        status: "running",
        metadataJson: JSON.stringify({ inline: true }),
        updatedAt: new Date(r05JobTime.getTime() + 1000),
      },
    });
    currentTime = new Date(r05JobTime.getTime() + 2000);
    const r05Worker = createWorker("w-r05", { leaseMs: 60_000 });
    await r05Worker.worker.tick();
    const r05After1 = await env.client.novelSideEffectJob.findUnique({ where: { id: r05Job.id } });
    assert.equal(r05After1.status, "failed");
    assert.equal(r05After1.attempts, 0, "R05: contention with active inline checkpoint must defer WITHOUT burning maxAttempts");

    // -------------------------------------------------------------------------
    // Scenario 18 (R06): Strict inline Stage 2 failure after completed adaptive job MUST enqueue strict fallback outbox
    // -------------------------------------------------------------------------
    const proseR06 = "第一章严格模式回退补单测试正文。";
    const hashR06 = buildContentHash(proseR06);
    await env.client.chapter.update({ where: { id: ch1.id }, data: { content: proseR06 } });
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "succeeded",
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch1.id}:ev-r06-adaptive-done`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch1.id,
          saveEventId: "ev-r06-adaptive-done",
          contentHash: hashR06,
          artifactSyncMode: "adaptive",
        }),
        lastError: null,
        finishedAt: new Date(),
        runAfter: new Date(),
      },
    });
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.chapter.artifact_delta.extract") {
        return { output: buildDeltaOutput("R06阶段一完成") };
      }
      if (asset.id === "novel.payoff_ledger.sync") {
        throw new Error("R06 Stage 2 transient failure");
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };
    await artifactSyncService.syncChapterArtifacts(novel.id, ch1.id, proseR06, {
      artifactSyncMode: "strict",
      awaitArtifactDelta: true,
      scheduleBackgroundSync: true,
      skipLegacySummaryAndFacts: true,
    });
    const r06FallbackJobs = await env.client.novelSideEffectJob.findMany({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch1.id}:` },
        status: "pending",
      },
    });
    assert.equal(r06FallbackJobs.length, 1, "R06: strict inline failure must enqueue strict durable fallback even if adaptive job succeeded earlier");
    assert.equal(JSON.parse(r06FallbackJobs[0].payloadJson).artifactSyncMode, "strict");

    // -------------------------------------------------------------------------
    // Scenario 19 (R07): Same-content debt snapshot supersedes confirmed job + needs_repair overrides old confirmed checkpoint
    // -------------------------------------------------------------------------
    const proseR07 = "第二章同正文债务覆盖测试。";
    const hashR07 = buildContentHash(proseR07);
    await env.client.chapter.update({
      where: { id: ch2.id },
      data: { content: proseR07, chapterStatus: "needs_repair" },
    });
    // Seed an older same-hash confirmed checkpoint: needs_repair status must win as debt!
    await env.client.chapterArtifactSyncCheckpoint.create({
      data: {
        novelId: novel.id,
        chapterId: ch2.id,
        contentHash: hashR07,
        artifactType: "artifact_delta",
        syncMode: "adaptive",
        status: "succeeded",
        metadataJson: JSON.stringify({ contentProvenance: "confirmed", sourceFreshnessVersion: 1 }),
      },
    });
    const r07Snap = await snapSvc.createNovelSnapshot(novel.id, "manual", "r07-needs-repair-snap");
    const r07Ch2Snap = JSON.parse(r07Snap.snapshotData).chapters.find((c) => c.id === ch2.id);
    assert.equal(r07Ch2Snap.contentProvenance, "debt", "R07: current needs_repair status must override older same-hash confirmed checkpoint");

    // Seed an active confirmed pending job for exact same proseR07, then restore explicit debt snapshot with SAME prose!
    const confirmedJobR07 = await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "pending",
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch2.id}:ev-r07-confirmed`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch2.id,
          saveEventId: "ev-r07-confirmed",
          contentHash: hashR07,
          artifactSyncMode: "adaptive",
          contentProvenance: "confirmed",
        }),
        runAfter: currentTime,
      },
    });
    await restoreSnapshotContent(novel.id, {
      chapters: [{ id: ch2.id, content: proseR07, contentProvenance: "debt" }],
    });
    const oldConfirmedAfterR07 = await env.client.novelSideEffectJob.findUnique({ where: { id: confirmedJobR07.id } });
    assert.equal(oldConfirmedAfterR07.status, "succeeded");
    const newDebtJobR07 = await env.client.novelSideEffectJob.findFirst({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch2.id}:` },
        status: "pending",
      },
      orderBy: { createdAt: "desc" },
    });
    assert.equal(JSON.parse(newDebtJobR07.payloadJson).contentProvenance, "debt", "R07: same-content debt snapshot restore must replace active confirmed job");

    // -------------------------------------------------------------------------
    // Scenario 20 (R10): Hanging renewLease Promise still aborts via expiryTimer; terminal markSucceeded rejects expired lease
    // -------------------------------------------------------------------------
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    const hangingJob = await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "pending",
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch1.id}:ev-r10-hang`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch1.id,
          saveEventId: "ev-r10-hang",
          contentHash: hashR06,
          artifactSyncMode: "adaptive",
        }),
        runAfter: new Date(Date.now() - 1000),
      },
    });
    const realJobSvc = new NovelSideEffectJobService({ db: env.client });
    const hangingJobSvc = {
      recoverExpiredRunningJobs: async () => 0,
      leaseNext: (opts) => realJobSvc.leaseNext(opts),
      renewLease: () => new Promise(() => {}), // Never resolves!
      markSucceeded: (job, now) => realJobSvc.markSucceeded(job, now),
      markFailedOrDead: (job, err, opts) => realJobSvc.markFailedOrDead(job, err, opts),
      deferRetry: (job, delayMs, reason, now) => realJobSvc.deferRetry(job, delayMs, reason, now),
    };
    let abortedUnderHang = false;
    const hangWorker = new NovelSideEffectWorker(
      hangingJobSvc,
      {
        async execute(_job, context) {
          await new Promise((resolve) => setTimeout(resolve, 220));
          abortedUnderHang = Boolean(context.signal?.aborted);
        },
      },
      { workerId: "w-r10-hang", leaseMs: 120, pollMs: 1000 },
    );
    await hangWorker.tick();
    assert.equal(abortedUnderHang, true, "R10: independent expiryTimer must abort handler even when renewLease Promise hangs forever");
    const hangJobAfter = await env.client.novelSideEffectJob.findUnique({ where: { id: hangingJob.id } });
    assert.notEqual(hangJobAfter.status, "succeeded", "R10: expired worker must NOT commit succeeded");
    await assert.rejects(
      () => realJobSvc.markSucceeded(hangJobAfter, new Date(Date.now() + 60_000)),
      SideEffectLeaseLostError,
      "R10: markSucceeded CAS must reject expired lease",
    );

    // -------------------------------------------------------------------------
    // Scenario 21 (R11): hasCoveredChapterProjectionOutboxJob paginates past 25 SQLite LIKE-colliding cXB rows
    // -------------------------------------------------------------------------
    const { hasCoveredChapterProjectionOutboxJob } = require("../dist/services/novel/artifacts/infrastructure/ChapterProjectionOutbox.js");
    const baseMs = Date.now() + 900_000;
    await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "pending",
        idempotencyKey: `chapter.projectionSync:${novel.id}:c_B:ev-real-target`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: "c_B",
          saveEventId: "ev-real-target",
          contentHash: "hash-c-b",
          artifactSyncMode: "adaptive",
        }),
        createdAt: new Date(baseMs),
        runAfter: new Date(baseMs),
      },
    });
    for (let i = 1; i <= 60; i += 1) {
      await env.client.novelSideEffectJob.create({
        data: {
          novelId: novel.id,
          jobType: "chapter.projectionSync",
          status: "succeeded",
          idempotencyKey: `chapter.projectionSync:${novel.id}:cXB:ev-decoy-${i}`,
          payloadVersion: 1,
          payloadJson: JSON.stringify({
            novelId: novel.id,
            chapterId: "cXB",
            saveEventId: `ev-decoy-${i}`,
            contentHash: "hash-decoy",
            artifactSyncMode: "adaptive",
          }),
          createdAt: new Date(baseMs + i * 1000),
          runAfter: new Date(baseMs + i * 1000),
        },
      });
    }
    const coverageCB = await hasCoveredChapterProjectionOutboxJob(env.client, novel.id, "c_B", "hash-c-b");
    assert.equal(coverageCB, "active", "R11: exact prefix scan must paginate past 60 LIKE-colliding cXB rows (crossing 50-row page boundary) to find c_B");

    // -------------------------------------------------------------------------
    // Scenario 22 (R09): Real PolishUndoStore.undoJournal re-enqueues durable outbox when pre-polish Stage 2 was incomplete
    // -------------------------------------------------------------------------
    const { withPolishRevision } = require("../dist/modules/novel/quality/application/polish/PolishExecutionScope.js");
    const { undoJournal } = require("../dist/modules/novel/quality/infrastructure/polish/PolishUndoStore.js");
    const { ChapterLifecycleService } = require("../dist/services/novel/runtime/lifecycle/ChapterLifecycleService.js");
    const { rawContentHash } = require("../dist/modules/novel/quality/domain/polish/PolishJournal.js");

    // Clear any leftover running/pending jobs & running checkpoints on novel so undo can execute.
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    await env.client.chapterArtifactSyncCheckpoint.updateMany({
      where: { novelId: novel.id, status: "running" },
      data: { status: "failed" },
    });

    const prePolishProse = "第六章润色前正文：Stage1完成但Stage2未完成。";
    const prePolishHash = buildContentHash(prePolishProse);
    const ch6 = await env.client.chapter.create({
      data: {
        id: "ch-r09",
        novelId: novel.id,
        order: 6,
        title: "第六章 润色撤销补投测试",
        content: prePolishProse,
        chapterStatus: "pending_review",
      },
    });
    const tPre = new Date(Date.now() - 10_000);
    await env.client.chapterSummary.create({
      data: {
        novelId: novel.id,
        chapterId: ch6.id,
        summary: "润色前摘要",
        sourceContentHash: prePolishHash,
        updatedAt: tPre,
      },
    });
    await env.client.chapterArtifactSyncCheckpoint.create({
      data: {
        novelId: novel.id,
        chapterId: ch6.id,
        contentHash: prePolishHash,
        artifactType: "artifact_delta",
        syncMode: "adaptive",
        status: "succeeded",
        metadataJson: JSON.stringify({
          sourceFreshnessVersion: 1,
          requiresFullReconcile: true,
          contentProvenance: "confirmed",
        }),
        updatedAt: new Date(tPre.getTime() + 1000),
      },
    });
    await env.client.chapterArtifactSyncCheckpoint.create({
      data: {
        novelId: novel.id,
        chapterId: ch6.id,
        contentHash: prePolishHash,
        artifactType: "payoff_ledger_full_reconcile",
        syncMode: "adaptive",
        status: "failed",
        metadataJson: JSON.stringify({ sourceFreshnessVersion: 1, reason: "prior_stage2_failed" }),
        updatedAt: new Date(tPre.getTime() + 2000),
      },
    });

    const polishLifecycle = new ChapterLifecycleService();
    const polishedProse = "第六章润色后正文：字句更凝练。";
    await withPolishRevision({ enabled: true, novelId: novel.id, chapterId: ch6.id, jobId: "job-r09" }, async () => {
      await polishLifecycle.saveWorkingContent({
        novelId: novel.id,
        chapterId: ch6.id,
        content: polishedProse,
        generationState: "repaired",
      });
      await polishLifecycle.markChapterStatus(ch6.id, "pending_review", { novelId: novel.id });
    });
    const r09Revision = await env.client.chapterPolishRevision.findFirst({
      where: { novelId: novel.id, chapterId: ch6.id },
      orderBy: { createdAt: "desc" },
    });
    assert.equal(r09Revision.status, "applied");

    await undoJournal({
      novelId: novel.id,
      revisionId: r09Revision.id,
      expectedAfterHash: rawContentHash(polishedProse),
      backup: { path: "/verified/test-backup.json" },
    });
    const r09RecoveryJobs = await env.client.novelSideEffectJob.findMany({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch6.id}:` },
        status: "pending",
      },
    });
    assert.equal(
      r09RecoveryJobs.length,
      1,
      "R09: undoJournal must re-enqueue durable outbox job when pre-polish Stage 2 was incomplete",
    );
    assert.equal(
      JSON.parse(r09RecoveryJobs[0].payloadJson).artifactSyncMode,
      "strict",
      "R09: undoJournal recovery must escalate to strict when Stage 2 was required & incomplete",
    );

    // Replay the undo recovery job where re-extracted Stage 1 says requiresFullReconcile=false:
    // because recovery escalated to strict, Stage 2 MUST STILL RUN and reach succeeded!
    let r09Stage2Ran = 0;
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.chapter.artifact_delta.extract") {
        return { output: buildDeltaOutput("R09重放摘要", { requiresFullReconcile: false }) };
      }
      if (asset.id === "novel.payoff_ledger.sync") {
        r09Stage2Ran += 1;
        return { output: { items: [] } };
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };
    currentTime = new Date(Date.now() + 1_200_000);
    await createWorker("w-r09-replay", { leaseMs: 60_000 }).worker.tick();
    assert.equal(r09Stage2Ran, 1, "R09: replayed undo recovery job must execute Stage 2 even when new Stage 1 returns requiresFullReconcile=false");

    // -------------------------------------------------------------------------
    // Scenario 23 (R03 failure fallback + N01 Stage 1 delta concurrency + R06/R07 debt protection + R08 Polish P2002)
    // -------------------------------------------------------------------------
    // 23a (R03): Unfenced syncLedger AI failure must NOT overwrite concurrent riskSignals update!
    await env.client.payoffLedgerItem.upsert({
      where: { novelId_ledgerKey: { novelId: novel.id, ledgerKey: "r03_fail_key" } },
      create: {
        novelId: novel.id,
        ledgerKey: "r03_fail_key",
        title: "R03伏笔",
        summary: "初始摘要",
        scopeType: "book",
        currentStatus: "setup",
        riskSignalsJson: JSON.stringify([]),
      },
      update: {
        currentStatus: "setup",
        riskSignalsJson: JSON.stringify([]),
      },
    });
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.payoff_ledger.sync") {
        await env.client.payoffLedgerItem.update({
          where: { novelId_ledgerKey: { novelId: novel.id, ledgerKey: "r03_fail_key" } },
          data: {
            riskSignalsJson: JSON.stringify([{ code: "high_risk_new", severity: "high", summary: "并发写入的高危风险" }]),
          },
        });
        throw new Error("simulated AI failure during unfenced syncLedger");
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };
    await assert.rejects(
      () => payoffSvc.syncLedger(novel.id),
      /伏笔账本在 AI 对账期间已被其他章节更新/,
      "R03: failed unfenced syncLedger must NOT overwrite concurrent riskSignals with stale sync_stale",
    );
    const r03Row = await env.client.payoffLedgerItem.findUnique({
      where: { novelId_ledgerKey: { novelId: novel.id, ledgerKey: "r03_fail_key" } },
    });
    assert.match(r03Row.riskSignalsJson, /high_risk_new/);

    // 23b (N01): Stage 1 ChapterArtifactDeltaService payoffDeltas write rejects concurrent ledger transition (setup -> paid_off)!
    const { ChapterArtifactDeltaService } = require("../dist/services/novel/artifacts/application/ChapterArtifactDeltaService.js");
    const deltaSvc = new ChapterArtifactDeltaService();
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.chapter.artifact_delta.extract") {
        await env.client.payoffLedgerItem.update({
          where: { novelId_ledgerKey: { novelId: novel.id, ledgerKey: "r03_fail_key" } },
          data: { currentStatus: "paid_off" },
        });
        const out = buildDeltaOutput("N01阶段一摘要");
        out.syncPlan.payoffLedger = "delta";
        out.payoffDeltas = [
          {
            ledgerKey: "r03_fail_key",
            title: "R03伏笔",
            summary: "旧状态",
            scopeType: "book",
            currentStatus: "setup",
            sourceRefs: [],
            evidence: [],
            riskSignals: [],
          },
        ];
        return { output: out };
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };
    await assert.rejects(
      () => deltaSvc.syncChapterArtifacts({
        novelId: novel.id,
        chapterId: ch1.id,
        content: proseR06,
      }),
      /伏笔账本在 AI 对账期间已被其他章节更新/,
      "N01: Stage 1 payoffDeltas commit must detect concurrent paid_off transition and abort instead of reverting to setup",
    );
    const n01Row = await env.client.payoffLedgerItem.findUnique({
      where: { novelId_ledgerKey: { novelId: novel.id, ledgerKey: "r03_fail_key" } },
    });
    assert.equal(n01Row.currentStatus, "paid_off");

    // 23c (R07-Path1 & Path2): Immediate re-snapshot after restoring debt keeps debt; manual save on needs_repair keeps debt!
    const proseR07b = "第二章连续快照测试正文。";
    const hashR07b = buildContentHash(proseR07b);
    await env.client.chapter.update({
      where: { id: ch2.id },
      data: { content: proseR07b, chapterStatus: "pending_review" },
    });
    await env.client.chapterArtifactSyncCheckpoint.create({
      data: {
        novelId: novel.id,
        chapterId: ch2.id,
        contentHash: hashR07b,
        artifactType: "artifact_delta",
        syncMode: "adaptive",
        status: "succeeded",
        metadataJson: JSON.stringify({ contentProvenance: "confirmed", sourceFreshnessVersion: 1 }),
      },
    });
    await restoreSnapshotContent(novel.id, {
      chapters: [{ id: ch2.id, content: proseR07b, contentProvenance: "debt" }],
    });
    const immediateResnap = await snapSvc.createNovelSnapshot(novel.id, "manual", "immediate-after-debt-restore");
    const immediateCh2Snap = JSON.parse(immediateResnap.snapshotData).chapters.find((c) => c.id === ch2.id);
    assert.equal(immediateCh2Snap.contentProvenance, "debt", "R07-Path1: snapshot taken immediately after debt restore must preserve debt from active outbox job");

    // R07-Path2: manual save on needs_repair chapter must enqueue debt, not confirmed!
    await env.client.chapter.update({
      where: { id: ch2.id },
      data: { chapterStatus: "needs_repair" },
    });
    await persistChapterUpdate(env.client, novel.id, ch2.id, {
      content: "第二章需修复章节手动改稿。",
      expectedContent: proseR07b,
    });
    const manualNeedsRepairJob = await env.client.novelSideEffectJob.findFirst({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch2.id}:` },
        status: "pending",
      },
      orderBy: { createdAt: "desc" },
    });
    assert.equal(JSON.parse(manualNeedsRepairJob.payloadJson).contentProvenance, "debt", "R07-Path2: manual save on needs_repair chapter must preserve debt provenance");

    // 23d (R06): Old strict/confirmed inline failure must NOT overwrite newer adaptive/debt job created during inline AI!
    const proseR06b = "第一章旧严格内联不覆盖新债务测试正文。";
    await env.client.chapter.update({ where: { id: ch1.id }, data: { content: proseR06b, chapterStatus: "pending_review" } });
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.chapter.artifact_delta.extract") {
        // Newer debt restore arrives while old strict/confirmed inline sync is running!
        await new Promise((resolve) => setTimeout(resolve, 15));
        await restoreSnapshotContent(novel.id, {
          chapters: [{ id: ch1.id, content: proseR06b, contentProvenance: "debt" }],
        });
        throw new Error("old strict inline AI transient error");
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };
    await artifactSyncService.syncChapterArtifacts(novel.id, ch1.id, proseR06b, {
      artifactSyncMode: "strict",
      awaitArtifactDelta: true,
      scheduleBackgroundSync: true,
      skipLegacySummaryAndFacts: true,
      contentProvenance: "confirmed",
    });
    const r06bActiveJob = await env.client.novelSideEffectJob.findFirst({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch1.id}:` },
        status: "pending",
      },
      orderBy: { createdAt: "desc" },
    });
    assert.equal(JSON.parse(r06bActiveJob.payloadJson).contentProvenance, "debt", "R06: old strict/confirmed inline fallback must yield to newer debt outbox job");

    // 23e (R08): Recoverable P2002 during checkpoint claim inside PolishScope keeps captureComplete=true!
    const proseR08 = "第六章润色P2002竞争恢复测试。";
    const hashR08 = buildContentHash(proseR08);
    await env.client.chapter.update({ where: { id: ch6.id }, data: { content: proseR08, chapterStatus: "pending_review" } });
    // Pre-insert existing failed checkpoint; inject one-time stale findUnique miss so attempt 0 triggers real SQLite P2002!
    await env.client.chapterArtifactSyncCheckpoint.create({
      data: {
        novelId: novel.id,
        chapterId: ch6.id,
        contentHash: hashR08,
        artifactType: "artifact_delta",
        syncMode: "adaptive",
        status: "failed",
        metadataJson: JSON.stringify({ seed: true }),
      },
    });
    const origTransaction = env.client.$transaction.bind(env.client);
    let simulatedMiss = false;
    env.client.$transaction = async (fn, opts) => origTransaction(async (tx) => {
      if (!simulatedMiss) {
        const origFindUnique = tx.chapterArtifactSyncCheckpoint.findUnique.bind(tx.chapterArtifactSyncCheckpoint);
        tx.chapterArtifactSyncCheckpoint.findUnique = async (...args) => {
          if (!simulatedMiss) {
            simulatedMiss = true;
            return null;
          }
          return origFindUnique(...args);
        };
      }
      return fn(tx);
    }, opts);
    try {
      await withPolishRevision({ enabled: true, novelId: novel.id, chapterId: ch6.id, jobId: "job-r08" }, async () => {
        const claimed = await ckptStore.claimCheckpointWithReceipt({
          novelId: novel.id,
          chapterId: ch6.id,
          contentHash: hashR08,
          artifactType: "artifact_delta",
          syncMode: "adaptive",
          claimToken: "r08-polish-claim",
        });
        assert.equal(claimed.status, "claimed");
      });
    } finally {
      env.client.$transaction = origTransaction;
    }
    const r08Rev = await env.client.chapterPolishRevision.findFirst({
      where: { novelId: novel.id, chapterId: ch6.id, generationJobId: "job-r08" },
      orderBy: { createdAt: "desc" },
    });
    assert.equal(JSON.parse(r08Rev.afterChapterStateJson).captureComplete, true, "R08: recovered P2002 race inside PolishScope must NOT poison captureComplete");

    // -------------------------------------------------------------------------
    // Scenario 24 (Final 4 micro-fixes: PolishScope empty-ledger syncLedger, R06 succeeded newer debt, R07 metadata-only needs_repair & snapshot query failure, R09 pre-polish pending debt recovery)
    // -------------------------------------------------------------------------
    // 24a: Unfenced payoffLedgerSyncService.syncLedger inside withPolishRevision must NOT trigger $executeRaw guard!
    await env.client.payoffLedgerItem.deleteMany({ where: { novelId: novel.id } });
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.payoff_ledger.sync") {
        return { output: { items: [] } };
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };
    await withPolishRevision({ enabled: true, novelId: novel.id, chapterId: ch6.id, jobId: "job-24a" }, async () => {
      await payoffSvc.syncLedger(novel.id);
    });
    const rev24a = await env.client.chapterPolishRevision.findFirst({
      where: { novelId: novel.id, chapterId: ch6.id, generationJobId: "job-24a" },
      orderBy: { createdAt: "desc" },
    });
    assert.equal(JSON.parse(rev24a.afterChapterStateJson).captureComplete, true, "24a: PolishScope empty-ledger syncLedger must not trip $executeRaw guard");

    // 24b (R06): Old strict/confirmed inline fails AFTER newer adaptive/debt restore ALREADY succeeded -> ZERO confirmed fallback!
    const prose24b = "第一章已完成新债务后旧严格内联不补单正文。";
    await env.client.chapter.update({ where: { id: ch1.id }, data: { content: prose24b, chapterStatus: "pending_review" } });
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    let r06InnerCount = 0;
    promptRunner.runStructuredPrompt = async ({ asset }) => {
      if (asset.id === "novel.chapter.artifact_delta.extract") {
        r06InnerCount += 1;
        if (r06InnerCount === 1) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          await restoreSnapshotContent(novel.id, {
            chapters: [{ id: ch1.id, content: prose24b, contentProvenance: "debt" }],
          });
          // Let the newer debt job run AND SUCCEED completely before old strict inline fails!
          currentTime = new Date(Date.now() + 2_000_000);
          await createWorker("w-24b-debt-finish", { leaseMs: 60_000 }).worker.tick();
          throw new Error("old strict inline transient error after newer debt succeeded");
        }
        return { output: buildDeltaOutput("24b新债务已完成") };
      }
      throw new Error(`Unexpected prompt ${asset.id}`);
    };
    await artifactSyncService.syncChapterArtifacts(novel.id, ch1.id, prose24b, {
      artifactSyncMode: "strict",
      awaitArtifactDelta: true,
      scheduleBackgroundSync: true,
      skipLegacySummaryAndFacts: true,
      contentProvenance: "confirmed",
    });
    const pending24b = await env.client.novelSideEffectJob.findMany({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch1.id}:` },
        status: "pending",
      },
    });
    assert.equal(pending24b.length, 0, "R06: old strict/confirmed inline failure must NOT enqueue confirmed fallback after newer debt job already succeeded");

    // 24c (R07): Metadata-only status downgrade to needs_repair supersedes confirmed job and commits checkpoint as debt!
    const prose24c = "第二章仅改状态降级债务测试正文。";
    await env.client.chapter.update({
      where: { id: ch2.id },
      data: { content: "原正文24c", chapterStatus: "pending_review" },
    });
    await persistChapterUpdate(env.client, novel.id, ch2.id, {
      content: prose24c,
      expectedContent: "原正文24c",
    });
    // Metadata-only status change to needs_repair (no content written).
    await persistChapterUpdate(env.client, novel.id, ch2.id, {
      chapterStatus: "needs_repair",
    });
    promptRunner.runStructuredPrompt = async () => ({ output: buildDeltaOutput("24c状态降级摘要") });
    currentTime = new Date(Date.now() + 2_500_000);
    await createWorker("w-24c-debt", { leaseMs: 60_000 }).worker.tick();
    const ckpt24c = await env.client.chapterArtifactSyncCheckpoint.findFirst({
      where: { novelId: novel.id, chapterId: ch2.id, contentHash: buildContentHash(prose24c), artifactType: "artifact_delta" },
    });
    assert.equal(ckpt24c?.status, "succeeded");
    assert.equal(JSON.parse(ckpt24c.metadataJson).contentProvenance, "debt", "R07: metadata-only downgrade to needs_repair must produce debt checkpoint");

    // 24c-bis: createNovelSnapshot conservatively falls back to debt if active-job query fails!
    await env.client.chapter.update({ where: { id: ch2.id }, data: { chapterStatus: "pending_review" } });
    const origJobFindMany = env.client.novelSideEffectJob.findMany.bind(env.client.novelSideEffectJob);
    env.client.novelSideEffectJob.findMany = async () => { throw new Error("simulated query failure"); };
    try {
      const failSnap = await snapSvc.createNovelSnapshot(novel.id, "manual", "24c-query-fail-snap");
      const ch2FailSnap = JSON.parse(failSnap.snapshotData).chapters.find((c) => c.id === ch2.id);
      assert.equal(ch2FailSnap.contentProvenance, "debt", "R07: snapshot provenance lookup failure must conservatively default to debt");
    } finally {
      env.client.novelSideEffectJob.findMany = origJobFindMany;
    }

    // 24d (R09): Polish undo restores pre-polish pending/debt outbox provenance even when chapter is pending_review with older confirmed checkpoint!
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    await env.client.chapterArtifactSyncCheckpoint.updateMany({
      where: { novelId: novel.id, status: "running" },
      data: { status: "failed" },
    });
    const prose24d = "第六章润色前待执行债务任务正文。";
    const hash24d = buildContentHash(prose24d);
    await env.client.chapter.update({
      where: { id: ch6.id },
      data: { content: prose24d, chapterStatus: "pending_review" },
    });
    await env.client.chapterArtifactSyncCheckpoint.upsert({
      where: {
        novelId_chapterId_contentHash_artifactType_syncMode: {
          novelId: novel.id,
          chapterId: ch6.id,
          contentHash: hash24d,
          artifactType: "artifact_delta",
          syncMode: "adaptive",
        },
      },
      create: {
        novelId: novel.id,
        chapterId: ch6.id,
        contentHash: hash24d,
        artifactType: "artifact_delta",
        syncMode: "adaptive",
        status: "succeeded",
        metadataJson: JSON.stringify({ contentProvenance: "confirmed", sourceFreshnessVersion: 1 }),
      },
      update: {
        status: "succeeded",
        metadataJson: JSON.stringify({ contentProvenance: "confirmed", sourceFreshnessVersion: 1 }),
      },
    });
    await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "pending",
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch6.id}:ev-prepolish-debt`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch6.id,
          saveEventId: "ev-prepolish-debt",
          contentHash: hash24d,
          artifactSyncMode: "adaptive",
          contentProvenance: "debt",
        }),
        runAfter: currentTime,
      },
    });
    const polished24d = "第六章24d润色后正文。";
    await withPolishRevision({ enabled: true, novelId: novel.id, chapterId: ch6.id, jobId: "job-24d" }, async () => {
      await polishLifecycle.saveWorkingContent({
        novelId: novel.id,
        chapterId: ch6.id,
        content: polished24d,
        generationState: "repaired",
      });
      await polishLifecycle.markChapterStatus(ch6.id, "pending_review", { novelId: novel.id });
    });
    const rev24d = await env.client.chapterPolishRevision.findFirst({
      where: { novelId: novel.id, chapterId: ch6.id, generationJobId: "job-24d" },
      orderBy: { createdAt: "desc" },
    });
    await undoJournal({
      novelId: novel.id,
      revisionId: rev24d.id,
      expectedAfterHash: rawContentHash(polished24d),
      backup: { path: "/verified/24d.json" },
    });
    const undo24dJob = await env.client.novelSideEffectJob.findFirst({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch6.id}:` },
        status: "pending",
      },
      orderBy: { createdAt: "desc" },
    });
    assert.ok(undo24dJob, "R09: undo must restore unfinished pre-polish outbox job");
    assert.equal(
      JSON.parse(undo24dJob.payloadJson).contentProvenance,
      "debt",
      "R09: undo must preserve pre-polish pending debt provenance instead of falling back to older confirmed checkpoint",
    );

    // 24e (P1-02): Failed older strict/confirmed checkpoint after succeeded adaptive/debt checkpoint must NOT flip snapshot to confirmed!
    const snap24b = await snapSvc.createNovelSnapshot(novel.id, "manual", "24e-after-failed-strict-confirmed");
    const ch1Snap24b = JSON.parse(snap24b.snapshotData).chapters.find((c) => c.id === ch1.id);
    assert.equal(
      ch1Snap24b.contentProvenance,
      "debt",
      "P1-02: failed/confirmed checkpoint must NEVER override succeeded/debt checkpoint on snapshot",
    );

    // 24f (P1-03): Polish undo must NOT resurrect an older historical superseded confirmed job when pre-polish debt projection was already complete!
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    const prose24f = "第六章历史废单不复活测试正文。";
    const hash24f = buildContentHash(prose24f);
    await env.client.chapter.update({
      where: { id: ch6.id },
      data: { content: prose24f, chapterStatus: "pending_review" },
    });
    const t24f = new Date(Date.now() - 5_000);
    await env.client.chapterSummary.upsert({
      where: { chapterId: ch6.id },
      create: { novelId: novel.id, chapterId: ch6.id, summary: "24f债务摘要", sourceContentHash: hash24f, updatedAt: t24f },
      update: { summary: "24f债务摘要", sourceContentHash: hash24f, updatedAt: t24f },
    });
    // Historical superseded confirmed job from BEFORE this polish revision.
    await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "succeeded",
        lastError: "superseded_by_working_draft",
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch6.id}:ev-ancient-confirmed`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch6.id,
          saveEventId: "ev-ancient-confirmed",
          contentHash: hash24f,
          artifactSyncMode: "adaptive",
          contentProvenance: "confirmed",
        }),
        runAfter: t24f,
      },
    });
    // Pre-polish complete debt Stage 1 + Stage 2 (ch6 has order=6, divisible by 3 -> requires Stage 2!).
    await env.client.chapterArtifactSyncCheckpoint.upsert({
      where: {
        novelId_chapterId_contentHash_artifactType_syncMode: {
          novelId: novel.id, chapterId: ch6.id, contentHash: hash24f, artifactType: "artifact_delta", syncMode: "adaptive",
        },
      },
      create: {
        novelId: novel.id, chapterId: ch6.id, contentHash: hash24f, artifactType: "artifact_delta", syncMode: "adaptive",
        status: "succeeded",
        metadataJson: JSON.stringify({ contentProvenance: "debt", sourceFreshnessVersion: 1, saveEventId: "ev-24f-done" }),
        updatedAt: new Date(t24f.getTime() + 1000),
      },
      update: {
        status: "succeeded",
        metadataJson: JSON.stringify({ contentProvenance: "debt", sourceFreshnessVersion: 1, saveEventId: "ev-24f-done" }),
        updatedAt: new Date(t24f.getTime() + 1000),
      },
    });
    await env.client.chapterArtifactSyncCheckpoint.upsert({
      where: {
        novelId_chapterId_contentHash_artifactType_syncMode: {
          novelId: novel.id, chapterId: ch6.id, contentHash: hash24f, artifactType: "payoff_ledger_full_reconcile", syncMode: "adaptive",
        },
      },
      create: {
        novelId: novel.id, chapterId: ch6.id, contentHash: hash24f, artifactType: "payoff_ledger_full_reconcile", syncMode: "adaptive",
        status: "succeeded",
        metadataJson: JSON.stringify({ sourceFreshnessVersion: 1, saveEventId: "ev-24f-done" }),
        updatedAt: new Date(t24f.getTime() + 2000),
      },
      update: {
        status: "succeeded",
        metadataJson: JSON.stringify({ sourceFreshnessVersion: 1, saveEventId: "ev-24f-done" }),
        updatedAt: new Date(t24f.getTime() + 2000),
      },
    });
    const polished24f = "第六章24f润色后正文。";
    await withPolishRevision({ enabled: true, novelId: novel.id, chapterId: ch6.id, jobId: "job-24f" }, async () => {
      await polishLifecycle.saveWorkingContent({
        novelId: novel.id, chapterId: ch6.id, content: polished24f, generationState: "repaired",
      });
      await polishLifecycle.markChapterStatus(ch6.id, "pending_review", { novelId: novel.id });
    });
    const rev24f = await env.client.chapterPolishRevision.findFirst({
      where: { novelId: novel.id, chapterId: ch6.id, generationJobId: "job-24f" },
      orderBy: { createdAt: "desc" },
    });
    await undoJournal({
      novelId: novel.id,
      revisionId: rev24f.id,
      expectedAfterHash: rawContentHash(polished24f),
      backup: { path: "/verified/24f.json" },
    });
    const pending24f = await env.client.novelSideEffectJob.findMany({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch6.id}:` },
        status: "pending",
      },
    });
    assert.equal(pending24f.length, 0, "P1-03: undo must NOT resurrect an ancient superseded confirmed job when pre-polish debt projection was complete");

    // 24g (P1-02 restore path): Legacy/unmarked snapshot with ONLY a failed/confirmed checkpoint MUST restore as debt!
    const prose24g = "第二章仅存在失败confirmed检查点的快照恢复正文。";
    const hash24g = buildContentHash(prose24g);
    await env.client.chapter.update({
      where: { id: ch2.id },
      data: { content: "临时覆盖24g", chapterStatus: "pending_review" },
    });
    await env.client.chapterArtifactSyncCheckpoint.create({
      data: {
        novelId: novel.id,
        chapterId: ch2.id,
        contentHash: hash24g,
        artifactType: "artifact_delta",
        syncMode: "strict",
        status: "failed",
        metadataJson: JSON.stringify({ contentProvenance: "confirmed", reason: "old_failed" }),
      },
    });
    await restoreSnapshotContent(novel.id, {
      chapters: [{ id: ch2.id, content: prose24g }],
    });
    const job24g = await env.client.novelSideEffectJob.findFirst({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch2.id}:` },
        status: "pending",
      },
      orderBy: { createdAt: "desc" },
    });
    assert.equal(
      JSON.parse(job24g.payloadJson).contentProvenance,
      "debt",
      "P1-02: SnapshotRestorePersistence must ignore failed/confirmed checkpoint and conservatively default to debt",
    );

    // 24h (P1-03 combined 24b+24e+24f): Pre-polish succeeded adaptive/debt + newer failed strict/confirmed -> undo creates 0 jobs and keeps debt!
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    await env.client.chapterArtifactSyncCheckpoint.create({
      data: {
        novelId: novel.id,
        chapterId: ch6.id,
        contentHash: hash24f,
        artifactType: "artifact_delta",
        syncMode: "strict",
        status: "failed",
        metadataJson: JSON.stringify({ contentProvenance: "confirmed", sourceFreshnessVersion: 1, reason: "late_strict_failed" }),
        updatedAt: new Date(Date.now() + 5_000),
      },
    });
    const polished24h = "第六章24h润色后正文。";
    await withPolishRevision({ enabled: true, novelId: novel.id, chapterId: ch6.id, jobId: "job-24h" }, async () => {
      await polishLifecycle.saveWorkingContent({
        novelId: novel.id, chapterId: ch6.id, content: polished24h, generationState: "repaired",
      });
      await polishLifecycle.markChapterStatus(ch6.id, "pending_review", { novelId: novel.id });
    });
    const rev24h = await env.client.chapterPolishRevision.findFirst({
      where: { novelId: novel.id, chapterId: ch6.id, generationJobId: "job-24h" },
      orderBy: { createdAt: "desc" },
    });
    await undoJournal({
      novelId: novel.id,
      revisionId: rev24h.id,
      expectedAfterHash: rawContentHash(polished24h),
      backup: { path: "/verified/24h.json" },
    });
    const pending24h = await env.client.novelSideEffectJob.findMany({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch6.id}:` },
        status: "pending",
      },
    });
    assert.equal(pending24h.length, 0, "P1-03: undo must NOT create confirmed recovery job because of a later failed strict/confirmed checkpoint");
    const snapAfter24h = await snapSvc.createNovelSnapshot(novel.id, "manual", "24h-after-undo");
    const ch6After24h = JSON.parse(snapAfter24h.snapshotData).chapters.find((c) => c.id === ch6.id);
    assert.equal(ch6After24h.contentProvenance, "debt", "P1-03: post-undo snapshot must remain debt");

    // 24i (P1-02 failed/confirmed job + failed/confirmed checkpoint -> createNovelSnapshot -> restore -> MUST be debt!)
    const prose24i = "第二章任务与检查点均为failed/confirmed测试正文。";
    const hash24i = buildContentHash(prose24i);
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    await env.client.chapter.update({
      where: { id: ch2.id },
      data: { content: prose24i, chapterStatus: "pending_review" },
    });
    await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "failed",
        attempts: 1,
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch2.id}:ev-24i-failed-confirmed`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch2.id,
          saveEventId: "ev-24i-failed-confirmed",
          contentHash: hash24i,
          artifactSyncMode: "adaptive",
          contentProvenance: "confirmed",
        }),
        runAfter: currentTime,
      },
    });
    await env.client.chapterArtifactSyncCheckpoint.create({
      data: {
        novelId: novel.id,
        chapterId: ch2.id,
        contentHash: hash24i,
        artifactType: "artifact_delta",
        syncMode: "adaptive",
        status: "failed",
        metadataJson: JSON.stringify({ saveEventId: "ev-24i-failed-confirmed", contentProvenance: "confirmed" }),
      },
    });
    const snap24i = await snapSvc.createNovelSnapshot(novel.id, "manual", "24i-failed-confirmed-snap");
    const ch2Snap24i = JSON.parse(snap24i.snapshotData).chapters.find((c) => c.id === ch2.id);
    assert.notEqual(ch2Snap24i.contentProvenance, "confirmed", "P1-02: failed/confirmed job must NOT endorse snapshot as confirmed");
    await env.client.chapter.update({ where: { id: ch2.id }, data: { content: "24i临时改文" } });
    await restoreSnapshotContent(novel.id, JSON.parse(snap24i.snapshotData));
    const restoredJob24i = await env.client.novelSideEffectJob.findFirst({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch2.id}:` },
        status: "pending",
      },
      orderBy: { createdAt: "desc" },
    });
    assert.equal(JSON.parse(restoredJob24i.payloadJson).contentProvenance, "debt", "P1-02: restoring snapshot of failed/confirmed chapter must default to debt");

    // 24j (P1-03): Superseded failed/strict/confirmed job alongside succeeded/adaptive/debt -> undo recovery MUST keep debt, never confirmed!
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    await env.client.chapterArtifactSyncCheckpoint.updateMany({
      where: { novelId: novel.id, chapterId: ch6.id, contentHash: hash24f, artifactType: "artifact_delta", syncMode: "strict" },
      data: {
        status: "failed",
        metadataJson: JSON.stringify({ saveEventId: "ev-24j-failed-strict", contentProvenance: "confirmed" }),
      },
    });
    await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "failed",
        attempts: 1,
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch6.id}:ev-24j-failed-strict`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch6.id,
          saveEventId: "ev-24j-failed-strict",
          contentHash: hash24f,
          artifactSyncMode: "strict",
          contentProvenance: "confirmed",
        }),
        runAfter: currentTime,
      },
    });
    const polished24j = "第六章24j润色后正文。";
    await withPolishRevision({ enabled: true, novelId: novel.id, chapterId: ch6.id, jobId: "job-24j" }, async () => {
      await polishLifecycle.saveWorkingContent({
        novelId: novel.id, chapterId: ch6.id, content: polished24j, generationState: "repaired",
      });
      await polishLifecycle.markChapterStatus(ch6.id, "pending_review", { novelId: novel.id });
    });
    const rev24j = await env.client.chapterPolishRevision.findFirst({
      where: { novelId: novel.id, chapterId: ch6.id, generationJobId: "job-24j" },
      orderBy: { createdAt: "desc" },
    });
    await undoJournal({
      novelId: novel.id,
      revisionId: rev24j.id,
      expectedAfterHash: rawContentHash(polished24j),
      backup: { path: "/verified/24j.json" },
    });
    const pending24j = await env.client.novelSideEffectJob.findFirst({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch6.id}:` },
        status: "pending",
      },
      orderBy: { createdAt: "desc" },
    });
    if (pending24j) {
      assert.equal(
        JSON.parse(pending24j.payloadJson).contentProvenance,
        "debt",
        "P1-03: undo recovery of superseded failed/strict/confirmed job over succeeded/debt must stay debt, NEVER confirmed",
      );
    }

    // 24k (P1-02): Re-leased running/confirmed retry job (attempts=2, no succeeded checkpoint) MUST NOT endorse snapshot as confirmed!
    const prose24k = "第二章重试运行中任务不可背书confirmed正文。";
    const hash24k = buildContentHash(prose24k);
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    await env.client.chapter.update({
      where: { id: ch2.id },
      data: { content: prose24k, chapterStatus: "pending_review" },
    });
    await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "running",
        attempts: 2,
        leaseOwner: "w-24k:tok",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch2.id}:ev-24k-retrying`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch2.id,
          saveEventId: "ev-24k-retrying",
          contentHash: hash24k,
          artifactSyncMode: "adaptive",
          contentProvenance: "confirmed",
        }),
        runAfter: currentTime,
      },
    });
    const snap24k = await snapSvc.createNovelSnapshot(novel.id, "manual", "24k-retrying-snap");
    const ch2Snap24k = JSON.parse(snap24k.snapshotData).chapters.find((c) => c.id === ch2.id);
    assert.notEqual(
      ch2Snap24k.contentProvenance,
      "confirmed",
      "P1-02: unfinished running/confirmed retry job must NEVER endorse snapshot as confirmed",
    );

    // 24l (P1-03): Zero-attempt failed job (from deferRetry) + failed checkpoint -> polish -> undo MUST produce debt, NEVER confirmed!
    await env.client.novelSideEffectJob.updateMany({
      where: { novelId: novel.id, status: { in: ["pending", "failed", "running"] } },
      data: { status: "succeeded", leaseOwner: null, leaseExpiresAt: null },
    });
    const prose24l = "第六章deferRetry零尝试失败任务撤销测试正文。";
    const hash24l = buildContentHash(prose24l);
    await env.client.chapter.update({
      where: { id: ch6.id },
      data: { content: prose24l, chapterStatus: "pending_review" },
    });
    await env.client.novelSideEffectJob.create({
      data: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        status: "failed",
        attempts: 0, // From deferRetry()!
        idempotencyKey: `chapter.projectionSync:${novel.id}:${ch6.id}:ev-24l-deferred`,
        payloadVersion: 1,
        payloadJson: JSON.stringify({
          novelId: novel.id,
          chapterId: ch6.id,
          saveEventId: "ev-24l-deferred",
          contentHash: hash24l,
          artifactSyncMode: "adaptive",
          contentProvenance: "confirmed",
        }),
        runAfter: currentTime,
      },
    });
    await env.client.chapterArtifactSyncCheckpoint.create({
      data: {
        novelId: novel.id,
        chapterId: ch6.id,
        contentHash: hash24l,
        artifactType: "artifact_delta",
        syncMode: "adaptive",
        status: "failed",
        metadataJson: JSON.stringify({ saveEventId: "ev-other-failed", contentProvenance: "confirmed" }),
      },
    });
    const polished24l = "第六章24l润色后正文。";
    await withPolishRevision({ enabled: true, novelId: novel.id, chapterId: ch6.id, jobId: "job-24l" }, async () => {
      await polishLifecycle.saveWorkingContent({
        novelId: novel.id, chapterId: ch6.id, content: polished24l, generationState: "repaired",
      });
      await polishLifecycle.markChapterStatus(ch6.id, "pending_review", { novelId: novel.id });
    });
    const rev24l = await env.client.chapterPolishRevision.findFirst({
      where: { novelId: novel.id, chapterId: ch6.id, generationJobId: "job-24l" },
      orderBy: { createdAt: "desc" },
    });
    await undoJournal({
      novelId: novel.id,
      revisionId: rev24l.id,
      expectedAfterHash: rawContentHash(polished24l),
      backup: { path: "/verified/24l.json" },
    });
    const pending24l = await env.client.novelSideEffectJob.findFirst({
      where: {
        novelId: novel.id,
        jobType: "chapter.projectionSync",
        idempotencyKey: { startsWith: `chapter.projectionSync:${novel.id}:${ch6.id}:` },
        status: "pending",
      },
      orderBy: { createdAt: "desc" },
    });
    assert.ok(pending24l);
    assert.equal(
      JSON.parse(pending24l.payloadJson).contentProvenance,
      "debt",
      "P1-03: deferRetry zero-attempt failed job with failed checkpoint must conservatively recover as debt, NEVER confirmed",
    );
  } finally {
    promptRunner.runStructuredPrompt = savedRunStructuredPrompt;
    if (savedDbModule) {
      require.cache[dbModulePath] = savedDbModule;
    } else {
      delete require.cache[dbModulePath];
    }
    await env.cleanup();
  }
});
