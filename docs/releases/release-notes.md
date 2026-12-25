# Release Notes

This file keeps the complete maintained user-facing update history. The README
shows only the newest date. Earlier entries without public summaries are indexed
below; their source evidence is retained in local maintainer archives.

## History

### 2026-12-25

- Author edits made while AI writing, repair, review, or assistant patch approvals are in progress are now protected across the entire chapter workflow: stale AI writes and reviews report a conflict instead of overwriting your newer prose or approving outdated text, rejecting an assistant patch approval never falls back to writing a full draft, and saving manually clears stuck generating status.
- Chapter pipelines with automatic review turned off now still finalize story timelines before marking a chapter approved, preventing missing timeline updates in fast batch runs.
- Startup recovery isolates auxiliary book-analysis, image, and style tasks from core novel writing and auto-director startup so auxiliary hiccups never stall writing recovery and retries never pause jobs started after launch.
- Concurrent recovery and cancellation of batch chapter pipelines now coordinate safely without duplicate runs, resurrecting cancelled jobs, or leaving orphaned child pipelines from cancelled auto-director runs blocking new manual batches.
- Auto-director status views now accurately keep paused recovery tasks in manual-recovery state and prevent expired background leases or stale runtime snapshots from masking approval or recovery actions.
- Rewriting, planning, or auditing an earlier chapter in a long novel now strictly isolates future-chapter spoilers and cross-book knowledge: story state lookup paginates reliably past large stretches of outdated snapshots in chapter order, chapter retrieval blocks future chapters and unbound documents from other books (and restores intended default recall limits when RAG settings are left at defaults), character guidance and payoff ledgers reflect the historical point without leaking later outcomes, and pending character proposals no longer overwrite confirmed character facts.
- Chapter summary, story state, timeline, and foreshadowing updates are now tracked durably across restarts and retries: interrupted follow-up sync resumes from its unfinished stage instead of stalling or losing progress, stale background jobs can no longer overwrite newer chapters or later foreshadowing states, volume outline sync detects concurrent chapter edits instead of wiping newer prose, and chapters marked as needing repair preserve their quality-debt provenance across saves, snapshots, restores, and batch-polish undo.
- Knowledge base and chapter retrieval now work offline without a configured embedding key or running Qdrant service: chapter and document saves become searchable locally right away, deleting chapters or documents clears local search immediately even offline, vector acceleration syncs and catches up automatically once configured without letting stale embeddings or outdated model settings re-enter results, sync diagnostics distinguish local-ready from full vector-ready status, and Chinese cross-chapter search now preserves exact early-book evidence instead of letting frequent character names or distance decay crowd it out.
- Revising, clearing, reordering, restoring, or undoing polish on an earlier chapter in a long novel now isolates downstream story state immediately without triggering slow full-book rewrites: wording-only edits and exact reverts automatically release downstream state once checked in the background, substantive plot edits keep later chapters isolated cleanly until re-synced in order, and existing project backups from earlier versions continue to import smoothly.
- Long-novel continuity across planning, writing, extraction, review, and repair now preserves established early-book injuries, items, relations, and foreshadowing across dozens of untouched chapters without letting cleared items, past transfers, or resolved threads resurface; single-POV chapter writing and repair keep secrets held only by other characters out of the drafting prompt instead of echoing secret details in negative reminders, while pending proposals stay advisory and local chapter quality debt remains visible without halting subsequent chapters.
- Thinking and reasoning models (including DeepSeek, Anthropic-compatible gateways, and Gemini thinking models) now connect and generate more reliably: plain connection checks account for model thinking behavior instead of failing on tiny probe caps, and chapter writing, review, and repair honor your configured model-route output limits rather than cutting off early.
- Whole-volume chapter splitting now avoids reusing chapter titles generated in earlier beats of the same run, and long book-analysis jobs can resume past already completed sections, stop cleanly on cancel or timeout without stale overwrites, and reserve token budget accurately during concurrent section analysis.
- Long-novel loading and streaming are faster and more resilient: large book and chapter responses use automatic compression while keeping live writing and assistant streams unbuffered, streaming endpoints always send a clean terminal completion or error signal, writing context places stable book guidance ahead of dynamic chapter notes for better prompt-cache reuse, and chapter retrieval skips chapters already covered in your recent-chapter window.
- Chapter review, patch repair, and continuity tracking are leaner and more faithful to your edits: automatic review supports light and deep depth tiers without losing blocking continuity checks, fact extraction leaves unmentioned details blank instead of guessing, local repairs can target exact paragraphs cleanly alongside quote-based fallback, and manual edits you make to recent chapters are automatically passed forward to the next chapter's writing context.
- Opening a chapter when loading fails or returns damaged data now clearly warns you, blocks editing, saving, AI adoption, and prose locking to protect your manuscript, and lets you retry loading without mistaking a read error for an empty draft.
- Long-novel foreshadowing and multi-volume continuity now close the loop across 100+ chapters: overdue threads guide upcoming chapter plans instead of pausing automatic whole-book writing, cross-volume planning carries forward unresolved foreshadowing and established canon cleanly, chapter drafting surfaces the most relevant distant facts and grounded setup excerpts while keeping hidden single-POV threads undisclosed, and authors can explicitly retire resolved or abandoned threads without losing historical continuity.
- Million-word reference book analysis and reference-guided original book starts are now faster, cost-predictable, and strictly isolated from plagiarism: a pre-analysis estimator previews segment count, call volume, and recommended budgets (defaulting to the golden first 30 chapters for long reference books) with zero AI cost, full-book analysis compresses long manuscripts safely across bounded multi-level summaries with per-node resume after interruptions and strict all-or-nothing budget limits, raw reference books and their analyses stay isolated from original novel writing and retrieval, and reference-guided starts pass only sanitized craft and pacing blueprints through multi-layer originality checks before confirmation.

