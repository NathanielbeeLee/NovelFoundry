const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { z } = require("zod");

const {
  diagnoseProviderError,
  formatProviderErrorMessage,
} = require("../dist/llm/providerErrorDiagnostics.js");
const { AppError, errorHandler } = require("../dist/middleware/errorHandler.js");
const { streamToSSE } = require("../dist/llm/streaming.js");

function createMockResponse() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.body = null;
  res.chunks = [];
  res.destroyed = false;
  res.writableEnded = false;
  res.locals = {};
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.flushHeaders = () => {};
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; res.writableEnded = true; return res; };
  res.write = (chunk) => { res.chunks.push(String(chunk)); return true; };
  res.end = () => { res.writableEnded = true; };
  return res;
}

test("U1: distinguishes 429 insufficient_quota from rate limit and formats actionable Chinese guidance", () => {
  const quotaErr = Object.assign(new Error("You exceeded your current quota"), {
    status: 429,
    code: "insufficient_quota",
  });
  const quotaDiag = diagnoseProviderError(quotaErr);
  assert.equal(quotaDiag?.statusCode, 429);
  assert.equal(quotaDiag?.category, "quota_exhausted");
  assert.match(quotaDiag?.message ?? "", /配额|余额不足/);

  const rateErr = Object.assign(new Error("Too many requests"), { status: 429 });
  const rateDiag = diagnoseProviderError(rateErr);
  assert.equal(rateDiag?.statusCode, 429);
  assert.equal(rateDiag?.category, "rate_limited");
  assert.match(rateDiag?.message ?? "", /限流/);
});

test("U1: maps upstream 401/402/timeout/context_length without intercepting internal AppError or ZodError", () => {
  const authErr = Object.assign(new Error("Incorrect API key provided"), { status: 401 });
  const authDiag = diagnoseProviderError(authErr);
  assert.equal(authDiag?.statusCode, 502);
  assert.equal(authDiag?.category, "auth_failed");
  assert.match(authDiag?.message ?? "", /鉴权失败/);

  const payErr = Object.assign(new Error("Payment required"), { status: 402 });
  assert.equal(diagnoseProviderError(payErr)?.statusCode, 402);

  const timeoutErr = Object.assign(new Error("Request timed out"), { code: "ETIMEDOUT" });
  assert.equal(diagnoseProviderError(timeoutErr)?.statusCode, 504);

  const ctxErr = Object.assign(new Error("maximum context length exceeded"), { status: 400, code: "context_length_exceeded" });
  assert.equal(diagnoseProviderError(ctxErr)?.statusCode, 400);
  assert.equal(diagnoseProviderError(ctxErr)?.category, "context_length_exceeded");

  // App-owned 401 must remain untouched
  const appAuthErr = new AppError("未登录", 401);
  assert.equal(diagnoseProviderError(appAuthErr), null);
  assert.equal(formatProviderErrorMessage(appAuthErr), "未登录");

  const parsed = z.object({ a: z.string() }).safeParse({});
  assert.equal(parsed.success, false);
  assert.equal(diagnoseProviderError(parsed.error), null);
});

test("U1: errorHandler returns localized provider status and message instead of 500 raw English", () => {
  const req = { method: "POST", originalUrl: "/api/test" };
  const res = createMockResponse();
  const err = Object.assign(new Error("provider rejected the request"), {
    status: 429,
    code: "insufficient_quota",
  });
  errorHandler(err, req, res, () => {});
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.success, false);
  assert.match(res.body.error, /配额或账户余额不足/);
  assert.doesNotMatch(res.body.error, /provider rejected/);
});

test("U1: streamToSSE localizes mid-stream provider error while keeping already streamed chunks", async () => {
  const res = createMockResponse();
  async function* failingStream() {
    yield { content: "第一段正文。" };
    throw Object.assign(new Error("provider rejected"), { status: 429, code: "insufficient_quota" });
  }
  await streamToSSE(res, failingStream());
  const combined = res.chunks.join("");
  assert.match(combined, /第一段正文。/);
  assert.match(combined, /"type":"error"/);
  assert.match(combined, /配额或账户余额不足/);
  assert.doesNotMatch(combined, /provider rejected/);
});
