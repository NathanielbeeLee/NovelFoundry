# Chapter Production Chain

The chapter production chain is the single implementation for manual chapter
runs, batch generation, director continuation, review, repair, and state
feedback.

## Stages

1. Assemble scoped context from the book contract, task, world, characters,
   retrieval, style, timeline, and local state.
2. Generate a draft through the registered writer prompt.
3. Review the draft against the task and continuity contract.
4. Apply safe repair or record quality debt when the text remains usable.
5. Finalize the chapter timeline from the final text.
6. Synchronize facts, character resources, payoffs, and retrieval assets from a
   stable snapshot.
7. Expose the next chapter or recovery action.

## Invariants

- All text-changing paths converge on `ChapterRuntimeCoordinator`.
- Timeline finalization follows final prose and precedes continuation.
- Pending character or asset proposals are not treated as established facts.
- A repair failure does not discard usable prose.
- A read path does not write runtime events.
- The chain may pause for explicit replan, unusable output, or data/runtime
  safety failure. Local quality debt does not automatically stop the book.

## Repair failure boundary

Once usable prose is saved, a review or repair invocation may fail to produce
an accepted result. Structured-output failures, repair-call timeouts, and
non-cancelled stream interruptions remain local repair work. Both patch repair
and whole-chapter repair preserve the original draft, consume the local repair
attempt, and finalize visible quality debt rather than treating that chapter as
accepted or demanding a global replan. Unconfirmed partial rewrites do not
replace the saved draft.

`ChapterRepairFailurePolicy` classifies only known AI invocation failures.
Cancellation, unknown exceptions, context-assembly failures, and persistence
or integrity failures propagate through the normal runtime recovery path.
Keep the recoverable catch around the model invocation; do not extend it over
database writes or final artifact synchronization. An unavailable acceptance
assessment is a warning, while a cancelled assessment writes no fallback report.

## Score availability and request limits

An unavailable automatic acceptance judgment has a null score and an explicit
availability/reason. It is neither a passing nor a failing literary grade.
Rule-derived estimates and zero are not substitutes for a missing AI score.
Persisted audit reports and runtime projections retain this distinction; legacy
reports marked with an unavailable acceptance gate must not regain a numeric
grade merely because an older payload contains one. Legacy scores without
availability evidence remain explicitly of unknown provenance.

A secondary prose-check failure leaves a valid narrative judgment intact and
adds a local warning. Missing acceptance judgment preserves usable prose and
finalizes quality debt. Score thresholds do not fabricate acceptance or force a
global replan when no score exists.

One chapter execution shares an eight-request allowance across automatic
acceptance, local prose repair and recheck. Actual network attempts count,
including transport retries, structured strategies, JSON repair, semantic
correction and model fallback. Initial writing, continuation, timeline
finalization and artifact synchronization remain outside this review allowance.
A cache hit consumes no requests. Exhaustion stops additional review requests
and records local debt with usable prose; it cannot turn a local issue into a
book-level stop.

This allowance is invocation-local. Explicit retry, resume or restart starts a
new allowance; existing outer retry limits own re-entry. It is not a persisted
cross-run spending cap. See the
[request-budget owner](../../../server/src/llm/requestBudget/README.md).

## Acceptance reuse

An acceptance result belongs to the exact prepared review, not just the chapter
text. Changes to the book or chapter title, target length, selected obligations
and context, prompt contract, effective model defaults, endpoint, protocol,
reasoning, or supported fallback and repair configuration invalidate reuse.
The cache key is computed from the same preparation consumed by invocation.

Pending requests share a promise that includes persistent lookup and result
storage. Completed results have a separate bounded cache; pending work cannot
be evicted by it. An unavailable assessment is still local quality guidance and
is never cached as successful AI acceptance, so later review can try again.

Persistent reuse checks the complete digest and result contract. Version 2
identities are isolated from older checkpoints without deleting chapter data.
Missing, corrupt, or unverifiable cache records cause a fresh assessment. Cache
read/write failures do not stop chapter production; audit/data failures retain
their existing recovery boundary. The owned
[acceptance module](../../../server/src/services/novel/runtime/acceptance/README.md)
defines the result-policy revision and custom-assessor contract.

