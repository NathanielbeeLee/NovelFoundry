# Testing Foundations

The main business tests live under `server/tests/` and use Node `node:test` with `node:assert/strict`. The default test command builds shared and server packages before running the fast group.

## Commands

```bash
pnpm test
pnpm --filter @novelfoundry/server test
pnpm --filter @novelfoundry/server test:integration
pnpm test:all
pnpm test:client
```

Use focused tests for runtime, prompt, schema, recovery, and cross-module changes. The repository typecheck, lint, schema parity, and docs manifest checks are complementary gates.

Tests should use deterministic fixtures and must not depend on real model calls or private novels. Destructive database checks require the same backup and restore safeguards as development operations.

## Process isolation

`server/scripts/run-tests.cjs` runs every test file in its own process in all
modes, including the fast group. Many suites install offline fixtures by
replacing modules in `require.cache` (Prisma, the prompt runner, services);
in a shared process those replacements leak into later files, so a broken
fixture in one file appears as failures elsewhere and real regressions get lost
among them. Do not reintroduce in-process loading of the whole suite. A suite
that replaces modules must stub every export the code under test uses at load
time; a stub that no longer matches the module fails that file, not others.

## Disposable SQLite setup

`run-tests.cjs` builds an empty schema-only SQLite file under
`.tmp/server-tests/` from `schema.sqlite.prisma` for every run and passes it as
`DATABASE_URL`. Suites that reach Prisma never open the developer `dev.db` and
do not depend on its migration state or data. A test that needs data seeds it
itself; one that relies on a setting being enabled sets it explicitly.

Initialize a new temporary SQLite file before applying a Prisma schema. The
schema engine can fail without a useful diagnostic when the target file does
not exist. An empty SQLite file with `user_version = 0` provides a stable
fixture; apply the schema only to that test-owned path. Never replace a real
database to make a test or first-run setup pass. The development preparation
script likewise initializes only missing files and leaves existing ones alone.

## Director recovery regression

Run the opt-in recovery fixtures with:

```bash
pnpm --filter @novelfoundry/server test:director-recovery
```

The runner derives SQL from the checked-in SQLite datamodel, creates a fresh
schema under `.tmp/director-recovery/`, and gives each test process its own copy.
Network calls are disabled. Logs and scenario reports stay in that ignored
directory for inspection. No existing application database is used or reset.

The fixtures cover worker termination and restart, application recovery gates,
duplicate continuation, lease ownership, invocation timeout, saved prose, and
retry projections. The ordinary test group skips these process fixtures unless
their explicit schema environment is supplied. After shared and server outputs
are built for the current source, the runner can be invoked directly with
`node server/scripts/run-director-recovery-tests.cjs` to reuse that compilation.
