const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const serverRoot = path.resolve(__dirname, "..");
const testsRoot = path.join(serverRoot, "tests");

const integrationTests = new Set([
  "directorTaskFactInspection.test.js",
  "directorWorkflowStepModules.test.js",
  "novelDirectorPipelineRuntime.test.js",
  "novelDirectorRetry.test.js",
  "novelWorkflowRuntime.test.js",
  "p0bRealPrismaChain.test.js",
  "prompting-governance.test.js",
  "prompting.test.js",
  "promptWorkbench.test.js",
  "ragCompatibilityBootstrap.test.js",
  "runtimeMigrations.test.js",
  // These suites replace the Prisma module for isolated fixtures and need process isolation.
  "manualAuditPersistence.test.js",
  "providerDiscovery.test.js",
  "knowledgeResearch.test.js",
  "novelBackupPortability.test.js",
  "polishHistory.test.js",
  "novelPortabilitySqlite.integration.test.js",
  "chapterProseLockSqlite.integration.test.js",
  "p0ArchitectureHardeningSqlite.integration.test.js",
]);

function listTestFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        return listTestFiles(fullPath);
      }
      return entry.isFile() && entry.name.endsWith(".test.js") ? [fullPath] : [];
    })
    .sort((left, right) => left.localeCompare(right));
}

function selectTestFiles(mode) {
  const allFiles = listTestFiles(testsRoot);
  if (mode === "integration") {
    return allFiles.filter((file) => integrationTests.has(path.basename(file)));
  }
  if (mode === "fast") {
    return allFiles.filter((file) => !integrationTests.has(path.basename(file)));
  }
  if (mode === "all") {
    return allFiles;
  }
  throw new Error(`Unknown test mode: ${mode}`);
}

const mode = process.argv[2] ?? "fast";
const files = selectTestFiles(mode);

if (files.length === 0) {
  console.error(`No tests selected for mode ${mode}.`);
  process.exit(1);
}

// Tests never open the developer database. Build an empty schema-only SQLite
// file in project scratch space from the current Prisma schema, so suites that
// reach Prisma neither write into dev.db nor fail on its migration state.
function createScratchDatabase() {
  const scratchRoot = path.join(path.dirname(serverRoot), ".tmp", "server-tests");
  fs.mkdirSync(scratchRoot, { recursive: true });
  const outputRoot = fs.mkdtempSync(path.join(scratchRoot, "run-"));
  const databasePath = path.join(outputRoot, "schema.db");
  const sqlPath = path.join(outputRoot, "schema.sql");
  // Diff two datamodels, never a configured datasource.
  const schema = spawnSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", [
    "exec", "prisma", "migrate", "diff", "--from-empty", "--to-schema",
    path.join(serverRoot, "src/prisma/schema.sqlite.prisma"), "--script", "--output", sqlPath,
  ], {
    cwd: serverRoot,
    env: { ...process.env, DATABASE_URL: "file:" + databasePath, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
    encoding: "utf8",
  });
  if (schema.error || schema.status !== 0) {
    throw schema.error ?? new Error(schema.stderr || schema.stdout || "Could not generate the test database schema.");
  }
  const Database = require("better-sqlite3");
  const database = new Database(databasePath);
  try {
    database.exec(fs.readFileSync(sqlPath, "utf8"));
  } finally {
    database.close();
  }
  return { outputRoot, databasePath };
}

const scratch = createScratchDatabase();

// Every mode runs each test file in its own process. Several suites replace
// modules in require.cache (Prisma, prompt runner, services) for offline
// fixtures; loading all files into one process let those replacements leak
// into unrelated suites and hid real regressions behind hundreds of failures.
const result = spawnSync(process.execPath, ["--test", ...files], {
  cwd: serverRoot,
  stdio: "inherit",
  env: {
    ...process.env,
    DATABASE_URL: "file:" + scratch.databasePath,
    PRISMA_HIDE_UPDATE_MESSAGE: "1",
  },
});

process.exit(result.status ?? 1);