Regression checks use injected AI failures and disposable SQLite schemas.
They verify retention, retry consumption, debt finalization, and interruption
boundaries without using a writer's database or a live model provider.

## State feedback context and output allowance

Previous-state lookup across `StateService`, `CanonicalStateService`, and
`PayoffLedgerSyncService` shares `TrustedSnapshotSelector` (`sourceChapter.order DESC, createdAt DESC, id DESC`). It paginates lightweight source-chapter metadata with a composite keyset cursor inside a consistent read transaction (`Serializable`, reusing an active source transaction when nested), then hydrates the full snapshot and re-verifies nonblank prose, `sourceContentHash`, `updatedAt`, and chapter-order bounds. Current or future chapters, late backfills of earlier chapters, and runs of 50+ stale snapshots cannot crowd out or regress earlier eligible state.

When writing, planning, or auditing an earlier chapter while later chapters already contain nonblank prose (checked via composite `(order, id)` pagination so runs of whitespace-only chapters or duplicate chapter orders do not misclassify history):

- `CanonicalStateService`, `GenerationContextAssembler`, `CharacterDynamicsQueryService`, `chapterLayeredContextCharacters`, and `chapterPlanGenerator` do not fall back to mutable whole-book `Character.currentState`/`currentGoal`, and filter character candidates, faction tracks, relation stages (selecting the latest stage per pair using live `Chapter.order`), audit reports, and creative decisions to chapters strictly before the target chapter.
- `PayoffLedgerSyncService` and `CanonicalStateService` project persisted payoffs through `projectPayoffRowsForChapterOrder`: items introduced after the boundary are excluded, items legitimately paid off before the boundary keep `paid_off` even if touched again later, and items touched or resolved in future chapters scrub future `summary`, `statusReason`, `evidenceJson`, `sourceRefsJson`, and `riskSignalsJson`. HTTP `GET /api/novels/:id/payoff-ledger` parses `chapterOrder` numerically via Zod and displays inclusive-of-current-chapter state (`includeCurrentChapter: true`), while pre-chapter writing/planning views stay strictly `< chapterOrder`.
- Pending character-state proposals remain advisory (`pendingReviewFields`) and never overwrite confirmed `characterHardFacts`.

### Read-side historical state folding, tombstones, and temporal resource projection

Reading story state before a target chapter (`CanonicalStateService.getSnapshot`, `StateService.getFoldedSnapshotBeforeChapter` / `buildStateContextBlock`, and `ChapterArtifactDeltaService`) folds all trusted historical `StoryStateSnapshot` rows up to the boundary in ascending narrative order (`sourceChapter.order ASC, createdAt ASC, id ASC`) via `HistoricalStateFoldLoader` and `HistoricalStateFoldPolicy` inside a `Serializable` read transaction (respecting prose-hash freshness, nonblank prose, temporal upper bounds, and active P1.4 `NovelHistoryBoundary` rows):

