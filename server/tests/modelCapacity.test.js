const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveModelCapacity, capOutputTokens, resolveInputBudget } = require("../dist/llm/modelCapacity.js");

test("model capacity caps known model output and reserves input space", () => {
  const capacity = resolveModelCapacity("openai", "gpt-4o", "https://api.openai.com/v1");
  assert.equal(capacity.confidence, "official");
  assert.equal(capOutputTokens(32_000, capacity), 16_384);
  assert.equal(resolveInputBudget(capacity, 16_384), 100_454);
});

test("unknown model capacity stays conservative and does not invent a window", () => {
  const capacity = resolveModelCapacity("custom", "proxy-model", "https://gateway.invalid/v1");
  assert.equal(capacity.contextTokens, null);
  assert.equal(capOutputTokens(8_000, capacity), 8_000);
  assert.equal(resolveInputBudget(capacity, 8_000), null);
});

test("the factory applies official output limits only to the resolved provider endpoint", async (t) => {
  const factory = require("../dist/llm/factory.js");
  factory.setProviderSecretCache("openai", { key: "fixture", baseURL: "https://gateway.invalid/v1" });
  t.after(() => factory.setProviderSecretCache("openai", null));
  const request = { model: "gpt-4o", maxTokens: 32000 };

  const gateway = await factory.resolveLLMClientOptions("openai", request);
  assert.equal(gateway.maxTokens, 32000);
  assert.equal(gateway.modelCapacity.contextTokens, null);

  const direct = await factory.resolveLLMClientOptions("openai", {
    ...request, baseURL: "https://API.OPENAI.COM:443/v1/",
  });
  assert.equal(direct.maxTokens, 16384);
  assert.equal(direct.modelCapacity.confidence, "official");

  for (const baseURL of [
    "https://api.openai.com.gateway.invalid/v1",
    "https://api.openai.com/another-deployment",
    "https://api.openai.com/v1?deployment=custom",
  ]) {
    const resolved = await factory.resolveLLMClientOptions("openai", { ...request, baseURL });
    assert.equal(resolved.maxTokens, 32000);
    assert.equal(resolved.modelCapacity.confidence, "conservative");
  }
});
