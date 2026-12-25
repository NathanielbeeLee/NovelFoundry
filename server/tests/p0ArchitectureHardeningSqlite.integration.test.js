const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { Worker } = require("node:worker_threads");
const Database = require("better-sqlite3");
const { PrismaClient } = require("@prisma/client");
const { PrismaBetterSqlite3 } = require("@prisma/adapter-better-sqlite3");

function createDisposableSqliteFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "novelfoundry-p0-hardening-"));
  const file = path.join(dir, "fixture.sqlite");
  const cwd = path.join(__dirname, "..");
  const ddl = execFileSync(
    "pnpm",
    ["exec", "prisma", "migrate", "diff", "--from-empty", "--to-schema", "src/prisma/schema.sqlite.prisma", "--script"],
    { cwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
  );
  const sqlite = new Database(file);
  try {
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("synchronous = NORMAL");
    sqlite.exec(ddl);
  } finally {
    sqlite.close();
  }
  const adapter = () => new PrismaBetterSqlite3({ url: `file:${file}`, timeout: 5000 });
  const clientA = new PrismaClient({ adapter: adapter() });
  const clientB = new PrismaClient({ adapter: adapter() });
  return {
    dir,
    file,
    clientA,
    clientB,
    async cleanup() {
      await Promise.all([clientA.$disconnect(), clientB.$disconnect()]);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function runConcurrentWorkerClaim(file, jobId, staleCutoffIso, barrierBuffer) {
  const workerScript = `
    const { parentPort, workerData } = require("node:worker_threads");
    const { createRequire } = require("node:module");
    const path = require("node:path");
    const serverRequire = createRequire(workerData.anchorFile);
    const { PrismaClient } = serverRequire("@prisma/client");
    const { PrismaBetterSqlite3 } = serverRequire("@prisma/adapter-better-sqlite3");

    (async () => {
      const client = new PrismaClient({
        adapter: new PrismaBetterSqlite3({ url: "file:" + workerData.file, timeout: 5000 }),
      });
      try {
        const dbPath = serverRequire.resolve(path.join(workerData.distDir, "db/prisma.js"));
        serverRequire.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { prisma: client } };
        const { NovelCorePipelineService } = serverRequire(path.join(workerData.distDir, "services/novel/novelCorePipelineService.js"));
        const service = new NovelCorePipelineService();
        const scheduled = [];
        service.schedulePipelineExecution = (id) => scheduled.push(id);
        const barrier = new Int32Array(workerData.barrierBuffer);
        if (Atomics.add(barrier, 0, 1) === 1) {
          Atomics.notify(barrier, 0, 2);
        } else {
          Atomics.wait(barrier, 0, 1, 5000);
        }
        await service.resumePipelineJob(workerData.jobId, {
          requireAutoRecoverable: true,
          staleCutoff: new Date(workerData.staleCutoffIso),
        });
        parentPort.postMessage({ scheduledCount: scheduled.length });
      } finally {
        await client.$disconnect();
      }
    })().catch((err) => {
      parentPort.postMessage({ error: err && err.stack ? err.stack : String(err) });
    });
  `;
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerScript, {
      eval: true,
      workerData: {
        file,
        jobId,
        staleCutoffIso,
        barrierBuffer,
        anchorFile: __filename,
        distDir: path.join(__dirname, "../dist"),
      },
    });
    worker.once("message", (msg) => {
      if (msg && msg.error) reject(new Error(msg.error));
      else resolve(msg.scheduledCount);
    });
    worker.once("error", reject);
  });
}