- **5-way field dispositions**: folding distinguishes `unchanged`, `set`, `clear`, `unknown`, and `pending_review`. Untouched long-lived character facts, goals, relation states, reader knowledge, and open foreshadowing inherit cleanly across distant chapters without requiring every intermediate snapshot to repeat them.
- **Tombstone non-resurrection**: explicit clear/unknown markers (`__clear__`, `__unknown__`, `rawStateJson` directives, `cleared`/`invalidated`/`revoked`/`removed`/`resolved`/`transferred` information statuses, and `paid_off`/`resolved`/`failed`/`cleared` foreshadow statuses) permanently supersede earlier rows at or before that chapter so cleared ownership, resolved conflicts, or paid-off foreshadowing never resurrect from earlier snapshots. Public disclosure (`revealed`/`public` on reader scope) promotes a character-only secret out of hidden-only status.
- **Pending-review non-overwrite**: `pending_review` information, foreshadowing, and character-state entries remain advisory and never overwrite confirmed folded facts.
- **Temporal resource & extraction scoping**: `CharacterResourceLedgerService.listResources` and `buildContext` exclude items introduced after the boundary and reconstruct pre-boundary holder/status/summary from `CharacterResourceEvent` rows `<= upperBound` when an item was modified in a later chapter. `ChapterArtifactDeltaService` feeds folded state, temporally projected resources, temporally projected payoffs, and historical character rosters into `novel.chapter.artifact_delta.extract`; `chapterPlanGenerator` bounds `plotBeats` to `<= chapter.order` and isolates spoiler-laden legacy outlines when planning historical chapters while keeping prior local quality debt visible without blocking continuation.
- **Long-range payoff execution & closure loop**: overdue payoffs remain local advance obligations (`advance_payoff`) rather than triggering global `stop_for_replan`; `ContextAssemblyService` deduplicates overlapping `overdue`/`urgent`/`pending` directives by `ledgerKey` and passes full `hiddenKnowledge`. Structured `payoffPlans` (`seed`, `touch`, `pressure`, `partial_reveal`, `payoff`) flow through volume/chapter plans, `buildChapterExecutionContractHash`, host-verified reveal authorization (`payoffDirectiveAuthorization.ts`), and Stage 1 extraction (prioritizing authorized `ledgerKey`s within the 20-item cap). Stage 2 reconcile loads folded foreshadowing with `HistoryBoundaryPolicy` continuous-advance overlay (`payoffReconcileWindow.ts`), protects ambiguous same-scope title collisions, preserves UTF-16 `setup_anchor` and `user_retirement` host metadata stripped before public evidence projection, and feeds relevance-ranked distant facts and grounded setup excerpts into drafting while keeping single-POV hidden threads opaque (`[P01]` handles without leaking secret prose).

Chapter artifact extraction uses the registered prompt's output policy rather
than a separate service-level token override. The current asset allows 8000
output tokens, subject to the existing provider and structured-output limits;
JSON repair keeps the prepared invocation allowance. This is the existing prompt
policy, not a guarantee that task-route limits override registered prompt limits.

Payoff evidence in artifact extraction must carry evidence text. Parsing accepts
plain strings and common alias keys for that text, and drops an evidence item
that has none rather than copying the parent payoff summary into it. One
malformed evidence item therefore leaves that payoff with less evidence instead
of failing the whole chapter's synchronization.

## Summary evidence

A chapter summary describes saved prose. Manual summary generation requires
nonblank prose before invoking AI or writing derived records. Chapter plans stay
in the planning inputs.

Consumers of persisted summaries require nonblank current prose and a matching
source content hash. This also excludes legacy empty-chapter summaries from
writing, planning, canonical state, continuation, whole-book review and material
exports. A planning request uses only summaries of earlier chapters. Existing
summary records can remain stored for inspection while stale evidence is
excluded from generation.

## Extension rule

New routes, streams, jobs, or director commands may provide a different
transport, but they must call the existing runtime facade. Do not add a second
writer, review loop, repair helper, or timeline writer in a transport module.

## Manual prose saves and review evidence

A manual content write supplies the exact saved source text, including null and
whitespace distinctions. The database conditionally updates the chapter by novel,
chapter and source content in the same short transaction as the returned row.
Only a successful write can synchronize artifacts. Missing preconditions fail
explicitly; metadata-only clients keep their existing contract. A conflict keeps
the local draft and offers comparison or reload. Continuing with the compared
remote baseline still uses another conditional save, never a force overwrite.

For a semantic prose change, the save transaction invalidates automatic summary,
fact, timeline, pending character-candidate and local index projections while preserving authored and confirmed records.
Follow-up extraction uses the existing registered AI artifact owner and its
source-locked transaction; direct character-dynamics extraction also re-checks the current chapter content hash before committing. Candidate confirmation and merge atomically claim a `pending` row inside one transaction so stale or duplicate requests cannot create duplicate characters. Index work joins that transaction as an outbox;
late embeddings must still validate their current owner before commit and read.
Newer index revisions queue a successor behind an older running revision.

