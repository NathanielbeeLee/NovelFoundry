const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { PrismaClient } = require("@prisma/client");
const { PrismaBetterSqlite3 } = require("@prisma/adapter-better-sqlite3");
const { createHundredChapterSqliteFixture } = require("./helpers/hundredChapterEvalFixture");

const migrationsSqliteDir = path.join(__dirname, "../src/prisma/migrations.sqlite");
const migrationsPgDir = path.join(__dirname, "../src/prisma/migrations");
const P1_4_MIGRATION = "20261225120000_novel_history_boundaries";

function installFixturePrisma(client) {
  const dbModulePath = require.resolve("../dist/db/prisma.js");
  const saved = require.cache[dbModulePath];
  const purge = (key) =>
    key.includes("/server/dist/services/state/")
    || key.includes("/server/dist/services/novel/")
    || key.includes("/server/dist/modules/novel/export/backup/")
    || key.includes("/server/dist/modules/novel/quality/")
    || key.includes("/server/dist/events/sideEffects/");
  const savedModules = new Map();
  for (const key of Object.keys(require.cache)) {
    if (purge(key)) {
      savedModules.set(key, require.cache[key]);
      delete require.cache[key];
    }
  }
  require.cache[dbModulePath] = {
    id: dbModulePath,
    filename: dbModulePath,
    loaded: true,
    exports: { prisma: client },
  };
  return () => {
    for (const key of Object.keys(require.cache)) {
      if (purge(key)) delete require.cache[key];
    }
    if (saved) require.cache[dbModulePath] = saved;
    else delete require.cache[dbModulePath];
    for (const [key, mod] of savedModules.entries()) {
      if (mod) require.cache[key] = mod;
    }
  };
}

