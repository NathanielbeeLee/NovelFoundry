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