During pipeline chapter execution, `approved` is persisted only after the required final artifact synchronization settles, keeping saved prose recoverable if synchronization is interrupted. When `autoReview` is disabled, the pipeline still executes `ChapterTimelineFinalizationService` before persisting `approved`, and blocks approval if the timeline checkpoint is not written. Timeline checkpoint claiming catches only unique-constraint conflicts (propagating real database errors) and binds a per-attempt `claimToken` so an unclaimed failure or concurrent error never marks another active owner's running checkpoint as failed. Explicit author batch-polish instructions travel separately from factual audit issues rather than being injected as synthetic review defects. Canonical character attribution requires an unambiguous exact name match and rejects ID/name contradictions. Default chapter-writer ending guidance yields to explicit final-chapter or volume-closing plans instead of forcing a sequel hook.

### End-to-end AI prose CAS and stateless context assembly

All AI prose-mutating and state-approving paths share the same exact `expectedContent` compare-and-set contract as manual saves (preserving `null` versus empty-string distinctions):

- `GenerationContextAssembler` reads fresh book and chapter rows per assembly (with no cross-request in-memory `BatchContextCache`) and freezes the chapter's initial prose baseline before refreshing chapter plans, aborting with `ChapterSaveConflictError` (`409`, `CHAPTER_CONTENT_CONFLICT`) if prose drifts before writing begins.
- Streaming generation, chapter repair streams, pipeline draft/repair persistence, interrupted draft saves, manual/pipeline quality-loop assessments, and status transitions (`generating`, `reviewed`, `approved`) carry `expectedContent` CAS; a conflict keeps the author's latest prose, avoids closing open audit issues, and surfaces structured `CHAPTER_CONTENT_CONFLICT` details over both REST responses and SSE error frames.
- Saving edited prose manually atomically exits any stale `generating` status back to an editable state (`pending_review` or `pending_generation`).
- Agent chapter write tools (`save_chapter_draft`, `apply_chapter_patch`) skip approval on `dryRun`, freeze `expectedContent` at approval creation (from the dry-run baseline or database snapshot), fail closed if an approved continuation lacks that baseline, and never fall back to writing a full draft when a patch approval is rejected.

- `ChapterLifecycleService`, `ChapterUpdatePersistence`, `NovelCoreCrudService`, `SnapshotRestorePersistence`, `VolumeChapterSyncService`, and `PolishUndoStore` enqueue or supersede `chapter.projectionSync` durable outbox jobs inside the same database transaction as the prose or status change, using a unique `saveEventId` and waking `NovelSideEffectWorker` after commit.
- `VolumeChapterSyncService` protects `clearContent` and chapter `deletes` with pre-lock `expectedContent` compare-and-set (`409`, `CHAPTER_CONTENT_CONFLICT`), preventing volume synchronization from overwriting concurrent author edits while invalidating and superseding stale projections when a clear or delete succeeds.

### Transactional projection outbox, lock hierarchy, and monotonic provenance

Post-save chapter synchronization runs through the durable `chapter.projectionSync` outbox rather than fire-and-forget in-memory scheduling:

- **Global 4-tier lock hierarchy**: every multi-row transaction across chapter saves, artifact delta/payoff sync, checkpoint claiming, snapshot restore, volume sync, and batch polish acquires locks strictly in a subsequence of `Novel -> Chapter (id ASC) -> NovelSideEffectJob -> ChapterArtifactSyncCheckpoint / derived tables` to prevent PostgreSQL deadlocks.
- **Stage-independent resumable checkpoints**: `ChapterArtifactBackgroundSyncService` claims and commits Stage 1 (`artifact_delta`) and Stage 2 (`payoff_ledger_full_reconcile`) independently through `ChapterArtifactSyncCheckpointStore` with lease-gated TEXT CAS (`status`, `metadataJson`). A crash or retry during Stage 2 resumes Stage 2 directly without repeating Stage 1 AI extraction, and stale source/lease races abort cleanly without overwriting newer chapter state.
- **Payoff ledger concurrency guard**: Stage 1 payoff delta, Stage 2 full payoff reconcile, and failure fallback all acquire the `Novel` lock and validate a complete 22-field payoff-ledger version fingerprint (`PayoffLedgerConcurrentUpdateError` on concurrent modification). Stage 2 re-reads the live chapter order and upstream chapter signature before commit so late jobs cannot regress newer foreshadowing state.
- **Monotonic `debt` provenance**: `resolveProvenanceFromCheckpoints` enforces strict monotonicity across saves, book snapshots, snapshot restores, and batch-polish undo. Unfinished outbox jobs (`pending`, `running`, `failed`) and non-succeeded checkpoints may assert `"debt"` but can never certify `"confirmed"`. Only a `succeeded` checkpoint matching the current prose hash—with no newer `"debt"` evidence and `chapterStatus !== "needs_repair"`—may yield `"confirmed"`. Metadata-only downgrades to `needs_repair` enqueue a `"debt"` sync job and preserve quality-debt provenance.

