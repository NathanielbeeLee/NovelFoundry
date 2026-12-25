# AI Director Runtime

The director converts a confirmed book direction into durable planning and
production work. It is a checkpointed command runtime, not a chat transcript.

## Stage contract

The stage sequence is direction alignment, book framing, story macro, contract
and constraints, world, characters, volume strategy, skeleton, beat sheet,
chapter list, synchronization, chapter detail, and handoff to the chapter
runtime.

Each stage defines input, structured output, progress, persistence, approval
policy, and recovery behavior. Task projections read the runtime snapshot and
must not infer a second state source from URL parameters or stale caches.

## Commands and recovery

Continue, retry, takeover, replan, cancel, and approval actions are explicit
commands with idempotency and a lease. A read-only projection never records a
resume event. A worker restart or stale lease is handled through the task
recovery path.

A retried step represents its current execution: starting clears its previous
error and finish timestamp; success clears any previous error. Historical
`node_failed` events remain available for diagnosis. Projections must not show
an old failure as the detail of a successfully recovered step.

Quality checkpoints use the normalized repair-risk decision from both the
notice and structured pipeline payload. Explicit replanning in the payload
requires `replan_required` even if the notice is absent or still describes a
local review issue. Automatic continuation, scope approval, and skipping local
repair cannot bypass that boundary.

The only exception is the author's explicit continue from a `replan_required`
checkpoint. That run treats the replan notice that produced the checkpoint as
handled: the chapter is recorded as deferred quality debt and the range
continues. The exception is consumed by the first replan notice in the run; a
later replan in the same run pauses again. Without this, continuing from the
checkpoint re-read the same notice and paused immediately.

Automatic continuation pauses for provider failure, quota exhaustion, an
explicit replan decision, unusable output, or data and runtime safety failure.
A local chapter quality issue is repair work or quality debt and remains
non-blocking when usable content exists.

When a terminal chapter pipeline job exists, whole-book completion requires a
successful result. Saved prose alone does not prove that post-write
synchronization, quality records, and task finalization succeeded. If the final
pipeline job fails or is cancelled after saving prose, keep the prose and the
failed job reference, expose a chapter-batch recovery checkpoint, and leave the
director incomplete. A resumed run with that failed job still must not mark the
book complete.

Recovery checks cover process termination with persisted SQLite state,
expired leases, explicit application recovery, real invocation timeouts,
concurrent continue commands, and rejection of stale lease owners. Each test
process uses an independent schema fixture; these checks prove orchestration
and saved-state behavior, not the literary quality of a live full-book run.

## Ownership rules

Director routes and Creative Hub may start commands, but they do not own prose
generation, repair, timeline writes, or a second fact ledger. Chapter work is
delegated to the shared chapter runtime. The director consumes projections and
checkpoints from that runtime.

## Execution ownership and stale attempts

A command claim binds command id, worker/slot and an incrementing attempt. Worker
names alone are reusable and cannot authorize an earlier attempt. Renewal false
revokes execution authority immediately; renewal errors retain only the last
confirmed deadline. A late success cannot resurrect an expired attempt. Waiting
for a resource slot and model calls observe the authority signal. A provider that
ignores cancellation may still finish, so cancellation alone is insufficient.

`platform/db` supplies execution-scoped persistence; the director owns the lease
predicate. Each mutation or explicit transaction conditionally locks the current
command generation on the same connection before writing, holds the lock through
commit, and rolls back if authority is lost. Chapter source/hash checks still
apply independently. Do not instantiate raw clients or cache unscoped delegates
in command runtimes. Never hold a transaction across an AI request.

Scheduled director continuations register with the command scope. The executor
drains them while renewal is live; detached descendants lose write permission
when the attempt closes. Notifications run only after commit and outside the
write scope, and may write delivery logs only. Recovery compares the scanned
attempt again before requeueing; an old scan cannot reset a newer claim. Lease
loss is runtime ownership safety, not chapter quality debt or user cancellation.
Saved usable prose remains available to the rightful owner's recovery.

Startup recovery, recovery-candidate listing, manual pipeline start guards, range reconciliation, and manual pipeline resume inspect each active pipeline job's `workflowTaskId`. If the owning auto-director workflow task is `cancelled` or no longer exists, the orphaned child pipeline job is finalized as cancelled (clearing `pendingManualRecovery`) rather than returned, reused, or surfaced for recovery. Standalone pipeline jobs and jobs owned by paused, waiting, or retryable failed parent tasks remain recoverable.

## Startup recovery barrier and pipeline claim atomicity

Server startup separates core novel-production recovery (auto-director tasks and chapter pipeline jobs) from auxiliary domains (`book_analysis`, `image_generation`, `style_extraction`):

- Core recovery runs through an explicit state barrier (`idle` / `running` / `ready` / `failed`) that settles all core initializers before allowing retries, gates starting the director worker and pipeline watchdog, and rejects single or batch recovery actions if core startup initialization failed.
- Auxiliary domains initialize independently with per-domain state tracking and a frozen startup timestamp cutoff (`createdAt <= before`, `cancelRequestedAt: null`), so bounded retries never stall core director startup and never pause jobs created after boot or already pending cancellation. Server shutdown clears any pending retry timers.
- Pipeline recovery claims (`resumePipelineJob`) advance `heartbeatAt` monotonically inside a conditional `updateMany` predicate, rejecting fresh `running` jobs when no stale cutoff is supplied and guaranteeing exclusive claims across concurrent connections.
- Stale pipeline watchdogs settle only expired pending cancellations, check `finishedAt` alongside `cancelRequestedAt`, clear `pendingManualRecovery` on cancel/terminal transitions, and propagate infrastructure database errors rather than misclassifying healthy jobs as failed.

## Projection authority and paused recovery precedence

Runtime and book-automation projections treat persisted `DirectorRun`, live `DirectorRunCommand`, and `NovelWorkflowTask` state as authoritative over legacy caches:

- Legacy `DirectorRuntimeInstance` records overlay a projection only when `runId` matches, `runtime.updatedAt` is at least as recent as the run projection, the task is neither terminal nor paused for manual recovery, and no live command owns execution.
- Expired `DirectorRunCommand` leases (`leaseExpiresAt <= now`) are not treated as active running commands in runtime overlays or worker health, and cannot mask `waiting_approval`, `failed`, or `waiting_recovery` states.
- Because the director worker only leases queued commands when `task.pendingManualRecovery` is `false`, a task with `pendingManualRecovery: true` and no live leased/running command remains in `waiting_recovery` / `recovering` (`requiresUserAction: true`) even if an unleasable `queued` command row remains from before restart.

See [execution-scoped persistence](../../../server/src/platform/db/README.md).
