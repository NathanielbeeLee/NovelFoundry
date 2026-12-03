const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Database = require("better-sqlite3");

const { ChapterProseLockedError } = require("../dist/services/novel/coreCrud/ChapterProseLock.js");
const { errorHandler } = require("../dist/middleware/errorHandler.js");
const { isChapterCompletedForSkip } = require("../dist/services/novel/production/planning/chapterSelection.js");
const { decoratePipelineJob, stringifyPipelinePayload } = require("../dist/services/novel/pipelineJobState.js");

test("U2 P0: errorHandler serializes structured CHAPTER_PROSE_LOCKED code and chapterId on HTTP 409", () => {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.locals = {};
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };

  errorHandler(new ChapterProseLockedError("ch-locked-1"), { method: "PUT", originalUrl: "/api/novels/n1/chapters/ch-locked-1" }, res, () => {});
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.success, false);
  assert.deepEqual(res.body.data, { code: "CHAPTER_PROSE_LOCKED", chapterId: "ch-locked-1" });
});

test("U2 P0: isChapterCompletedForSkip skips completed unlocked chapters while keeping locked chapters eligible for skip-receipt recording", () => {
  assert.equal(isChapterCompletedForSkip({ content: "正文", generationState: "published", proseLocked: false }), true);
  assert.equal(isChapterCompletedForSkip({ content: "正文", generationState: "approved", proseLocked: false }), true);
  assert.equal(isChapterCompletedForSkip({ content: "正文", chapterStatus: "completed", proseLocked: false }), true);
  assert.equal(isChapterCompletedForSkip({ content: "正文", generationState: "published", proseLocked: true }), false);
  assert.equal(isChapterCompletedForSkip({ content: "", generationState: "approved", proseLocked: false }), false);
  assert.equal(isChapterCompletedForSkip({
    content: "正文",
    riskFlags: JSON.stringify({ terminalAction: "defer_and_continue" }),
    proseLocked: false,
  }), true);
  assert.equal(isChapterCompletedForSkip({
    content: "正文",
    riskFlags: JSON.stringify({ terminalAction: "defer_and_continue", rootCauseCode: "replan_required" }),
    proseLocked: false,
  }), false);
});

test("U2 P0: pure locked-skip pipeline job carries skippedLockedChapterOrders without actionable quality/replan alerts", () => {
  const decorated = decoratePipelineJob({
    id: "job-1",
    novelId: "n1",
    status: "succeeded",
    payload: stringifyPipelinePayload({
      skippedLockedChapterOrders: [2],
      qualityAlertDetails: [],
      recoverableRepairDetails: [],
      replanAlertDetails: [],
    }),
  });
  assert.deepEqual(decorated.skippedLockedChapterOrders, [2]);
  assert.equal(decorated.noticeCode, null);
  assert.deepEqual(decorated.qualityAlertDetails, []);
  assert.deepEqual(decorated.recoverableRepairDetails, []);
});

test("U3 P1: impact cursor survives fresh module reload, counts split chapter once, and keeps page-2 findings newly discovered in overlap", async (t) => {
  const prismaStub = {};
  const runnerStub = {};
  const prismaPath = require.resolve("../dist/db/prisma.js");
  const runnerPath = require.resolve("../dist/prompting/core/promptRunner.js");
  const impactIndexPath = require.resolve("../dist/services/novel/characterProfile/impact/index.js");
  const impactPagePath = require.resolve("../dist/services/novel/characterProfile/impact/impactPage.js");
  const impactServicePath = require.resolve("../dist/services/novel/characterProfile/impact/CharacterProfileImpactService.js");
  const saved = new Map([prismaPath, runnerPath, impactIndexPath, impactPagePath, impactServicePath].map((p) => [p, require.cache[p]]));

  const db = new Database(":memory:");
  t.after(() => {
    db.close();
    for (const [p, prev] of saved) {
      if (prev) require.cache[p] = prev;
      else delete require.cache[p];
    }
  });

  const date = "2026-12-03T00:10:20.000Z";
  const text = "甲".repeat(3900) + "这是阿雨藏起来的密信。" + "乙".repeat(80) + "后文证实密信由阿雨亲笔所写。";
  db.exec('CREATE TABLE "Chapter" ("id" TEXT PRIMARY KEY, "novelId" TEXT, "content" TEXT)');
  db.prepare("INSERT INTO Chapter VALUES (?, ?, ?)").run("ch-1", "n1", text);

  const chapter = { id: "ch-1", order: 1, title: "第一章", updatedAt: new Date(date) };
  const character = { id: "char-1", novelId: "n1", name: "阿雨", updatedAt: new Date(date), prohibitionsJson: "[]" };
  let pageCall = 0;

  prismaStub.character = { findFirst: async () => character };
  prismaStub.chapter = {
    findMany: async () => [chapter],
  };
  prismaStub.$queryRaw = async (parts, ...values) => db.prepare(parts.join("?")).all(...values);
  runnerStub.runStructuredPrompt = async ({ asset }) => {
    pageCall += 1;
    // Page 1 misses the overlap finding because proving context only appears on page 2.
    if (pageCall === 1) {
      return { output: asset.outputSchema.parse({ findings: [] }) };
    }
    return {
      output: asset.outputSchema.parse({
        findings: [{
          ref: "1",
          field: "name",
          quote: "这是阿雨藏起来的密信。",
          reason: "结合后文证实为角色亲笔密信，改名需同步核对。",
        }],
      }),
    };
  };

  require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: { prisma: prismaStub } };
  require.cache[runnerPath] = { id: runnerPath, filename: runnerPath, loaded: true, exports: runnerStub };

  const loadImpact = () => {
    delete require.cache[impactIndexPath];
    delete require.cache[impactPagePath];
    delete require.cache[impactServicePath];
    return require(impactIndexPath).previewCharacterProfileImpact;
  };

  const firstPreview = loadImpact();
  const page1 = await firstPreview("n1", "char-1", { expectedCharacterUpdatedAt: date, patch: { name: "小雨" } });
  assert.equal(page1.scannedChapters, 1);
  assert.equal(page1.findings.length, 0);
  assert.ok(page1.nextCursor);

  // Reload modules cleanly (simulating process restart) and resume with page1.nextCursor
  const restartedPreview = loadImpact();
  const page2 = await restartedPreview("n1", "char-1", {
    expectedCharacterUpdatedAt: date,
    patch: { name: "小雨" },
    cursor: page1.nextCursor,
  });
  assert.equal(page2.scannedChapters, 0);
  assert.equal(page2.findings.length, 1);
  assert.equal(page2.findings[0].quote, "这是阿雨藏起来的密信。");
  assert.equal(page2.nextCursor, null);
});