### O(1) historical edit boundaries and async AI Early-Cutoff

Editing, clearing, deleting, reordering, snapshot-restoring, or polish-undoing an earlier chapter while later written chapters exist must not trigger O(N) synchronous cascades across downstream chapters:

- **O(1) boundary isolation**: inside the same source-locked transaction (respecting the `Novel -> Chapter -> NovelSideEffectJob -> Checkpoint / NovelHistoryBoundary` lock hierarchy), the write path increments `Novel.historyRevision` and upserts a standalone `NovelHistoryBoundary` row at the lowest affected chapter order without mutating downstream chapters, snapshots, or summaries. Older active boundaries for the same edited chapter are superseded (carrying forward the original `beforeEvidenceJson` so `A -> B -> C` and `A -> B -> A` compare against the true pre-edit baseline) and their obsolete pending/failed `history.earlyCutoff` side-effect jobs are closed.
- **Read-side isolation**: `TrustedSnapshotSelector` excludes snapshots for chapters strictly after any active boundary's `editedChapterOrder` unless `order <= validatedThroughOrder`. Reads for chapters at or before the edited order continue reading trusted pre-boundary state without being invalidated.
- **Post-sync async 3-state Early-Cutoff**: only after the edited chapter finishes its full projection sync (`artifact_delta` and any required `payoff_ledger_full_reconcile`) does `ChapterArtifactBackgroundSyncService` advance boundaries or enqueue a lower-priority `history.earlyCutoff` side-effect job (which yields to immediately runnable primary `chapter.projectionSync` jobs in `NovelSideEffectJobService.leaseNext`). Exact pre-edit content-hash reverts (`A -> B -> A`) and exact polish-undo restores resolve to `equivalent` locally without invoking AI; blank-to-nonblank and nonblank-to-blank transitions resolve immediately to `changed`. Otherwise `HistoryEarlyCutoffService` invokes registered prompt `state.history.early_cutoff@v1` to emit `equivalent`, `changed`, or `uncertain` (AI failure falls back conservatively to `uncertain`).
- **Multi-boundary out-of-order resolution and continuous reconciliation**: `equivalent` resolves only that boundary (`resolved_equivalent`) without requiring `Novel.historyRevision` to equal `boundaryRevision`, so an unrelated edit at a later chapter cannot block an earlier boundary from clearing. `changed` and `uncertain` keep downstream snapshots isolated without cascading automatic re-runs; as subsequent chapters are explicitly re-synced in order, `validatedThroughOrder` advances strictly continuously (one chapter at a time without skipping gaps) until reaching the highest written chapter (`resolved_reconciled`).

## Chapter prose lock

Authors can lock a chapter's saved prose (`PUT /api/novels/:id/chapters/:chapterId/prose-lock`) with the same `expectedContent` CAS precondition used by manual saves. A locked chapter rejects direct prose edits, deletion, AI rewrites, repairs, batch polish, snapshot prose restores, and destructive outline-sync clears with HTTP `409` carrying `{ code: "CHAPTER_PROSE_LOCKED", chapterId }`. Metadata-only volume sync on a locked empty chapter without `clearContent` remains allowed.

Toggling the prose lock refreshes the chapter and summary RAG index metadata timestamps so locked chapters remain searchable and never show stale index diagnostics. Batch pipelines and full-book auto-director runs skip locked chapters cleanly, record `skippedLockedChapterOrders` / `lockedChapterOrders`, and treat pure locked-chapter skips as non-blocking (never triggering a false `PIPELINE_QUALITY_REVIEW` pause). Rolling autopilot chapter append skips already-completed unlocked chapters as well as locked chapters.

