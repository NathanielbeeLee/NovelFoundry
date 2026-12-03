const test = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");

// Run the production substring SQL in SQLite. Metadata and the model stay local to each test.
const prisma = {};
const runner = {};
for (const [moduleName, exports] of [["../dist/db/prisma.js", { prisma }], ["../dist/prompting/core/promptRunner.js", runner]]) {
  const file = require.resolve(moduleName);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
const { previewCharacterProfileImpact } = require("../dist/services/novel/characterProfile/impact");
const { profileImpactPrompt } = require("../dist/prompting/prompts/character/profileImpact.prompts.js");
const date = "2026-11-29T00:10:20.000Z";
const request = { expectedCharacterUpdatedAt: date, patch: { name: "小雨" } };
const ref = (quote) => ({ field: "name", ref: "1", reason: "角色改名后需核对署名。", quote });

function fixture(t, texts) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec('CREATE TABLE "Chapter" ("id" TEXT PRIMARY KEY, "novelId" TEXT, "content" TEXT)');
  const chapters = texts.map((text, i) => {
    const chapter = { id: String(i + 1), order: 1 + Math.floor(i / 2), title: `章节${i + 1}`, updatedAt: new Date(date) };
    db.prepare("INSERT INTO Chapter VALUES (?, ?, ?)").run(chapter.id, "novel", text);
    return chapter;
  });
  const character = { id: "char", novelId: "novel", name: "阿雨", updatedAt: new Date(date), prohibitionsJson: "[]" };
  const state = { calls: 0, queries: [], evaluate: () => [], character, chapters };
  prisma.character = { findFirst: async ({ where }) => where.id === "char" && where.novelId === "novel" ? character : null };
  prisma.chapter = { findMany: async (query) => {
    state.queries.push(query);
    if (query.where.id) return chapters.filter((row) => query.where.id.in.includes(row.id));
    assert.equal(query.take, 5);
    assert.equal(query.select.content, undefined);
    assert.deepEqual(query.orderBy, [{ order: "asc" }, { id: "asc" }]);
    assert.equal(query.where.novelId, "novel");
    const boundary = query.where.AND[1]?.OR[1];
    return chapters.filter((row) => !boundary || row.order > boundary.order || (row.order === boundary.order && row.id >= boundary.id.gte)).slice(0, query.take);
  } };
  prisma.$queryRaw = async (parts, ...values) => db.prepare(parts.join("?")).all(...values);
  runner.runStructuredPrompt = async ({ asset, promptInput }) => {
    assert.equal(asset, profileImpactPrompt);
    state.calls++;
    return { output: asset.outputSchema.parse({ findings: state.evaluate(promptInput) }) };
  };
  return state;
}

test("rename preview selects old and new names plus stable character ID; quotes use raw CRLF and UTF-16 coordinates", async (t) => {
  const text = "👩‍🚀抵达。\r\n来信署名阿雨。";
  const f = fixture(t, [text]);
  f.evaluate = (input) => {
    assert.deepEqual(input.changes, [{ field: "name", before: "阿雨", after: "小雨" }]);
    return [ref("来信署名阿雨。")];
  };
  const result = await previewCharacterProfileImpact("novel", "char", request);
  assert.deepEqual(f.queries[0].where.AND[0].OR, [
    { characterTimelines: { some: { characterId: "char" } } },
    { content: { contains: "阿雨" } }, { content: { contains: "小雨" } },
  ]);
  const finding = result.findings[0];
  assert.equal(text.slice(finding.from, finding.to), finding.quote);
  assert.equal(finding.chapterUpdatedAt, date);
  assert.equal(result.scannedChapters, 1);
  assert.equal(result.nextCursor, null);
});

test("long chapters keep bounded SQL slices, overlap and exact coordinates across emoji at a page edge", async (t) => {
  const text = "👩".repeat(3980) + "这是阿雨写下的一封信。" + "陌".repeat(22) + "全新的末尾。";
  const f = fixture(t, [text]);
  f.evaluate = ({ passages }) => {
    assert.ok(Array.from(passages[0].text).length <= 4000);
    return [ref("这是阿雨写下的一封信。"), ...(passages[0].text.includes("全新的末尾。") ? [ref("全新的末尾。")] : [])];
  };
  const first = await previewCharacterProfileImpact("novel", "char", request);
  assert.equal(first.findings.length, 1);
  assert.ok(first.nextCursor);
  const last = await previewCharacterProfileImpact("novel", "char", { ...request, cursor: first.nextCursor });
  assert.equal(last.findings.length, 1);
  assert.equal(text.slice(last.findings[0].from, last.findings[0].to), "全新的末尾。");
  assert.equal(last.nextCursor, null);
  await assert.rejects(previewCharacterProfileImpact("novel", "char", { ...request, patch: { name: "阿七" }, cursor: first.nextCursor }), { statusCode: 409 });
  await assert.rejects(previewCharacterProfileImpact("novel", "char", { ...request, cursor: first.nextCursor + "x" }), { statusCode: 409 });
  f.chapters[0].updatedAt = new Date("2026-11-29T00:50:00Z");
  await assert.rejects(previewCharacterProfileImpact("novel", "char", { ...request, cursor: first.nextCursor }), { statusCode: 409 });
});

test("same-order chapters resume by ID; empty pages, no-op edits and stale profiles avoid invoking the model", async (t) => {
  const f = fixture(t, ["阿雨", "阿雨", "阿雨", "阿雨", "阿雨", "阿雨"]);
  const first = await previewCharacterProfileImpact("novel", "char", request);
  assert.equal(first.scannedChapters, 4);
  const last = await previewCharacterProfileImpact("novel", "char", { ...request, cursor: first.nextCursor });
  assert.equal(last.scannedChapters, 2);
  assert.equal(last.nextCursor, null);
  f.chapters.length = 0;
  assert.deepEqual((await previewCharacterProfileImpact("novel", "char", request)).findings, []);
  await previewCharacterProfileImpact("novel", "char", { ...request, patch: { name: "阿雨" } });
  await assert.rejects(previewCharacterProfileImpact("novel", "char", { ...request, expectedCharacterUpdatedAt: "2025-01-01T00:00:00Z" }), { statusCode: 409 });
  await assert.rejects(previewCharacterProfileImpact("other", "char", request), { statusCode: 404 });
  assert.equal(f.calls, 2);
});

test("fabricated, ambiguous and unrelated field evidence fail closed; chapter edits during review invalidate the result", async (t) => {
  const f = fixture(t, ["阿雨，阿雨。"]);
  for (const finding of [ref("未见于原文"), ref("阿雨"), { ...ref("阿雨。"), ref: "999" }, { ...ref("阿雨。"), field: "appearance" }]) {
    f.evaluate = () => [finding];
    await assert.rejects(previewCharacterProfileImpact("novel", "char", request), { statusCode: 422 });
  }
  f.evaluate = () => {
    f.chapters[0] = { ...f.chapters[0], updatedAt: new Date("2026-11-29T01:00:00Z") };
    return [ref("阿雨。")];
  };
  await assert.rejects(previewCharacterProfileImpact("novel", "char", request), { statusCode: 409 });
});