### 2026-12-03

- Model connection, generation, and streaming errors now explain provider quota limits, rate limits, authentication issues, context-length overflows, and timeouts in clear Chinese with concrete next steps, and surface server error messages during stream setup.
- Reading or syncing volume plans no longer clears unconfirmed chapter task sheets or scene cards, and concurrent edits to other chapters are preserved when refreshing a chapter's execution plan.
- Cancelled auto-director runs no longer leave orphaned chapter pipelines in the recovery list, while paused, waiting, and standalone writing jobs remain recoverable.
- Editing or clearing chapter prose invalidates outdated pending character candidates from that chapter, confirming or merging a candidate prevents duplicate character creation, and automatic character timeline and resource tracking avoids binding ambiguous partial names to the wrong character.
- Whole-book analysis now covers full long manuscripts without dropping the tail past twelve segments or short prologues, avoids permanently caching failed segment fallbacks, and preserves trailing text when AI-assisted chapter splitting ends early.
- Chapter writing, polishing, and Creative Hub conversations keep explicit polish instructions separate from review defects, avoid false-positive style-entity blocks on ordinary Chinese phrases, respect final-chapter endings without forcing sequel hooks, keep active workspace bindings across long conversations, and re-verify Qdrant collections after runtime collection switches.
- Character conversations distinguish book-context size overflows from long-session history overflows, guiding you to switch to a larger-context model instead of starting a new conversation that would immediately hit the same limit.
- Chapters can now be prose-locked directly from the chapter editor to protect finished text from manual edits, AI rewrites, repairs, batch polish, snapshot restores, and deletion, while batch pipelines and auto-director runs cleanly skip locked chapters without stalling.
- Character profile editing now includes a read-only pre-save impact preview that scans existing chapters in pages and highlights potentially affected quotes with direct chapter links before you save profile changes.
- Editing a chapter's visible outline goal, summary, core event, or ending state in volume planning now takes precedence in chapter writing prompts and flags outdated task sheets and scene cards for refresh before generating prose.

### 2026-11-28

- Restored book-opening tasks keep a usable chapter estimate, so you can generate and refine story directions from older saved tasks.
- Character conversations follow your recent exchanges, retain short interview history alongside source evidence, and return the reply from each submitted message.
- Custom model gateways keep the output allowance you set, while official model connections respect their known limits.
- Chapter summaries require written prose. Later writing and planning use summaries that match the current manuscript, helping prevent unwritten plans and outdated summaries from becoming story facts.

### 2026-11-27

- Character conversations remember the model you choose for that conversation and let you continue with the same model across turns.
- Long character conversations can load older turns in pages and tell you when a known model is nearing its context limit, while keeping the earlier history available.
- Model output allowances respect verified model capacity, and long context summaries retain both the opening and ending so continuity and closing hooks remain available.

### 2026-11-26

- Long chapter summaries keep both the opening and the ending in view, so final results and closing hooks continue to inform later chapters even when the manuscript is larger than the summary input budget.