The committed prose result is independent of subsequent mirror, extraction or
index execution failures. Durable `chapter.projectionSync` outbox jobs,
stage-independent artifact checkpoints, and diagnostic warnings track unfinished
or failed work and resume across restarts and retries; saving the same prose or
triggering manual sync can also re-run it. Empty prose invalidates automatic
projections, supersedes pending sync jobs, and skips AI extraction. Prose
compare-and-set and edit-preview identities are exact; AI artifact checkpoints
retain their canonical-whitespace identity. Metadata mirror and index revisions
additionally include their source revision.

The editor instance belongs to the novel/chapter identity, not its query timestamp.
A save acknowledges only submitted text. Later typing stays dirty through query
refresh, failure and conflict. Switching chapters isolates late callbacks.

### Manuscript text fidelity

The chapter editor uses LF as its editing line ending and preserves all other
manuscript whitespace, including full-width indentation, repeated spaces, single
line breaks, empty lines and trailing empty lines. One LF separates editor text
blocks; shared serialization and half-open UTF-16 ranges define selection,
paragraph context, diagnostic anchors and candidate replacement on both sides of
the API. Display formatting must not rewrite the text being saved.

The raw persisted source remains a separate compare-and-set token, including
CRLF, null and empty distinctions. Loading an old manuscript or recovery copy
never bulk-rewrites stored prose. Ordinary save is explicit; acknowledgements,
query refresh and recovery retain the existing revision ownership. A candidate's
text and the selected source keep their whitespace through validation and diff
rendering; checking that prose is nonblank must not trim the returned value.

### Editor read-failure vs. empty-draft isolation

`chapterLoadGuard.ts` separates legitimate empty drafts (`content === ""` or
`null` with no load error) from explicit fetch/refetch failures or non-string
corrupt content payloads. When `resolveChapterEditorReadGuard` reports
`blocked: true`, `NovelChapterEdit` and `ChapterEditorShell` display a
persistent reload warning and hard-block text input, manual saves, AI revision
acceptance, and prose-lock toggles so a transient read failure can never
overwrite a saved chapter with blank text.

### Transport streaming, compression, and book-analysis resilience

- **SSE terminal-frame guard**: streaming routes (`llm/streaming.ts` and
  `routes/creativeHub.ts`) send `Cache-Control: no-cache, no-transform` and
  `X-Accel-Buffering: no`, and track whether a terminal frame (`done` or
  `error`) was emitted; if a stream exits prematurely without one, a structured
  fallback error frame is written before closing.
- **Non-buffering JSON compression**: `server/src/middleware/responseCompression.ts`
  compresses eligible `res.json` responses (`>= 1024` bytes when the client
  accepts `gzip`) with `node:zlib` while strictly bypassing `text/event-stream`,
  `no-transform`, and non-JSON streams.
- **Book-analysis bounded tree, strict scope, and persistent budget**:
  `bookAnalysis.generation.ts` skips already-`succeeded` non-frozen sections on
  resume, reuses succeeded `overview` context, enforces an overall run deadline
  (`AnalysisTimeoutError`), and fences section and final status writes against
  `cancelled`/`archived`/`cancelRequestedAt` (`isAnalysisStillRunning`).
  `sourceScope.ts` fails closed on invalid chapter-range offsets (inside the
  heartbeat failure handler so tasks never hang in `running`) and is inherited
  by character extraction, appearance scanning, and preview optimization.
  `BookAnalysisBudgetGuard` enforces strict all-or-nothing atomic token
  reservation across all paid calls (leaves, recursive rollups, sections,
  character/appearance runs, and optimize previews), retains a conservative
  charge when a provider omits usage, and `retryAnalysis` preserves cumulative
  `usedTokens`. Degraded leaf notes are never cached and empty section Markdown
  fails the section instead of marking it `succeeded`. Source notes use
  unbounded-count, token-bounded leaf segmentation (`<= min(14,000 chars, model
  input budget)` with overlap), a single token-bounded recursive rollup
  (`bookAnalysis.source.rollup@v1`) with strict per-round shrinkage, per-node
  `BookAnalysisSourceCache` persistence (`v3/leaf/...`, `v3/rollup/...`) for
  zero-duplicate resume, preserved fine-grained absolute Ch. 1–30 opening views,
  dimension-selected leaf evidence, and a zero-LLM preflight endpoint
  (`POST /api/book-analysis/preflight`).