function loadFreshModuleWithPrisma(client, relativeDistPath) {
  const dbPath = require.resolve("../dist/db/prisma.js");
  const targetPath = require.resolve(path.join(__dirname, "../dist", relativeDistPath));
  const orphanPath = require.resolve("../dist/services/novel/production/orphanPipelineGuard.js");
  const saved = new Map([
    [dbPath, require.cache[dbPath]],
    [targetPath, require.cache[targetPath]],
    [orphanPath, require.cache[orphanPath]],
  ]);
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { prisma: client } };
  delete require.cache[targetPath];
  delete require.cache[orphanPath];
  const mod = require(targetPath);
  for (const [key, prev] of saved) {
    if (prev) require.cache[key] = prev;
    else delete require.cache[key];
  }
  return mod;
}

test("A1+A2+P1 SQLite integration: CAS blocks stale AI repair/approval/quality-loop, dual-connection claims stay exclusive, manual guard cleans orphans, and startup cutoff protects new tasks", async () => {
  const fixture = createDisposableSqliteFixture();
  const dbModulePath = require.resolve("../dist/db/prisma.js");
  const savedDbModule = require.cache[dbModulePath];
  require.cache[dbModulePath] = {
    id: dbModulePath,
    filename: dbModulePath,
    loaded: true,
    exports: { prisma: fixture.clientB },
  };

  try {
    const { persistChapterUpdate, ChapterSaveConflictError } = require("../dist/services/novel/coreCrud/infrastructure/ChapterUpdatePersistence.js");
    const { ChapterLifecycleService } = require("../dist/services/novel/runtime/lifecycle/ChapterLifecycleService.js");
    const { NovelPipelineExecutor } = require("../dist/services/novel/production/NovelPipelineExecutor.js");
    const { ChapterQualityLoopService } = require("../dist/services/novel/quality/ChapterQualityLoopService.js");
    const { getActiveManualPipelineJob } = require("../dist/modules/novel/production/application/ManualPipelineStartGuard.js");
    const { BookAnalysisWatchdogService } = require("../dist/services/bookAnalysis/application/BookAnalysisWatchdogService.js");

    // Load two distinct NovelCorePipelineService classes bound to two distinct SQLite Prisma clients (clientA vs clientB).
    const { NovelCorePipelineService: PipelineServiceA } = loadFreshModuleWithPrisma(fixture.clientA, "services/novel/novelCorePipelineService.js");
    const { NovelCorePipelineService: PipelineServiceB } = loadFreshModuleWithPrisma(fixture.clientB, "services/novel/novelCorePipelineService.js");

    await fixture.clientA.novel.create({
      data: { id: "novel-cas", title: "并发安全测试书" },
    });
    await fixture.clientA.chapter.create({
      data: {
        id: "chap-20",
        novelId: "novel-cas",
        title: "第二十章",
        order: 20,
        content: "初稿 A",
        chapterStatus: "generating",
        proseLocked: false,
      },
    });
    await fixture.clientA.chapter.create({
      data: {
        id: "chap-null",
        novelId: "novel-cas",
        title: "空章测试",
        order: 21,
        content: null,
        proseLocked: false,
      },
    });

    // 1. Author edits unlocked chapter while status was generating -> exits stale generating status.
    const updatedByAuthor = await persistChapterUpdate(fixture.clientA, "novel-cas", "chap-20", {
      content: "作者新稿 B",
      expectedContent: "初稿 A",
    });
    assert.equal(updatedByAuthor.content, "作者新稿 B");
    assert.equal(updatedByAuthor.chapterStatus, "pending_review");

    const lifecycle = new ChapterLifecycleService();
    await assert.rejects(
      () => lifecycle.saveWorkingContent({
        novelId: "novel-cas",
        chapterId: "chap-20",
        content: "AI 修复稿 A'",
        generationState: "repaired",
        expectedContent: "初稿 A",
      }),
      (error) => error instanceof ChapterSaveConflictError && error.conflict.currentContent === "作者新稿 B",
    );
    await assert.rejects(
      () => lifecycle.markGenerationState("chap-20", "approved", {
        novelId: "novel-cas",
        expectedContent: "初稿 A",
      }),
      (error) => error instanceof ChapterSaveConflictError,
    );
    await assert.rejects(
      () => lifecycle.markChapterStatus("chap-20", "generating", {
        novelId: "novel-cas",
        expectedContent: "初稿 A",
      }),
      (error) => error instanceof ChapterSaveConflictError,
    );
    assert.equal((await fixture.clientA.chapter.findUnique({ where: { id: "chap-20" } })).chapterStatus, "pending_review");

    // P1-1: ChapterQualityLoopService.recordAssessment enforces expectedContent CAS so stale review cannot approve B.
    const qualityLoop = new ChapterQualityLoopService();
    await assert.rejects(
      () => qualityLoop.recordAssessment({
        novelId: "novel-cas",
        chapterId: "chap-20",
        chapterOrder: 20,
        score: { coherence: 90, repetition: 90, pacing: 90, voice: 90, engagement: 90, overall: 90 },
        issues: [],
        source: "pipeline_review",
        expectedContent: "初稿 A",
      }),
      (error) => error instanceof ChapterSaveConflictError,
    );
    const chap20AfterQualityConflict = await fixture.clientA.chapter.findUnique({ where: { id: "chap-20" } });
    assert.equal(chap20AfterQualityConflict.generationState, "planned");
    assert.equal(chap20AfterQualityConflict.chapterStatus, "pending_review");

    // null vs "" distinction in CAS.
    await assert.rejects(
      () => lifecycle.saveWorkingContent({
        novelId: "novel-cas",
        chapterId: "chap-null",
        content: "不应写入",
        generationState: "drafted",
        expectedContent: "",
      }),
      (error) => error instanceof ChapterSaveConflictError,
    );
    await lifecycle.saveWorkingContent({
      novelId: "novel-cas",
      chapterId: "chap-null",
      content: "从 null 基线写入成功",
      generationState: "drafted",
      expectedContent: null,
    });
    assert.equal((await fixture.clientA.chapter.findUnique({ where: { id: "chap-null" } })).content, "从 null 基线写入成功");

    // 2. Real dual-connection OS-thread concurrent resumePipelineJob claims: at most ONE connection wins the claim.
    const serviceA = new PipelineServiceA();
    const serviceB = new PipelineServiceB();
    const scheduledA = [];
    const scheduledB = [];
    serviceA.schedulePipelineExecution = (jobId) => scheduledA.push(jobId);
    serviceB.schedulePipelineExecution = (jobId) => scheduledB.push(jobId);

    await fixture.clientA.generationJob.create({
      data: {
        id: "job-dual-claim",
        novelId: "novel-cas",
        startOrder: 1,
        endOrder: 5,
        status: "running",
        heartbeatAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    });
    const staleCutoffIso = "2026-06-01T00:00:00.000Z";
    const barrierBuffer = new SharedArrayBuffer(4);
    const [workerAClaims, workerBClaims] = await Promise.all([
      runConcurrentWorkerClaim(fixture.file, "job-dual-claim", staleCutoffIso, barrierBuffer),
      runConcurrentWorkerClaim(fixture.file, "job-dual-claim", staleCutoffIso, barrierBuffer),
    ]);
    assert.equal(workerAClaims + workerBClaims, 1, "only one concurrent DB connection may claim a stale job");

    // P1-3: Fresh running job must NOT be re-claimed by another instance without staleCutoff.
    await fixture.clientA.generationJob.update({
      where: { id: "job-dual-claim" },
      data: { status: "running", heartbeatAt: new Date() },
    });
    await serviceB.resumePipelineJob("job-dual-claim");
    assert.equal(scheduledB.length, 0, "fresh running job must not be hijacked");
    await fixture.clientA.generationJob.update({
      where: { id: "job-dual-claim" },
      data: { status: "succeeded", finishedAt: new Date() },
    });

    // 3. Executor cannot resurrect a queued job cancelled right before execution starts.
    await fixture.clientA.generationJob.create({
      data: {
        id: "job-cancel-before-exec",
        novelId: "novel-cas",
        startOrder: 20,
        endOrder: 20,
        status: "queued",
        pendingManualRecovery: true,
      },
    });
    await serviceA.cancelPipelineJob("job-cancel-before-exec");
    const cancelledQueued = await fixture.clientA.generationJob.findUnique({ where: { id: "job-cancel-before-exec" } });
    assert.equal(cancelledQueued.status, "cancelled");
    assert.equal(cancelledQueued.pendingManualRecovery, false);
    assert.notEqual(cancelledQueued.finishedAt, null);

    let pipelineRanChapter = false;
    const executor = new NovelPipelineExecutor({
      async runPipelineChapter() {
        pipelineRanChapter = true;
        throw new Error("cancelled job must never run chapters");
      },
    });
    await executor.execute("job-cancel-before-exec", "novel-cas", { startOrder: 20, endOrder: 20 });
    assert.equal(pipelineRanChapter, false);

    // 4. P1-4: ManualPipelineStartGuard cleans orphan child jobs owned by cancelled parent director instead of reusing them.
    await fixture.clientA.novelWorkflowTask.create({
      data: {
        id: "wf-cancelled",
        novelId: "novel-cas",
        lane: "auto_director",
        title: "已取消导演任务",
        status: "cancelled",
      },
    });
    await fixture.clientA.generationJob.create({
      data: {
        id: "job-orphan-guard",
        novelId: "novel-cas",
        startOrder: 1,
        endOrder: 5,
        status: "running",
        payload: JSON.stringify({ workflowTaskId: "wf-cancelled" }),
      },
    });
    const activeManualJob = await getActiveManualPipelineJob(
      { getPipelineJob: async (_novelId, jobId) => ({ id: jobId }) },
      "novel-cas",
    );
    assert.equal(activeManualJob, null, "orphan child job must be cleaned rather than returned as active");
    const orphanAfterGuard = await fixture.clientA.generationJob.findUnique({ where: { id: "job-orphan-guard" } });
    assert.equal(orphanAfterGuard.status, "cancelled");

    // 5. P1-6: Auxiliary startup recovery cutoff protects post-startup and cancelled book analyses.
    const startupCutoff = new Date("2026-12-25T00:00:00.000Z");
    await fixture.clientA.knowledgeDocument.create({
      data: { id: "doc-1", title: "测试文档", fileName: "test.txt" },
    });
    await fixture.clientA.knowledgeDocumentVersion.create({
      data: { id: "ver-1", documentId: "doc-1", versionNumber: 1, content: "正文", contentHash: "h1", charCount: 2 },
    });
    await fixture.clientA.bookAnalysis.create({
      data: {
        id: "ba-old",
        documentId: "doc-1",
        documentVersionId: "ver-1",
        title: "启动前拆书",
        status: "running",
        createdAt: new Date("2026-12-24T23:59:00.000Z"),
      },
    });
    await fixture.clientA.bookAnalysis.create({
      data: {
        id: "ba-new-post-boot",
        documentId: "doc-1",
        documentVersionId: "ver-1",
        title: "启动后新建拆书",
        status: "running",
        createdAt: new Date("2026-12-25T00:05:00.000Z"),
      },
    });
    const watchdog = new BookAnalysisWatchdogService();
    await watchdog.markPendingAnalysesForManualRecovery(startupCutoff);
    const oldBa = await fixture.clientA.bookAnalysis.findUnique({ where: { id: "ba-old" } });
    const newBa = await fixture.clientA.bookAnalysis.findUnique({ where: { id: "ba-new-post-boot" } });
    assert.equal(oldBa.pendingManualRecovery, true);
    assert.equal(newBa.pendingManualRecovery, false, "post-startup analysis must not be paused by startup retry");
    assert.equal(newBa.status, "running");
  } finally {
    if (savedDbModule) require.cache[dbModulePath] = savedDbModule;
    else delete require.cache[dbModulePath];
    await fixture.cleanup();
  }
});