### 2026-11-09

- Automatic chapter splitting accepts a volume whose chapter titles are only slightly repetitive and shows a reminder to vary them, so planning continues to the next step. Duplicate titles and heavily repetitive title lists still ask for a new attempt.
- Chapter synchronization continues when AI returns a foreshadowing record without supporting text, saving that foreshadowing with the evidence that is available.
- Character names fit the story's era, region and each character's background. Names you choose or confirm stay unchanged.
- Chapter summaries record what each chapter leaves behind, including misunderstandings, unspoken intentions, unresolved conflicts and unfinished promises, helping later chapters continue consistently.
- The AI book-opening wizard restores your idea, settings and current step after a refresh. When direction generation cannot start, the reasons appear next to the button.
- AI generation keeps the output length set for a task or model route, reducing truncated planning results on gateways with conservative defaults.
- Automatic world preparation for a chapter uses the model you selected for that work.
- Choosing to continue after a "replan needed" pause in automatic writing now carries on with the remaining chapters, recording that chapter as a quality follow-up item. A new replan need later in the same run still pauses for your decision.
- Book analysis counts AI usage accurately when several sections or character profiles are generated at once, so the analysis budget limit applies as set.
- Converting an older project to volume planning also updates its foreshadowing ledger.
- Auto-director task lists load only the most recent automatic approvals for each book, keeping long-running books responsive.

### 2026-10-29

- Chapter information shows whether summaries, character and story state, timelines, and retrieval data correspond to saved prose, with separate pending, failed, outdated, partial and unconfirmed results. Refreshing this view only reads status.
- Ensemble chapters retain every clearly identified planned character and their relevant facts through writing and repair, while ambiguous names remain explicit and later-chapter knowledge stays excluded.
- Chapter editing preserves indentation, repeated spaces and blank lines through selection, AI revision, saving and device recovery.
- Chapter planning review reads scene plans and reader-experience goals together, helping avoid unnecessary repairs caused by list formatting, natural-language hooks, or a chapter turn echoed in its scenes. Missing or invalid planning details remain visible for review.

### 2026-10-21

- Automatic chapter planning fills missing routes while preserving existing
  chapter plans and prose, and checks that the next chapters form a continuous
  range before writing continues.
- Chapter editing keeps device-local recovery copies of unfinished prose and
  offers restore or discard after navigation or refresh. New typing survives
  save acknowledgements, and changed saved text still requires comparison.
- AI book setup accepts unambiguous genre and story-mode names in its
  recommendations, reducing avoidable retries while rejecting conflicting
  choices.

### 2026-10-18

- Unavailable chapter audits show an unscored result and preserve usable prose
  as review work. Nested review and repair retries share a request limit while
  later chapters can continue with visible quality debt.
- Streaming generation respects model concurrency limits through completion,
  with cancellation and timeouts that close stalled requests. Interrupted
  Anthropic responses require a fresh attempt instead of appearing complete.
- Rewrite candidates offer an optional impact assessment with quoted evidence,
  nearby chapter references and clearly marked uncertainty. Changed drafts or
  expired assessments require a fresh check before assessed adoption.
- Saving a chapter preserves committed prose when follow-up processing fails.
  Earlier synchronization and indexing results cannot overwrite newer chapter
  facts, timelines or metadata; blank chapters skip AI extraction.
- Trial batches and resumed chapter runs keep the full novel size in planning
  context while writing only the selected chapter range.
- Chapter patch previews and saves require a unique passage in the current
  manuscript, protecting prose when an AI revision points to missing or repeated
  text. Replacement text preserves literal symbols.
- Model connection checks require a visible answer before reporting success,
  helping first-time setup catch empty or reasoning-only responses.
- Ollama receives the disabled-thinking preference through compatible requests.
- Chapter follow-up extraction uses its registered output allowance, giving
  richer chapter facts and state more room to complete.
- Revisiting an early chapter retrieves eligible earlier state even when many
  later chapters have been processed.

### 2026-10-16

- Chapter editing gives the manuscript room on laptop screens, with chapter
  context and AI revision available in dialogs when space is limited. Chapter
  title, save status, and save stay in view.
- Resizing between desktop and mobile layouts preserves unsaved chapter text
  and undo history. Save-conflict choices remain reachable on short screens.
- The header shows a compact current-model entry. Open it to choose a provider,
  model, or temperature, or go directly to provider configuration.
- NovelFoundry branding is consistent across the browser title, desktop startup
  screens, and public documentation navigation.