### Local draft recovery

The editor keeps a device-local recovery copy of unfinished prose, separate from
canonical chapter saves. Copies bind the novel, chapter, editing session, exact
raw saved baseline (including null versus empty text), complete local prose and
revision identity. On return, the author chooses whether to restore or discard a
copy. Restoration does not save prose, run extraction, adopt AI suggestions or
advance production. A changed server baseline requires explicit comparison using
the existing save-conflict flow; the next save still uses compare-and-set.

Successful saves remove only the acknowledged local revision. New typing during
a pending save remains recoverable against the newly acknowledged baseline.
Other tabs keep separate copies, and an older save/discard cannot delete a newer
revision. Existing copies remain until explicitly discarded or superseded by a
confirmed transfer/save; reaching age or capacity limits cannot silently evict
unfinished prose. Storage failure leaves the in-memory text intact and explains
that device recovery is unavailable, so the author can save or copy it.

Recovery is limited to the current device/browser origin. It is neither portable
backup nor a guarantee that the last keystroke survives immediate termination.
Browser storage clearing or device loss can remove copies. Use canonical saves
and the portable backup/export workflow for durable manuscript protection.

Explicit manual reviews use a distinct registered evidence contract. AI judges
reading impact, narrative function and counterevidence in one call; host checks
only quote positions and source identity. Unsupported, ambiguous, keep and deferred
findings remain visible advice. Only grounded confirmed findings become ordinary
audit issue rows, and repair validates the source again. Report JSON retains all
findings and source hashes; old free-text reports are never labelled verified.
Preview reviews do not replace reports for the saved manuscript. Saving reports
locks the reviewed source in the same transaction; failed AI review remains an
error rather than a synthetic clean score. Automatic chapter acceptance retains
its own contract and local-quality-debt continuation rule.

## Saved-source synchronization diagnostics

The chapter information panel reads the production-owned synchronization
projection independently of AI revision analysis. It reports summary,
character/story artifacts, timeline, chapter retrieval and summary retrieval
against the saved chapter. Local unsaved text is excluded. A diagnostic request
never invokes AI, queues work, retries a checkpoint, writes canon or changes the
director's continuation decision.

A successful historical task is not sufficient evidence of current completion.
Summary and artifact checks use the artifact owner's source identity and
freshness contract; timeline checks use the timeline owner's distinct checkpoint
identity and source metadata. Stable and degraded timeline results remain
separate. Missing evidence stays unknown, and expired running artifact/timeline
checkpoints do not imply that a worker is still active. These observations do
not create a global quality gate.

Retrieval completion requires matching local chunk metadata. A completed index
job can have no chunks; its queued source revision is not proof of the source
actually indexed. The projection checks the two chapter owners only and does not
probe the external vector service or certify book-wide retrieval health. When
matching local chunks carry explicit vector metadata, diagnostics report
`current` only when all chunks are `vectorStatus === "ready"` with the active
`vectorConfigFingerprint` (legacy pre-P1.3 chunks without `vectorStatus` keep
their existing `current` check), and report `degraded` when local lexical search
is ready while vector enhancement is `local_only`, `failed`, or built for a
different model/collection configuration. Optional `vector_backfill` jobs do not
turn working local chunks into `failed`. Pending and failed upsert jobs remain
visible for their own source revision. Bounded or missing evidence cannot
produce a completion claim.

The read uses a consistent database snapshot and rechecks chapter/summary source
identity before responding. Concurrent source changes return unconfirmed results.
The client scopes the query to novel, chapter and loaded save time, hides cached
results during saves/refreshes or after failed reads, and requires a fresh match
when the loaded version changes. The displayed read time identifies a snapshot;
refresh rereads evidence without repairing it. UI acceptance remains separate
from the offline projection and rendering checks.

Implementation contracts and limits are owned by the
[synchronization diagnostics module](../../../server/src/modules/novel/production/syncDiagnostics/README.md)
and [chapter editor](../../../client/src/pages/novels/components/chapterEditor/README.md).