test("P1.4 SQLite desktop migration upgrade from P0 DB + frozen v1 backup import/restore/v2 re-export", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nf-p14-upgrade-"));
  const dbFile = path.join(tempDir, "desktop-p0.sqlite");
  const prevRuntime = process.env.NOVELFOUNDRY_RUNTIME;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevDataDir = process.env.NOVELFOUNDRY_APP_DATA_DIR;
  process.env.NOVELFOUNDRY_RUNTIME = "desktop";
  process.env.DATABASE_URL = `file:${dbFile}`;
  process.env.NOVELFOUNDRY_APP_DATA_DIR = tempDir;

  let client;
  let restoreCache;
  try {
    // 1. Verify PG & SQLite migration files both exist and cover Novel.historyRevision + NovelHistoryBoundary
    const pgSql = fs.readFileSync(path.join(migrationsPgDir, P1_4_MIGRATION, "migration.sql"), "utf8");
    const sqliteSql = fs.readFileSync(path.join(migrationsSqliteDir, P1_4_MIGRATION, "migration.sql"), "utf8");
    for (const sql of [pgSql, sqliteSql]) {
      assert.match(sql, /ALTER TABLE "Novel" ADD COLUMN.*"historyRevision"/);
      assert.match(sql, /CREATE TABLE IF NOT EXISTS "NovelHistoryBoundary"/);
      assert.match(sql, /NovelHistoryBoundary_novelId_boundaryRevision_key/);
    }

    // 2. Build a real P0 SQLite database from commit d823197's schema.sqlite.prisma + all pre-P1.4 migration records
    const allMigrations = fs.readdirSync(migrationsSqliteDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    const preP14Migrations = allMigrations.filter((name) => name < P1_4_MIGRATION);
    assert.ok(preP14Migrations.length > 0);

    const p0SchemaPath = path.join(tempDir, "p0.schema.sqlite.prisma");
    const p0SchemaText = execFileSync("git", ["show", "d823197:server/src/prisma/schema.sqlite.prisma"], {
      cwd: path.resolve(__dirname, "../.."),
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    fs.writeFileSync(p0SchemaPath, p0SchemaText, "utf8");
    const p0Ddl = execFileSync(
      "pnpm",
      ["exec", "prisma", "migrate", "diff", "--from-empty", "--to-schema", p0SchemaPath, "--script"],
      {
        cwd: path.resolve(__dirname, ".."),
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      },
    );

    const rawDb = new Database(dbFile);
    try {
      rawDb.exec(p0Ddl);
      rawDb.exec(`
        CREATE TABLE "_prisma_migrations" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "checksum" TEXT NOT NULL,
          "finished_at" DATETIME,
          "migration_name" TEXT NOT NULL,
          "logs" TEXT,
          "rolled_back_at" DATETIME,
          "started_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "applied_steps_count" INTEGER NOT NULL DEFAULT 0
        );
      `);
      for (const name of preP14Migrations) {
        const sql = fs.readFileSync(path.join(migrationsSqliteDir, name, "migration.sql"), "utf8");
        const checksum = crypto.createHash("sha256").update(sql).digest("hex");
        rawDb.prepare(
          `INSERT INTO "_prisma_migrations" (id, checksum, finished_at, migration_name, started_at, applied_steps_count)
           VALUES (?, ?, ?, ?, ?, 1)`,
        ).run(crypto.randomUUID(), checksum, new Date().toISOString(), name, new Date().toISOString());
      }
      // Seed a legacy P0 novel BEFORE upgrading
      rawDb.prepare(`INSERT INTO "Novel" ("id", "title", "updatedAt") VALUES (?, ?, ?)`).run(
        "p0-existing-novel",
        "P0 存量旧书",
        new Date().toISOString(),
      );
      const colsBefore = rawDb.prepare(`PRAGMA table_info("Novel")`).all().map((c) => c.name);
      assert.equal(colsBefore.includes("historyRevision"), false, "P0 DB must not have historyRevision yet");
    } finally {
      rawDb.close();
    }

    // 3. Run desktop ensureRuntimeDatabaseReady() -> upgrades P0 -> P1.4 cleanly, idempotent on repeat
    const { ensureRuntimeDatabaseReady } = require("../dist/db/runtimeMigrations.js");
    await ensureRuntimeDatabaseReady();
    await ensureRuntimeDatabaseReady();

    const verifyRaw = new Database(dbFile, { readonly: true });
    try {
      const novelRow = verifyRaw.prepare(`SELECT "id", "title", "historyRevision" FROM "Novel" WHERE "id" = ?`).get("p0-existing-novel");
      assert.equal(novelRow.historyRevision, 0);
      const tableCheck = verifyRaw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'NovelHistoryBoundary'`).get();
      assert.ok(tableCheck, "NovelHistoryBoundary table must exist after upgrade");
      assert.deepEqual(verifyRaw.pragma("foreign_key_check"), []);
    } finally {
      verifyRaw.close();
    }

    // 4. Import REAL frozen v1 backup fixture into upgraded v2 DB, restore, and re-export as valid v2!
    client = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });
    restoreCache = installFixturePrisma(client);
    const backup = require("../dist/modules/novel/export/backup");
    const frozenV1Raw = fs.readFileSync(path.join(__dirname, "fixtures/novel-backup-v1-frozen.json"), "utf8");
    const frozenV1Obj = JSON.parse(frozenV1Raw);
    assert.equal(frozenV1Obj.formatVersion, 1);
    assert.equal("historyRevision" in frozenV1Obj.tables.Novel[0], false);

    const preview = backup.previewNovelBackup(frozenV1Raw);
    assert.equal(preview.chapterCount, 2);
    const restored = await backup.restoreNovelBackup(frozenV1Raw, {
      title: "从v1冻结备份恢复的副本",
      expectedDigest: preview.digest,
      requestId: "p14-v1-frozen-restore-0001",
    });
    const restoredNovel = await client.novel.findUnique({
      where: { id: restored.novelId },
      include: { chapters: { orderBy: { order: "asc" } }, storyStateSnapshots: true },
    });
    assert.equal(restoredNovel.historyRevision, 0);
    assert.equal(restoredNovel.chapters.length, 2);
    assert.equal(restoredNovel.chapters[1].proseLocked, true);
    assert.equal(restoredNovel.storyStateSnapshots.length, 1);

    // Re-export restored novel -> valid v2 backup that round-trips cleanly!
    const reexported = await backup.exportNovelBackup(restored.novelId);
    assert.equal(reexported.formatVersion, 2);
    assert.equal(reexported.tables.Novel[0].historyRevision, 0);
    const previewV2 = backup.previewNovelBackup(reexported);
    const roundTrip = await backup.restoreNovelBackup(reexported, {
      title: "v2二次恢复副本",
      expectedDigest: previewV2.digest,
      requestId: "p14-v2-roundtrip-restore-0002",
    });
    assert.notEqual(roundTrip.novelId, restored.novelId);
  } finally {
    await client?.$disconnect();
    restoreCache?.();
    if (prevRuntime === undefined) delete process.env.NOVELFOUNDRY_RUNTIME; else process.env.NOVELFOUNDRY_RUNTIME = prevRuntime;
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prevDbUrl;
    if (prevDataDir === undefined) delete process.env.NOVELFOUNDRY_APP_DATA_DIR; else process.env.NOVELFOUNDRY_APP_DATA_DIR = prevDataDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("P1.4 SQLite: O(1) historical isolation, interleaved multi-boundary out-of-order resolution, A->B->C/A->B->A, continuous advancement, and edit/clear/reorder/restore/undo", async () => {
  const fixture = createHundredChapterSqliteFixture();
  const restoreCache = installFixturePrisma(fixture.client);

  try {
    const { buildContentHash } = require("../dist/services/novel/artifacts/persistence.js");
    const { findLatestTrustedSnapshot } = require("../dist/services/state/infrastructure/TrustedSnapshotSelector.js");
    const { persistChapterUpdate } = require("../dist/services/novel/coreCrud/infrastructure/ChapterUpdatePersistence.js");
    const { restoreSnapshotContent } = require("../dist/services/novel/coreCrud/infrastructure/SnapshotRestorePersistence.js");
    const {
      HistoryEarlyCutoffService,
      advanceHistoryBoundariesAfterChapterSync,
      listActiveHistoryBoundaries,
    } = require("../dist/services/state/history");
    const { withPolishRevision } = require("../dist/modules/novel/quality/application/polish/PolishExecutionScope");
    const { PolishRevisionService } = require("../dist/modules/novel/quality/application/polish/PolishRevisionService");
    const { ChapterLifecycleService } = require("../dist/services/novel/runtime/lifecycle");
    const { VolumeChapterSyncService } = require("../dist/services/novel/volume/VolumeChapterSyncService.js");
    const { getRegisteredPromptAsset } = require("../dist/prompting/registry.js");

    // Verify Early-Cutoff prompt is properly registered in Prompt Registry!
    const cutoffPrompt = getRegisteredPromptAsset("state.history.early_cutoff", "v1");
    assert.ok(cutoffPrompt, "state.history.early_cutoff@v1 must be registered");
    assert.equal(cutoffPrompt.id, "state.history.early_cutoff");
    assert.equal(cutoffPrompt.mode, "structured");

    const { novelId, chapters } = await fixture.seed(buildContentHash);
    const ch14 = chapters[13];
    const ch15 = chapters[14];
    const ch20 = chapters[19];
    const ch30 = chapters[29];
    const ch60 = chapters[59];
    const ch61 = chapters[60];
    const ch65 = chapters[64];
    const ch90 = chapters[89];

    // Seed trusted snapshots at Ch 14, Ch 15, Ch 30 (already exists), Ch 60, Ch 61, Ch 65, Ch 90
    const ensureSnapshot = async (ch, summaryText) => {
      const existing = await fixture.client.storyStateSnapshot.findFirst({
        where: { novelId, sourceChapterId: ch.id },
      });
      if (existing) {
        return fixture.client.storyStateSnapshot.update({
          where: { id: existing.id },
          data: { sourceContentHash: buildContentHash(ch.content), summary: summaryText },
        });
      }
      return fixture.client.storyStateSnapshot.create({
        data: {
          novelId,
          sourceChapterId: ch.id,
          sourceContentHash: buildContentHash(ch.content),
          summary: summaryText,
        },
      });
    };
    const ensureSummary = async (ch, summaryText) => fixture.client.chapterSummary.upsert({
      where: { chapterId: ch.id },
      create: { novelId, chapterId: ch.id, summary: summaryText, sourceContentHash: buildContentHash(ch.content) },
      update: { summary: summaryText, sourceContentHash: buildContentHash(ch.content) },
    });

    await ensureSnapshot(ch14, "第14章可信基线");
    await ensureSnapshot(ch15, "第15章原始基线");
    await ensureSummary(ch15, "第15章原始摘要：林青在桥头与苏瑶分别");
    await ensureSnapshot(ch30, "第30章可信基线");
    await ensureSnapshot(ch60, "第60章原始基线");
    await ensureSummary(ch60, "第60章原始摘要：谢长风离开苍梧城");
    await ensureSnapshot(ch61, "第61章下游基线");
    await ensureSnapshot(ch65, "第65章下游基线");
    await ensureSnapshot(ch90, "第90章下游基线");

    const ch90SnapBefore = await fixture.client.storyStateSnapshot.findFirst({ where: { novelId, sourceChapterId: ch90.id } });

    // --- 1. Edit historical Ch 15 -> O(1) immediate downstream isolation (zero mutation to Ch 30/60/90 snapshots!) ---
    const ch15Updated = await persistChapterUpdate(fixture.client, novelId, ch15.id, {
      content: `${ch15.content}（仅微调景物描写，未改任何人物状态）`,
      expectedContent: ch15.content,
    });
    const novelAfter15 = await fixture.client.novel.findUnique({ where: { id: novelId } });
    assert.equal(novelAfter15.historyRevision, 1);

    const ch90SnapAfter = await fixture.client.storyStateSnapshot.findUnique({ where: { id: ch90SnapBefore.id } });
    assert.equal(ch90SnapAfter.updatedAt.getTime(), ch90SnapBefore.updatedAt.getTime(), "O(1): downstream Ch 90 snapshot row must NOT be mutated");
    assert.equal(ch90SnapAfter.sourceContentHash, ch90SnapBefore.sourceContentHash);

    // Ch 14 remains trusted before Ch 15, while Ch 30 / Ch 60 / Ch 90 are IMMEDIATELY blocked!
    const before15 = await findLatestTrustedSnapshot({ novelId, beforeChapterOrder: 15, db: fixture.client });
    assert.equal(before15?.sourceChapter?.order, 14);
    const before50WhileBlocked = await findLatestTrustedSnapshot({ novelId, beforeChapterOrder: 50, db: fixture.client });
    assert.equal(before50WhileBlocked?.sourceChapter?.order, 14, "Ch 30 must be immediately isolated by active Ch 15 boundary");
    const before95WhileBlocked = await findLatestTrustedSnapshot({ novelId, beforeChapterOrder: 95, db: fixture.client });
    assert.equal(before95WhileBlocked?.sourceChapter?.order, 14, "Ch 90 must be immediately isolated by active Ch 15 boundary");

    // --- 2. Interleaved edit at Ch 60 -> historyRevision becomes 2, creating Boundary B alongside Boundary A ---
    const ch60Updated = await persistChapterUpdate(fixture.client, novelId, ch60.id, {
      content: "第六十章重大改写：谢长风当场死于血契大堂。",
      expectedContent: ch60.content,
    });
    const novelAfter60 = await fixture.client.novel.findUnique({ where: { id: novelId } });
    assert.equal(novelAfter60.historyRevision, 2);

    const activeTwo = await listActiveHistoryBoundaries(novelId, fixture.client);
    assert.equal(activeTwo.length, 2);
    const boundaryA = activeTwo.find((b) => b.editedChapterId === ch15.id);
    const boundaryB = activeTwo.find((b) => b.editedChapterId === ch60.id);
    assert.equal(boundaryA.boundaryRevision, 1);
    assert.equal(boundaryB.boundaryRevision, 2);

    // Sync Ch 15 fresh summary & snapshot, then evaluate Boundary A -> AI judges "equivalent"
    // Even though novel.historyRevision === 2 !== boundaryA.boundaryRevision (1), Boundary A MUST resolve!
    await ensureSummary({ ...ch15, content: ch15Updated.content }, "第15章新摘要：林青在桥头与苏瑶分别（仅景物微调）");
    await ensureSnapshot({ ...ch15, content: ch15Updated.content }, "第15章新基线");

    let aiCalls = 0;
    const equivalentCutoffService = new HistoryEarlyCutoffService(async () => {
      aiCalls += 1;
      return {
        output: {
          verdict: "equivalent",
          reason: "仅景物描写微调，角色、关系、秘密与伏笔均无变化。",
          impactedDimensions: [],
          confidence: 0.96,
        },
      };
    });
    const resA = await equivalentCutoffService.evaluateBoundary({
      novelId,
      boundaryId: boundaryA.id,
      expectedAfterContentHash: buildContentHash(ch15Updated.content),
    });
    assert.equal(resA.applied, true);
    assert.equal(resA.verdict, "equivalent");
    assert.equal(resA.status, "resolved_equivalent");
    assert.equal(aiCalls, 1);

    // Ch 30 is IMMEDIATELY restored for Ch 50, while Ch 90 stays isolated by Boundary B (Ch 60)!
    const before50AfterA = await findLatestTrustedSnapshot({ novelId, beforeChapterOrder: 50, db: fixture.client });
    assert.equal(before50AfterA?.sourceChapter?.order, 30, "resolving Boundary A must restore Ch 30 trust despite newer Boundary B");
    const before95AfterA = await findLatestTrustedSnapshot({ novelId, beforeChapterOrder: 95, db: fixture.client });
    assert.equal(before95AfterA?.sourceChapter?.order, 30, "Boundary B at Ch 60 must still isolate Ch 90");

    // --- 3. Boundary B returns "changed" -> NO 100-chapter cascade; strictly continuous validatedThroughOrder advancement ---
    await ensureSummary({ ...ch60, content: ch60Updated.content }, "第60章新摘要：谢长风当场毙命");
    await ensureSnapshot({ ...ch60, content: ch60Updated.content }, "第60章新基线");
    const changedCutoffService = new HistoryEarlyCutoffService(async () => ({
      output: {
        verdict: "changed",
        reason: "核心反派谢长风在第60章改为当场毙命，直接影响后续所有章节。",
        impactedDimensions: ["character_state", "foreshadow_payoff"],
        confidence: 0.99,
      },
    }));
    const resB = await changedCutoffService.evaluateBoundary({
      novelId,
      boundaryId: boundaryB.id,
      expectedAfterContentHash: buildContentHash(ch60Updated.content),
    });
    assert.equal(resB.applied, true);
    assert.equal(resB.verdict, "changed");
    assert.equal(resB.status, "active");

    // Rebuilding Ch 65 (skipping Ch 61..64) MUST NOT advance validatedThroughOrder!
    await advanceHistoryBoundariesAfterChapterSync(fixture.client, {
      novelId,
      chapterId: ch65.id,
      chapterOrder: 65,
      contentHash: buildContentHash(ch65.content),
    });
    let boundaryBAfterSkip = await fixture.client.novelHistoryBoundary.findUnique({ where: { id: boundaryB.id } });
    assert.equal(boundaryBAfterSkip.validatedThroughOrder, 60, "non-contiguous Ch 65 rebuild must not skip stale Ch 61..64");

    // Rebuilding Ch 61 advances validatedThroughOrder cleanly from 60 -> 61!
    await advanceHistoryBoundariesAfterChapterSync(fixture.client, {
      novelId,
      chapterId: ch61.id,
      chapterOrder: 61,
      contentHash: buildContentHash(ch61.content),
    });
    boundaryBAfterSkip = await fixture.client.novelHistoryBoundary.findUnique({ where: { id: boundaryB.id } });
    assert.equal(boundaryBAfterSkip.validatedThroughOrder, 61);
    const before62 = await findLatestTrustedSnapshot({ novelId, beforeChapterOrder: 62, db: fixture.client });
    assert.equal(before62?.sourceChapter?.order, 61, "continuously validated Ch 61 must become trusted for Ch 62");
    const before95StillBlocked = await findLatestTrustedSnapshot({ novelId, beforeChapterOrder: 95, db: fixture.client });
    assert.equal(before95StillBlocked?.sourceChapter?.order, 61, "unreconciled Ch 65/90 must remain isolated");

    // --- 4. A -> B -> C supersede + A -> B -> A zero-LLM equivalent revert + stale late verdict rejection ---
    const orig20 = ch20.content;
    await ensureSummary(ch20, "第20章原始摘要A");
    const edit20B = await persistChapterUpdate(fixture.client, novelId, ch20.id, {
      content: "第20章改稿B",
      expectedContent: orig20,
    });
    const b20First = await fixture.client.novelHistoryBoundary.findFirst({
      where: { novelId, editedChapterId: ch20.id, status: "active" },
    });
    const edit20C = await persistChapterUpdate(fixture.client, novelId, ch20.id, {
      content: "第20章改稿C",
      expectedContent: edit20B.content,
    });
    const b20FirstAfter = await fixture.client.novelHistoryBoundary.findUnique({ where: { id: b20First.id } });
    assert.equal(b20FirstAfter.status, "superseded", "Edit 2 must supersede Edit 1 boundary on same chapter");
    // Stale late verdict for superseded Boundary 1 MUST be rejected
    const staleRes = await equivalentCutoffService.evaluateBoundary({
      novelId,
      boundaryId: b20First.id,
      expectedAfterContentHash: buildContentHash(edit20B.content),
    });
    assert.equal(staleRes.applied, false);

    // Revert C -> A: Boundary 3 inherits original baseline A and resolves equivalent with ZERO AI calls!
    await persistChapterUpdate(fixture.client, novelId, ch20.id, {
      content: orig20,
      expectedContent: edit20C.content,
    });
    const b20Revert = await fixture.client.novelHistoryBoundary.findFirst({
      where: { novelId, editedChapterId: ch20.id, status: "active" },
    });
    let zeroAiCount = 0;
    const zeroLlmCutoff = new HistoryEarlyCutoffService(async () => {
      zeroAiCount += 1;
      throw new Error("should not call LLM on exact hash revert");
    });
    const revertRes = await zeroLlmCutoff.evaluateBoundary({
      novelId,
      boundaryId: b20Revert.id,
      expectedAfterContentHash: buildContentHash(orig20),
    });
    assert.equal(revertRes.applied, true);
    assert.equal(revertRes.verdict, "equivalent");
    assert.equal(zeroAiCount, 0, "A -> B -> C -> A revert must resolve equivalent with 0 LLM calls");

    // --- 5. AI failure conservatively produces "uncertain" and keeps isolation ---
    const edit20Uncertain = await persistChapterUpdate(fixture.client, novelId, ch20.id, {
      content: "第20章不确定修改D",
      expectedContent: orig20,
    });
    await ensureSummary({ ...ch20, content: edit20Uncertain.content }, "第20章新摘要D");
    const b20Uncertain = await fixture.client.novelHistoryBoundary.findFirst({
      where: { novelId, editedChapterId: ch20.id, status: "active" },
    });
    const failingCutoff = new HistoryEarlyCutoffService(async () => {
      throw new Error("upstream LLM timeout");
    });
    const uncertainRes = await failingCutoff.evaluateBoundary({
      novelId,
      boundaryId: b20Uncertain.id,
      expectedAfterContentHash: buildContentHash(edit20Uncertain.content),
    });
    assert.equal(uncertainRes.applied, true);
    assert.equal(uncertainRes.verdict, "uncertain");
    assert.equal(uncertainRes.status, "active");

    // --- 6. Clear, Snapshot Restore, Volume Reorder, and Polish Undo all record/handle boundaries cleanly ---
    // Clear Ch 18 -> immediate "changed" boundary
    const ch18 = chapters[17];
    await persistChapterUpdate(fixture.client, novelId, ch18.id, {
      content: "",
      expectedContent: ch18.content,
    });
    const clearBoundary = await fixture.client.novelHistoryBoundary.findFirst({
      where: { novelId, editedChapterId: ch18.id, status: "active" },
    });
    assert.equal(clearBoundary.editReason, "chapter_cleared");
    assert.equal(clearBoundary.cutoffVerdict, "changed");

    // Snapshot restore changing Ch 12 -> records "snapshot_restore" boundary
    const ch12 = chapters[11];
    await restoreSnapshotContent(novelId, {
      chapters: [{ id: ch12.id, order: ch12.order, content: "第12章快照恢复新正文", contentProvenance: "confirmed" }],
    });
    const restoreBoundary = await fixture.client.novelHistoryBoundary.findFirst({
      where: { novelId, editedChapterId: ch12.id, status: "active" },
    });
    assert.equal(restoreBoundary.editReason, "snapshot_restore");

    // Polish on Ch 14 followed by Polish Undo -> restores Ch 14 cleanly AND auto-resolves polish_undo boundary!
    // Ensure fixture Novel.structuredOutline is valid JSON so PolishRevisionService's pre-undo verified backup passes.
    await fixture.client.novel.update({ where: { id: novelId }, data: { structuredOutline: "{}" } });
    const orig14 = ch14.content;
    const lifecycle = new ChapterLifecycleService();
    await withPolishRevision({ enabled: true, novelId, chapterId: ch14.id, jobId: "p14-polish-job" }, async () => {
      await lifecycle.saveWorkingContent({
        novelId,
        chapterId: ch14.id,
        content: "第14章润色临时稿",
        generationState: "repaired",
      });
      await lifecycle.markChapterStatus(ch14.id, "pending_review");
    });
    const polishActiveBoundary = await fixture.client.novelHistoryBoundary.findFirst({
      where: { novelId, editedChapterId: ch14.id, status: "active" },
    });
    assert.ok(polishActiveBoundary, "polishing historical Ch 14 must record an active boundary");

    const polishRev = await fixture.client.chapterPolishRevision.findFirst({ where: { novelId, chapterId: ch14.id } });
    // Provide isolated temp backup directory for undo's verified pre-undo backup
    const undoTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nf-p14-undo-"));
    const prevRuntime = process.env.NOVELFOUNDRY_RUNTIME;
    const prevDataDir = process.env.NOVELFOUNDRY_APP_DATA_DIR;
    process.env.NOVELFOUNDRY_RUNTIME = "desktop";
    process.env.NOVELFOUNDRY_APP_DATA_DIR = undoTempDir;
    try {
      const polishService = new PolishRevisionService();
      await polishService.undo(novelId, polishRev.id, polishRev.afterRawHash);
    } finally {
      if (prevRuntime === undefined) delete process.env.NOVELFOUNDRY_RUNTIME; else process.env.NOVELFOUNDRY_RUNTIME = prevRuntime;
      if (prevDataDir === undefined) delete process.env.NOVELFOUNDRY_APP_DATA_DIR; else process.env.NOVELFOUNDRY_APP_DATA_DIR = prevDataDir;
      fs.rmSync(undoTempDir, { recursive: true, force: true });
    }
    const ch14AfterUndo = await fixture.client.chapter.findUnique({ where: { id: ch14.id } });
    assert.equal(ch14AfterUndo.content, orig14);
    const activeCh14BoundariesAfterUndo = await fixture.client.novelHistoryBoundary.findMany({
      where: { novelId, editedChapterId: ch14.id, status: "active" },
    });
    assert.equal(
      activeCh14BoundariesAfterUndo.length,
      0,
      "undoing polish back to exact pre-polish baseline must auto-resolve its history boundary",
    );

    // Volume reorder on Ch 10 & Ch 11 -> records chapter_reordered boundary at order 10
    const buildVolume = (swapOrders) => ({
      id: "vol-1",
      novelId,
      sortOrder: 1,
      title: "第一卷",
      summary: "卷摘要",
      openPayoffs: [],
      chapters: chapters.map((ch) => ({
        id: `vc-${ch.id}`,
        volumeId: "vol-1",
        chapterId: ch.id,
        chapterOrder: swapOrders
          ? (ch.order === 10 ? 11 : ch.order === 11 ? 10 : ch.order)
          : ch.order,
        title: ch.title,
        summary: "章节摘要",
        payoffRefs: [],
      })),
    });
    const volumeService = new VolumeChapterSyncService({
      ensureVolumeWorkspace: async () => ({
        novelId,
        workspaceVersion: "v2",
        volumes: [buildVolume(false)],
        derivedOutline: "",
        derivedStructuredOutline: "",
        source: "volume",
        activeVersionId: null,
        readiness: { canGenerateStrategy: true, canGenerateSkeleton: true, canGenerateBeatSheet: true, canGenerateChapterList: true, canSyncChapters: true, blockingReasons: [] },
        strategyPlan: null,
        critiqueReport: null,
        beatSheets: [],
        rebalanceDecisions: [],
      }),
      ensureActiveVersionRecord: async (tx) => {
        const v = await tx.volumePlanVersion.create({
          data: { novelId, version: 1, status: "active", contentJson: "{}" },
        });
        return { versionId: v.id, version: 1 };
      },
      emitVolumeUpdated: () => {},
      syncPayoffLedger: () => {},
    });
    await volumeService.syncVolumeChaptersWithOptions(novelId, {
      volumes: [buildVolume(true)],
      preserveContent: true,
      allowIncompleteExecutionContracts: true,
    }, { emitEvent: false, syncPayoffLedger: false });
    const reorderBoundary = await fixture.client.novelHistoryBoundary.findFirst({
      where: { novelId, editReason: "chapter_reordered", status: "active" },
    });
    assert.ok(reorderBoundary, "volume chapter reorder must record chapter_reordered boundary");
    assert.equal(reorderBoundary.editedChapterOrder, 10);
    assert.equal(reorderBoundary.cutoffVerdict, "changed");
  } finally {
    restoreCache();
    await fixture.cleanup();
  }
});
