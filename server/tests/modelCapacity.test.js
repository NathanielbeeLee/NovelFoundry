const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveModelCapacity, capOutputTokens, resolveInputBudget } = require("../dist/llm/modelCapacity.js");

test("model capacity caps known model output and reserves input space", () => {
  const capacity = resolveModelCapacity("openai", "gpt-4o");
  assert.equal(capacity.confidence, "official");
  assert.equal(capOutputTokens(32_000, capacity), 16_384);
  assert.equal(resolveInputBudget(capacity, 16_384), 100_454);
});

test("unknown model capacity stays conservative and does not invent a window", () => {
  const capacity = resolveModelCapacity("custom", "proxy-model");
  assert.equal(capacity.contextTokens, null);
  assert.equal(capOutputTokens(8_000, capacity), 8_000);
  assert.equal(resolveInputBudget(capacity, 8_000), null);
});
