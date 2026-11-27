const test = require("node:test");
const assert = require("node:assert/strict");
const { createContextBlock, summarizeContextBlock } = require("../dist/prompting/core/contextBudget.js");

test("context summarization keeps the opening and ending lines", () => {
  const block = createContextBlock({ id: "history", group: "history", priority: 1, content: `${"开头事实。".repeat(20)}\n${"中间细节。".repeat(20)}\n${"结尾钩子。".repeat(20)}` });
  const result = summarizeContextBlock(block, 20);
  assert.ok(result);
  assert.match(result.content, /开头事实/);
  assert.match(result.content, /结尾钩子/);
  assert.match(result.content, /middle omitted/);
});
