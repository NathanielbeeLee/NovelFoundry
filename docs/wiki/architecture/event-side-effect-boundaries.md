# Event Side-Effect Boundaries

Domain events carry lightweight notifications. Heavy work such as chapter
projection synchronization (`chapter.projectionSync`), RAG indexing, character
synchronization, snapshot rebuilding, and state recalculation belongs to a
durable outbox (`NovelSideEffectJob`) or a dedicated application service.

Event handlers must be idempotent, observable, and safe to retry. Read
projections must not write events. Keep transport events separate from durable
workflow commands.

## Durable outbox lease and fencing rules

- **Transactional enqueue**: prose-mutating and state-invalidating writes
  supersede older pending jobs and insert the successor `NovelSideEffectJob`
  inside the same database transaction, waking `NovelSideEffectWorker` via
  post-commit `notify()`.
- **Per-claim lease tokens and active-lease fencing**: every job claim issues a
  unique `leaseOwner` token and verifies ownership on readback, periodic
  `renewLease`, `markSucceeded`, `markFailedOrDead`, `deferRetry`, and
  transaction-level commit fencing (`assertSideEffectJobLeaseInTransaction`,
  requiring `leaseExpiresAt > now`).
- **Recovery and expiry safety**: `NovelSideEffectWorker` runs periodic
  expired-lease recovery (transitioning jobs at `maxAttempts` to `"dead"`),
  renews active leases periodically, and maintains an independent lease-expiry
  timer so a stalled renewal still aborts execution before commit.
- **Zero-burn contention deferral**: transient overlap with an active inline
  projection raises `SideEffectDeferRetryError`, which defers the job without
  consuming retry budget (`attempts`) so contention cannot prematurely push a
  healthy job to `"dead"`.
- **Same-job crash reclaim**: projection checkpoints record `leaseJobId` and
  `leaseOwner`, allowing a recovered job to immediately reclaim its own expired
  running checkpoint after a process crash while TEXT-only CAS (`status`,
  `metadataJson`) prevents older or superseded workers from overwriting newer
  checkpoints.