- Product screenshots show the current chapter editor, story-direction selection,
  and Creative Hub with fictional example projects.

### 2026-10-15

- Chapter editing keeps new text entered while a save is in progress, including
  when the saved chapter refreshes. Save acknowledgements preserve the editor's
  undo history.
- Writing checks verify that quoted problem passages occur in your manuscript;
  an unsupported quotation asks for another check instead of producing
  misleading rewrite advice.
- Chapter follow-up processing accepts unambiguous variations in AI field
  formatting while preserving complete clues and rejecting uncertain values.
- Conflicting volume or chapter positions produce a clear correction message
  before the active plan is written.
- Saved chapters detect concurrent changes from other tabs or AI actions and
  keep your local draft for comparison before the next save.
- Director recovery prevents an earlier execution attempt from saving results
  after another worker takes over, preserving the rightful run's progress.
- Custom provider model lists remain available after restart, with the last
  discovery time shown alongside your manual selections.
- Manual chapter reviews show source quotes, reasons to preserve a passage and
  uncertain findings; unsupported advice is kept out of automatic repair.
- Knowledge documents can record research sources and extract quoted findings.
  Choose which findings a novel may use, and revoke them when no longer needed;
  changed or disabled sources are excluded from writing context.

### 2026-10-01

- Writing profiles guide planning, drafting, review, and rewriting through
  reusable writing techniques, reducing carry-over of reference names and
  identities into a new novel.
- A timed-out or interrupted chapter repair keeps saved prose and records
  follow-up work so the book can continue. Cancelling stops review and repair.
- Director recovery shows the current step status after a successful retry
  and pauses when the chapter plan explicitly needs reconsideration.
- The workspace loads editing, graph, and Markdown tools when their pages need
  them, reducing the compressed JavaScript required at startup by about 30%.
- Prompt Workbench lists comic visual-fact extraction so you can inspect the
  instructions that help keep characters, places, props, and states consistent
  across episodes.
- Long novels receive more room for complete volume strategies, with concise
  planning fields that reduce the risk of an unfinished result.
- Kimi K2/K3 models use compatible temperature settings through custom
  endpoints as well as the Kimi preset.
- Chapter writing, review, and repair retain book constraints, protected
  secrets, and edit boundaries when reference context needs shortening.
- Chapter acceptance reviews use the current story context and model settings
  when reusing a result. An unavailable review remains eligible for a later try.
- Creative Hub distinguishes a saved reply, an approval request, a failed task,
  and stopped reception. Interrupted replies keep received text and offer a
  task-state refresh before you continue.
- Style Engine and Anti-AI Rules rewrite previews compare the revision with
  the original for changes to story facts, relationships, order, clues, and
  uncertainty. Evidence and unfinished-check warnings help you keep the
  original until you choose a revision.

### 2026-09-30

- NovelFoundry's source is available in its own public repository, with
  installation instructions and contributor documentation.
- Use `main` to clone the project or contribute changes; it is the default
  development branch.
- Explore creation modes, model options, and export tools through a focused
  quick start, feature highlights, and NovelFoundry artwork.
- Existing local settings, portable novel backups, and earlier desktop data
  remain readable while NovelFoundry uses its own configuration names.
- First-run setup prepares local storage before applying the project structure.

### 2026-09-28

- Chapter drafts now favor scene-specific action and character voice over
  repetitive phrasing and generic conclusions.
- Writing review checks the whole passage in context, so a chapter can be
  flagged for repeated formulaic prose even when it contains no stock phrases.
  Edits keep established events, uncertainty, and intentional style intact.
- Whole-book review can point out repeated chapter openings, endings, and
  character reactions when the supplied chapters show the same pattern.
- When a chapter needs to touch an older foreshadowing thread, writing context
  also searches using that thread's title to help recover its earlier setup.

### 2026-09-26

- The director's initial novel settings now explain platform, audience,
  perspective, pace, length, and optional reader details in English or Chinese.
- When the final chapter is saved but its writing task fails or is cancelled,
  the director now shows a recovery step instead of saying the whole book is
  complete.
- The AI Creation Studio now shows its idea, direction, length, platform, and
  reference-writing steps in English or Chinese when you switch languages.
  Story content generated by AI remains in the language returned by your model.
- The Windows desktop app now presents itself as NovelFoundry and keeps its
  data separate. You can choose to import a previous local database after
  closing the older app; the current database is backed up first.
