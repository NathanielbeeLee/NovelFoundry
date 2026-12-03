const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { PrismaClient } = require("@prisma/client");
const { PrismaBetterSqlite3 } = require("@prisma/adapter-better-sqlite3");

test("an author lock defeats in-flight prose writes and snapshot restores on a migrated SQLite book", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "novelfoundry-prose-lock-"));
  const file = path.join(dir, "fixture.sqlite");
  const cwd = path.join(__dirname, "..");
  const adapter = () => new PrismaBetterSqlite3({ url: `file:${file}` });
  const author = new PrismaClient({ adapter: adapter() });
  const worker = new PrismaClient({ adapter: adapter() });
  try {
    const ddl = execFileSync("pnpm", ["exec", "prisma", "migrate", "diff", "--from-empty", "--to-schema", "src/prisma/schema.sqlite.prisma", "--script"], { cwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    const sqlite = new Database(file);
    try {
      const legacyDDL = ddl.split("\n").filter((line) => !line.includes('"proseLocked" BOOLEAN')).join("\n");
      assert.notEqual(legacyDDL, ddl);
      sqlite.exec(legacyDDL);
      sqlite.exec(`INSERT INTO Novel (id,title,updatedAt) VALUES ('n','Locked book',CURRENT_TIMESTAMP);
        INSERT INTO Chapter (id,title,content,"order",novelId,updatedAt,chapterStatus) VALUES
        ('c','Written','saved',1,'n',CURRENT_TIMESTAMP,'generating'),
        ('b','Neighbor','old',2,'n',CURRENT_TIMESTAMP,'pending_review');`);
      sqlite.exec(fs.readFileSync(path.join(cwd, "src/prisma/migrations.sqlite/20261129100000_chapter_prose_lock/migration.sql"), "utf8"));
    } finally { sqlite.close(); }
    const db = require.resolve("../dist/db/prisma.js");
    require.cache[db] = { id: db, filename: db, loaded: true, exports: { prisma: worker } };
    const { ChapterProseLockedError, assertChapterProseUnlocked, restoreSnapshotContent } = require("../dist/services/novel/coreCrud");
    const { persistChapterUpdate } = require("../dist/services/novel/coreCrud/infrastructure/ChapterUpdatePersistence");
    const { ChapterLifecycleService } = require("../dist/services/novel/runtime/lifecycle");
    const lifecycle = new ChapterLifecycleService();
    const update = (patch) => persistChapterUpdate(author, "n", "c", patch);

    // The generator reads before the author locks, then delivers its result afterwards.
    await assertChapterProseUnlocked("n", "c");
    assert.equal((await worker.chapter.findUnique({ where: { id: "c" } })).proseLocked, false);
    await assert.rejects(update({ proseLocked: true, expectedContent: "outdated" }), { statusCode: 409 });
    const locked = await update({ proseLocked: true, expectedContent: "saved" });
    assert.equal(locked.chapterStatus, "pending_review");
    await assert.rejects(lifecycle.saveWorkingContent({ novelId: "n", chapterId: "c", content: "late result", generationState: "repaired" }), ChapterProseLockedError);
    await assert.rejects(lifecycle.markGenerationState("c", "approved"), ChapterProseLockedError);
    await assert.rejects(update({ content: "manual change", expectedContent: "saved" }), ChapterProseLockedError);
    assert.equal((await update({ title: "New title" })).proseLocked, true);
    await assert.rejects(restoreSnapshotContent("n", { outline: "changed", chapters: [
      { id: "b", content: "neighbor changed" }, { id: "c", content: "overwrite" },
    ] }), ChapterProseLockedError);
    assert.equal((await author.chapter.findUnique({ where: { id: "b" } })).content, "old");
    assert.equal((await author.novel.findUnique({ where: { id: "n" } })).outline, null);
    assert.equal((await author.chapter.findUnique({ where: { id: "c" } })).content, "saved");
    const unlocked = await update({ proseLocked: false, expectedContent: "saved" });
    assert.equal(unlocked.proseLocked, false);
    await lifecycle.saveWorkingContent({ novelId: "n", chapterId: "c", content: "allowed", generationState: "drafted" });
    assert.equal((await author.chapter.findUnique({ where: { id: "c" } })).content, "allowed");
  } finally {
    await Promise.all([author.$disconnect(), worker.$disconnect()]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
