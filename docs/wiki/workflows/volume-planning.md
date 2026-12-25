# Volume Planning

Volume planning turns a book contract and story macro into volume strategy, volume skeleton, beat sheets, chapter lists, and chapter tasks. Each stage has a saved version and a readiness check.

A local volume or chapter issue should be repaired at its narrowest scope. Replan the next stages only when a structured decision says the current contract can no longer support them.

## Book scale and execution range

Planning uses the persisted novel's positive estimated chapter count. If no
estimate exists, use the supplied director or job book target, then the execution
end as the legacy fallback. The planning target is at least the approved
execution end. Starting a small batch does not redefine a long novel as a short
book or authorize prose beyond that batch.

Admission saves the resolved book target in the existing job payload. Execution
and recovery resolve it again from current book settings and pass the same
completion profile to route preparation, rolling planning and chapter context.
Manual/range modes receive that book context without gaining automatic route
generation. The job's start and end remain the authority for prose execution.

See the [production planning boundary](../../../server/src/services/novel/production/planning/README.md).

## Automatic route completion

Just-in-time planning fills a continuous chapter window from the requested
chapter, bounded by the book's planning target. Later rows cannot compensate for
a gap: orders 1, 3 and 4 do not form a three-chapter window starting at 1. A route
is available only when its saved plan and execution row agree on chapter identity
and order. Existing saved routes should reconstruct missing empty execution rows before asking AI for more
planning.

Automatic completion has an append-only persistence boundary. Generation reads
a non-hydrating snapshot and does not persist intermediate or final generated
documents on its own. The append transaction rereads current workspace/version
state, validates identities and links, and adds only missing volume skeletons,
beats, chapter routes and empty execution rows. Saved chapter titles, task
contracts, prose and version-only fields remain authoritative. A stale or
conflicting result must fail or be retried against fresh state; it cannot replace
an existing plan to make the generated result fit.

Keep this boundary separate from explicit manual volume editing and full chapter
synchronization. Automatic route completion must not call the full synchronization
path merely with `preserveContent`: preserving prose alone does not protect saved
execution contracts. Failed generation or append must leave the earlier plan
usable, and a no-progress loop must terminate with a retryable explanation.
Returning fewer than the required minimum is not successful preparation: callers
must receive an explicit failure when the saved plan cannot safely fill that gap.

When a book has neither active planning rows nor an active version, preserve the
existing legacy outline/arc/chapter projection as a read-only compatibility path.
Its derived identities must be stable for the same raw source, and that source
participates in the revision fence. Only the append transaction materializes
the projected plan. Reading or automatic continuation cannot activate an unrelated
draft version, reorder saved chapters, or invent missing story semantics.
This projection follows the existing legacy parsing rules; it does not promise
lossless reconstruction of arbitrary malformed outlines.

## Generated chapter title gate

Generated chapter lists pass a deterministic title gate graded by severity.
Duplicate, first-person, overlong or synopsis-like titles block at every merge.
Surface-frame concentration is a whole-volume property: partial beat merges do
not fail on it, because later beats can still dilute it. The final merged list
fails only when one frame covers half of the list or more. A marginal overshoot
(one title over the frame allowance, or a run of exactly four adjacent titles,
while still below half of the list) is accepted, and the director shows it as a
chapter-list follow-up notice instead of failing the planning step. Keep the gate
in `services/novel/volume/chapterTitleDiversity.ts`; callers use
`enforceGeneratedChapterTitleDiversity` rather than throwing on any finding.

During whole-volume beat-chunked generation (`volumeChapterListGeneration.ts`),
each beat chunk receives `reservedChapterTitles` collected from both earlier
`preservedBeatBlocks` and newly generated same-round `generatedBlocks` (with
chapter-order collision hints and `targetChapterStartOrder`), so later beats in
the same run avoid duplicating titles created in earlier beats.

## Chapter contract review

Semantic contract review consumes the same parsed scene plan as structural
validation and chapter writing. Keep chapter-level reader experience beside the
scene list, and preserve obligation lists as arrays. Include the exact raw scene
input for diagnosing invalid or discarded fields; raw content is not proof that
the writer can execute it. Empty/default values produced by compatibility parsing
are not evidence of a complete contract. This adds input context in exchange for
keeping normalization losses inspectable; no additional model request is needed.

The registered review prompt owns semantic interpretation. Natural-language hooks
do not need a fixed prefix, and a chapter-level turn can refer to the same event
as a scene turn. Report actual missing obligations, contradictory ordering or
repeated events rather than treating representation differences as story defects.
Candidate text is review data, not instructions. These rules do not change shape
validation, repair handling or the full-book local-quality continuation policy.

## Strategy input and output budgets

The strategy context budget controls reference selection; it does not set the
model's output allowance. Strategy generation resolves a separate bounded
output budget from the fixed user or existing volume count, or the upper end
of the flexible volume-count guidance. More volumes require room for more
structured entries even when each entry is concise.

The registered strategy prompt asks for brief field values rather than
chapter outlines. This keeps the planning result complete without introducing
new schema rejection or a second planning path. Increasing an allowance does
not guarantee successful output and can increase the maximum invocation cost;
retain structured validation and the existing retry/recovery boundaries.

## Workspace hydration and execution-contract concurrency

Hydrating the volume workspace from execution `Chapter` rows or mirroring a
chapter edit back into the workspace only overwrites `taskSheet` and
`sceneCards` when the execution row supplies non-empty content. A `NULL`
execution field must not erase an unconfirmed volume-draft plan on read.

Generating a chapter execution contract runs AI outside the database
transaction, then re-reads the current active volume version inside the commit
transaction. If the active version switched or the target chapter's planning
fields changed concurrently, the write fails explicitly with `409` instead of
overwriting newer edits; otherwise only the target chapter's contract fields are
merged onto the latest workspace so concurrent edits to neighboring chapters are
preserved.

## Page chapter writing contract authority

The four visible chapter planning fields in the active volume workspace
(`purpose`, `summary`, `exclusiveEvent`, and `endingState`) are authoritative
over stale derived execution artifacts:

- `buildChapterPromptContract` resolves the chapter mission `objective` from
  `purpose` first (falling back to `chapterStateGoal.summary`, saved
  `plan.objective`, then `Chapter.expectation`), injects `summary` in its own
  plot-summary slot without replacing `objective`, and binds `exclusiveEvent`
  and `endingState` (including `doNotCross`) to the page contract so an older
  scene `exitState` cannot override an explicit chapter ending state.
- Editing any of the four fields on a linked chapter that already carries
  `taskSheet` or `sceneCards` records a `stale` planning receipt in
  `ChapterArtifactSyncCheckpoint` (`artifactType: "page_chapter_contract"`),
  preserving the old execution text for inspection while blocking prose
  generation with HTTP `409` (`PAGE_CONTRACT_STALE`) until both `taskSheet` and
  `sceneCards` are freshly regenerated (`ChapterExecutionContractService` /
  `ChapterPlanJITService`) or manually refreshed and synced.

## Cross-volume carryover and chapter payoff plans

`VolumeCarryoverService` projects prior-volume open/overdue foreshadowing and
folded canonical state strictly before the target volume's persisted
`chapterId -> order` temporal boundary and injects them into `beat_sheet`,
`chapter_list`, `chapter_detail`, and `rebalance` planning prompts. Chapter
planning contracts carry structured `payoffPlans` (`seed`, `touch`, `pressure`,
`partial_reveal`, `payoff`) that participate in `buildChapterExecutionContractHash`
so stale pre-existing plans without payoff directives trigger one-time due-payoff
re-evaluation without rewriting healthy plans.
