const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildContentHash } = require("../dist/services/novel/artifacts/domain/ChapterSourceIdentity.js");

function snapshot(id, chapterOrder, createdAt, overrides = {}) {
  const content = `正文：${id}`;
  return {
    id,
    novelId: "novel-1",
    sourceContentHash: buildContentHash(content),
    sourceChapter: chapterOrder === null ? null : { order: chapterOrder, content },
    createdAt: createdAt instanceof Date ? createdAt : new Date(createdAt * 1000),
    ...overrides,
  };
}

function matchesCursor(row, orClauses) {
  if (!Array.isArray(orClauses)) return true;
  return orClauses.some((clause) => {
    const ltOrder = clause.sourceChapter?.is?.order?.lt;
    if (typeof ltOrder === "number") {
      return row.sourceChapter && row.sourceChapter.order < ltOrder;
    }
    if (Array.isArray(clause.AND)) {
      return clause.AND.every((cond) => {
        if (cond.sourceChapter?.is?.order !== undefined) {
          return row.sourceChapter && row.sourceChapter.order === cond.sourceChapter.is.order;
        }
        if (cond.createdAt?.lt instanceof Date) {
          return row.createdAt.getTime() < cond.createdAt.lt.getTime();
        }
        if (cond.createdAt instanceof Date) {
          return row.createdAt.getTime() === cond.createdAt.getTime();
        }
        if (cond.id?.lt !== undefined) {
          return row.id < cond.id.lt;
        }
        return true;
      });
    }
    return false;
  });
}

function fixture(rows, options = {}) {
  const calls = [];
  const prisma = {
    storyStateSnapshot: {
      async findMany(query) {
        calls.push(query);
        const boundaryLt = query.where.sourceChapter?.is?.order?.lt;
        const boundaryLte = query.where.sourceChapter?.is?.order?.lte;
        return rows
          .filter((row) => row.novelId === query.where.novelId)
          .filter((row) => row.sourceChapter !== null)
          .filter((row) => boundaryLt === undefined || row.sourceChapter.order < boundaryLt)
          .filter((row) => boundaryLte === undefined || row.sourceChapter.order <= boundaryLte)
          .filter((row) => matchesCursor(row, query.where.OR))
          .sort((left, right) => (
            right.sourceChapter.order - left.sourceChapter.order
            || right.createdAt.getTime() - left.createdAt.getTime()
            || right.id.localeCompare(left.id)
          ))
          .slice(0, query.take);
      },
      ...(options.withFindUnique
        ? {
            async findUnique(query) {
              if (options.onFindUnique) {
                return options.onFindUnique(query, rows);
              }
              return rows.find((row) => row.id === query.where.id) ?? null;
            },
          }
        : {}),
    },
  };
  const stubs = {
    "services/novel/artifacts/persistence.js": { artifactPrisma: prisma, buildContentHash },
    "services/novel/novelP0Utils.js": {},
    "services/payoff/PayoffLedgerSyncService.js": {},
    "services/state/OpenConflictService.js": {},
    "services/state/stateSnapshotExtraction.js": {},
    "services/state/stateConflictDetection.js": {},
  };
  const servicePath = require.resolve("../dist/services/state/StateService.js");
  const selectorPath = require.resolve("../dist/services/state/infrastructure/TrustedSnapshotSelector.js");
  const saved = new Map([
    [servicePath, require.cache[servicePath]],
    [selectorPath, require.cache[selectorPath]],
  ]);
  try {
    for (const [relativePath, exports] of Object.entries(stubs)) {
      const resolved = require.resolve(path.join(__dirname, "../dist", relativePath));
      saved.set(resolved, require.cache[resolved]);
      require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
    }
    delete require.cache[selectorPath];
    delete require.cache[servicePath];
    const { StateService } = require(servicePath);
    return { service: new StateService(), calls };
  } finally {
    // The fast runner shares a process with other suites; leave no mock modules behind.
    for (const [resolved, previous] of saved) {
      if (previous) require.cache[resolved] = previous;
      else delete require.cache[resolved];
    }
  }
}

test("early-chapter state survives more than 50 snapshots from later chapters", async () => {
  const previous = snapshot("prior", 1, 1);
  const future = Array.from({ length: 60 }, (_, index) => snapshot(`future-${index}`, index + 3, index + 2));
  const { service, calls } = fixture([previous, ...future]);

  assert.equal((await service.getLatestSnapshotBeforeChapter("novel-1", 2))?.id, previous.id);
  assert.deepEqual(calls[0].where.sourceChapter, { is: { order: { lt: 2 } } });
  assert.deepEqual(calls[0].orderBy, [
    { sourceChapter: { order: "desc" } },
    { createdAt: "desc" },
    { id: "desc" },
  ]);
  assert.equal(calls[0].take, 50);
});

test("chapter-state boundary excludes current, future, orphaned and other-book snapshots", async () => {
  const { service } = fixture([
    snapshot("prior", 3, 1),
    snapshot("current", 4, 10),
    snapshot("future", 5, 20),
    snapshot("orphaned", null, 30),
    snapshot("other-book", 2, 40, { novelId: "novel-2" }),
  ]);

  assert.equal((await service.getLatestSnapshotBeforeChapter("novel-1", 4))?.id, "prior");
  assert.equal(await service.getLatestSnapshotBeforeChapter("novel-1", 1), null);
  assert.equal(await service.getLatestSnapshotBeforeChapter("unknown-book", 4), null);
});

test("state lookup orders by narrative chapter order first, validates source hash, and re-checks on hydration", async () => {
  const { service } = fixture([
    snapshot("nearest-chapter", 3, 1),
    snapshot("late-backfill-earlier-chapter", 2, 999),
    snapshot("stale", 3, 3, { sourceContentHash: buildContentHash("旧正文") }),
    snapshot("legacy-unverified", 3, 4, { sourceContentHash: null }),
  ]);

  assert.equal((await service.getLatestSnapshotBeforeChapter("novel-1", 4))?.id, "nearest-chapter");
  const staleOnly = fixture([snapshot("stale-only", 1, 1, { sourceContentHash: "outdated" })]);
  assert.equal(await staleOnly.service.getLatestSnapshotBeforeChapter("novel-1", 2), null);

  // Concurrent edit between lightweight scan and full hydration must fall back to earlier valid snapshot.
  const rows = [
    snapshot("chap-5", 5, 5),
    snapshot("chap-4", 4, 4),
  ];
  const racing = fixture(rows, {
    withFindUnique: true,
    onFindUnique(query, allRows) {
      const target = allRows.find((item) => item.id === query.where.id);
      if (target?.id === "chap-5") {
        return { ...target, sourceChapter: { ...target.sourceChapter, content: "并发刚被作者改写" } };
      }
      return target ?? null;
    },
  });
  assert.equal((await racing.service.getLatestSnapshotBeforeChapter("novel-1", 6))?.id, "chap-4");
});
