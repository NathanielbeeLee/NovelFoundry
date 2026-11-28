const test = require("node:test");
const assert = require("node:assert/strict");

const { buildChapterSummaryInput, buildChapterSummaryFields } = require("../dist/services/novel/NovelChapterSummaryService.js");

test("long chapter summary input keeps both the opening and ending", () => {
  const input = buildChapterSummaryInput(`${"开局线索。".repeat(1500)}结尾钩子：门后的灯亮了。`, 7000);

  assert.ok(input.startsWith("开局线索。"));
  assert.match(input, /\[中间正文省略，以下为本章结尾\]/);
  assert.ok(input.endsWith("结尾钩子：门后的灯亮了。"));
  assert.ok(input.length < 7100);
});

test("short chapter summary input remains unchanged after trimming", () => {
  assert.equal(buildChapterSummaryInput("  一段短正文。  "), "一段短正文。");
});

test("structured AI facts are the primary summary fields", () => {
  const fields = buildChapterSummaryFields([
    { text: "主角完成交易并拿到钥匙", category: "completed" },
    { text: "主角决定不再相信同伴", category: "state_changed" },
  ], "世界规则。她离开房间。");

  assert.equal(fields.keyEvents, "主角完成交易并拿到钥匙");
  assert.equal(fields.characterStates, "主角决定不再相信同伴");
});

test("an unwritten chapter cannot turn a plan into a summary or start a projection write", async (t) => {
  const { prisma } = require("../dist/db/prisma.js");
  const { NovelChapterSummaryService } = require("../dist/services/novel/NovelChapterSummaryService.js");
  const transaction = prisma.$transaction;
  const chapter = prisma.chapter;
  t.after(() => { prisma.$transaction = transaction; prisma.chapter = chapter; });
  const write = t.mock.fn(async () => { throw Error("unexpected write"); });
  prisma.$transaction = write;
  let content;
  prisma.chapter = { findFirst: async () => ({ content, expectation: "明天交出钥匙。" }) };
  for (content of [null, "", "  \n　"]) {
    await assert.rejects(new NovelChapterSummaryService().generateChapterSummary("book", "chapter"),
      (error) => error.statusCode === 400 && error.message.includes("正文"));
  }
  assert.equal(write.mock.callCount(), 0);
});

test("only earlier summaries bound to current nonblank prose enter planning and production", async (t) => {
  const { prisma } = require("../dist/db/prisma.js");
  const { readRecentChapterSummaries } = require("../dist/services/novel/artifacts/persistence.js");
  const { buildContentHash } = require("../dist/services/novel/artifacts/sourcePolicy.js");
  const rows = [
    { chapter: { content: "  " }, summary: "计划", sourceContentHash: buildContentHash("") },
    { chapter: { content: "新正文" }, summary: "旧事", sourceContentHash: buildContentHash("旧正文") },
    { chapter: { content: "新正文" }, summary: "已失效", sourceContentHash: null },
    { chapter: { content: " 新正文  " }, summary: "经核对的往事", sourceContentHash: buildContentHash("新正文") },
  ];
  const chapterSummary = prisma.chapterSummary;
  t.after(() => { prisma.chapterSummary = chapterSummary; });
  prisma.chapterSummary = { findMany: async (query) => {
    assert.deepEqual(query.where.chapter.order, { lt: 5 });
    assert.deepEqual(query.where.sourceContentHash, { not: buildContentHash("") });
    assert.equal(query.take, 4);
    return rows;
  } };
  assert.deepEqual(await readRecentChapterSummaries("book", 5, 4), [rows[3]]);
});