- Project documentation and the website now present NovelFoundry under its own
  identity, with a clear AGPL license and contribution path.
- The app shows a GitHub link when the public NovelFoundry repository URL is
  configured.

### 2026-09-24

- The README now provides a complete user, contributor, provenance, security,
  and public-project entry path.
- Public documentation and repository checks now describe a reproducible first
  run, contribution workflow, support boundary, and current publication status.
- Site and desktop release configuration no longer hard-code the original
  repository; future public coordinates are supplied by the deployment
  environment.
- The project is now presented as NovelFoundry, an independent long-form fiction production system.
- The application shell, mobile navigation, and the first onboarding route include a persistent Chinese/English language switch.
- Novel-edit localization assets now have an explicit catalog boundary, and the route's static onboarding states use that catalog.
- The public README, introduction, contribution guide, CLA, security policy, and code of conduct now provide an English contributor path.
- Architecture and provenance records now explain ownership, refactoring order, and the relationship to the original project.
- The repository documents the beginner path to a first readable chapter and the preparation work for independent publication.
- Maintained public guides, architecture notes, and contribution references now
  use English, while superseded non-maintained documents were removed from the tree.
- Home and first-run panels now use the same translation catalog for loading,
  errors, creation actions, project facts, and attention states.
- Shared selectors, model configuration, streamed output, fullscreen controls,
  and local service startup states now follow the selected language.
- Reusable task summaries, recommended-next-step panels, and consequence
  messages now follow the selected language in deeper workspaces as well.
- Shared asset navigation, asset status cards, project navigation, and
  automatic-approval risk labels now follow the selected language.
- Automatic director strategy and approval preference panels now use the
  selected language for their actions, explanations, and accessibility labels.
- Knowledge binding and document selection controls now use the selected
  language for source types, retrieval mode, loading states, and summaries.
- Visual asset selection, details, accessibility labels, and localized dates
  now follow the selected language.
- A focused CI workflow checks the documentation manifest and workspace type
  contracts for pushes and pull requests.

<details>
<summary>Earlier archive dates</summary>

These markers had no user-facing summary in the maintained repository. Their
dates are preserved for reference; pre-publication evidence belongs to the
maintainer archive rather than the current public Git history.

2026-09-23, 2026-09-14, 2026-09-11, 2026-08-09, 2026-08-08, 2026-08-07, 2026-08-03, 2026-07-30.

2026-07-29, 2026-07-28, 2026-07-26, 2026-07-17, 2026-07-16, 2026-07-15, 2026-07-14, 2026-07-13.

2026-07-10, 2026-07-09, 2026-07-08, 2026-07-07, 2026-07-06, 2026-07-03, 2026-07-02, 2026-07-01.

2026-06-30, 2026-06-29, 2026-06-28, 2026-06-27, 2026-06-26, 2026-06-25, 2026-06-24, 2026-06-23.

2026-06-18, 2026-06-17, 2026-06-16, 2026-06-15, 2026-06-14, 2026-06-12, 2026-06-11, 2026-06-10.

2026-06-09, 2026-06-08, 2026-06-05, 2026-06-04, 2026-06-03, 2026-06-02, 2026-05-29, 2026-05-28.

2026-05-27, 2026-05-25, 2026-05-24, 2026-05-22, 2026-05-21, 2026-05-19, 2026-05-18, 2026-05-15.

2026-05-14, 2026-05-13, 2026-05-12, 2026-05-11, 2026-05-10, 2026-05-09, 2026-05-08, 2026-05-07.

2026-05-06, 2026-05-05, 2026-05-03, 2026-05-02, 2026-05-01, 2026-04-30, 2026-04-29, 2026-04-28.

2026-04-27, 2026-04-26, 2026-04-25, 2026-04-24, 2026-04-23, 2026-04-22, 2026-04-21, 2026-04-20.

2026-04-19, 2026-04-18, 2026-04-17, 2026-04-16, 2026-04-15, 2026-04-14, 2026-04-13, 2026-04-10.

2026-04-09, 2026-04-08, 2026-04-07, 2026-04-06, 2026-04-02, 2026-04-01, 2026-03-31, 2026-03-30.

2026-03-29, 2026-03-28, 2026-03-27, 2026-03-26, 2026-03-25, 2026-03-24, 2026-03-23, 2026-03-22.

2026-03-21, 2026-03-20.

The undated historical release group is also retained in the archive.

</details>
