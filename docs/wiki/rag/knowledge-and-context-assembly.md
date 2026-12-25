# Knowledge and Context Assembly

Long-form production needs stable world, character, chapter, reference, style,
and continuity context. The Knowledge Base and Context Broker make that input
reusable and auditable.

## Ownership

Knowledge documents own versions, index state, and retrieval configuration.
Context Broker and resolvers choose, budget, filter, summarize, and assemble
context blocks. Prompt templates declare requirements; they do not query the
database directly.

## Retrieval order

Explicit document selection has priority, then project bindings, then enabled
global documents in general search. An explicit `ownerTypes` scope is a hard
limit. Book facts, contracts, and chapter tasks remain higher priority than
external references.

For chapter-scoped temporal retrieval (`purpose: "chapter_writing"`, `"chapter_planning"`, or `"chapter_audit"`):

- `HybridRetrievalService` and `CurrentRagChunkReadStore` exclude whole-book `novel` and mutable `character` owners as well as legacy mixed `bible` chunks (only `bible` chunks tagged `bibleScope: "static_rules"` without future character arcs are eligible).
- `maxChapterOrder` enforces a live database `Chapter.order` upper bound on `chapter`, `chapter_summary`, `consistency_fact`, and `character_timeline` chunks. `maxChapterOrder <= 0` or an omitted bound in a temporal purpose fails closed by excluding all chapter-scoped owners (including legacy `order = 0` rows), and `character_timeline` requires a live, same-novel non-null `chapterId` rather than falling back to orphaned `chapterOrder` values after chapter deletion.
- Strict knowledge bindings (`strictKnowledgeBindings: true`, enabled by default for temporal purposes) forbid falling back to unbound global enabled documents, intersect any explicit `knowledgeDocumentIds` with the target's active bindings, and re-verify active bindings in `CurrentRagChunkReadStore` after async reranking so concurrent unbinding cannot leak another book's document.
- **Reference-novel isolation fence (`originalGenerationAccessPolicy`)**: `reference_novel` documents, `analysis_published` documents, and legacy `upload` documents with associated `BookAnalysis` records are excluded from original-novel generation across RAG (`HybridRetrievalService`, `CurrentRagChunkReadStore`, `RagSourceDocumentLoader`), `NovelReferenceService`, `worldInspirationService`, `characterGenerateReference`, `novelReadTools`, and `ResearchStore`; `StyleRuntimeResolver` strips raw `sourceContent` from runtime bundles while keeping `compiledBlocks`. Reference learning for original novels passes solely through `reference-start`, which versions a sanitized `ReferenceCraftBlueprint` inside `NovelIntentVersion.structuredIntentJson`, enforces 3-layer isolation (input isolation, deterministic proper-noun and 16-char overlap rejection, semantic originality review), and forwards only allowlisted pacing guidance into director handoff.
- Unset RAG numeric environment variables (`server/src/config/rag.ts`) fall back cleanly to their documented defaults rather than coercing empty strings to `0`.

Vector and keyword retrieval run in parallel, then use fusion and optional
reranking. Reranking is fail-open and cannot be a hard dependency for basic
recall. Retrieval traces keep a digest, scope, candidate counts, hit summaries,
timings, and fallback markers without storing chunk text.

Local lexical retrieval (`ChineseLexicalSearch` + `HybridRetrievalService`)
works with zero external embedding or vector dependencies:

- Queries extract prioritized quoted/exact phrases, grammatical stop-word-split
  clauses, and round-robin CJK 3-grams and 2-grams so unspaced Chinese questions
  and long chapter-mission clauses match without native tokenizer dependencies.
- In temporal modes with a known `maxChapterOrder`, keyword search pre-filters
  eligible chapter-scoped IDs before running per-term bounded lookups (up to 16
  prioritized terms) and BM25-lite IDF scoring. Saturated high-frequency terms
  (such as a protagonist's name appearing in every chapter) lose IDF weight and
  cannot truncate rare distant evidence.
- Fusion preserves normalized lexical strength alongside RRF rank, and narrative
  distance applies a bounded recency boost (`1 + 0.15 * exp(-decayRate * distance)`,
  with `critical` chunks taking the full `1.15` multiplier and `decayRate <= 0`
  disabling distance bias) instead of destructive exponential decay that crushes
  early-book exact matches.
- Vector-only hits must pass `CurrentRagChunkReadStore` vector-readiness gating:
  chunks carrying explicit vector metadata require `vectorStatus === "ready"`
  and a matching active `vectorConfigFingerprint` (legacy pre-P1.3 chunks
  require non-local `embedProvider` matching active `(provider, model,
  embedVersion)`). Local keyword hits remain eligible under the same live
  source, temporal, and binding fences regardless of vector state.

The chapter retrieval query also includes a bounded set of payoff titles from
the current chapter's structured directives. This helps find an older setup
passage when a due thread is relevant to the chapter mission. The query is a
recall hint: it does not authorize a reveal or replace the payoff operation,
reader-knowledge boundary, or source chapter. A missing payoff should be
diagnosed from the ledger and context trace before changing retrieval ranking
or increasing prompt size.

When assembling chapter writing context (`GenerationContextAssembler`),
retrieval passes `excludeChapterIds` for chapters already included in the
immediate `recentChapters` window so RAG never spends prompt budget duplicating
recently injected prose or summaries.

### Zero-table recent author-edit diff injection

`authorEditsDiff.ts` compares the most recent saved chapter prose against its
latest `NovelSnapshot` baseline without adding database tables. When substantive
manual author edits exist, it produces a bounded paragraph diff wrapped via
`trimThenDelimitUntrustedText` (`<author_edits chapter="...">...</author_edits>`)
and injects it into `ChapterWriteContext.authorEditsNote` as a `chapter_dynamic`
`author_edits` context block so subsequent chapters honor the author's manual
corrections to names, times, places, and tone.

## Hard constraints and reference budgets

Chapter writing, review, and repair must preserve the complete rendered book
contract, chapter mission, state goals and protected secrets, structure
obligations, repair issues, and allowed edit boundaries. Incremental writing
also preserves its current-round instruction. Both the runtime resolver and
the generation-package entry point mark these blocks as non-summarizable,
alongside existing character facts, payoff directives, and production rules.

These blocks can place prohibitions after descriptive material. Truncating
their trailing lines would change the writing contract, even when the block
remains present in a trace. Required presence and permission to summarize are
separate properties; a required constraint block must declare both.

When an optional long context block must be summarized, retain both its opening
and ending with an explicit middle-omitted marker. Openings carry identity and
setup; endings carry the latest state, result, or hook. Do not summarize only the
prefix, because that silently removes continuity signals from later generation.

The context-selection budget is soft for required blocks. If they exceed that
budget, retain the constraints and omit lower-priority optional references;
do not add a chapter quality failure or director pause solely for this soft
overflow. This does not enlarge the model's actual input window. Investigate
oversized contracts through rendered-input diagnostics and context ownership
rather than silently removing constraints or introducing another memory store.

## Required chapter cast

The structured chapter plan owns required participants. Bind an explicit roster
ID first, otherwise a unique exact name. Duplicate or unknown names remain visible
as unresolved references; neither background ranking nor resource lookup may guess
their identity. A chapter with no explicit plan keeps the existing bounded
background fallback.

Required identities do not compete with optional volume/background characters for
a six-character cap. Their hard facts and scoped private knowledge remain complete
through writing, review, repair and retrieval. Optional background stays bounded,
and the write-context snapshot records omitted background IDs. Source-bound mind
records must precede the target chapter; current/future or unknown-age records are
not earlier knowledge. A source-less authored baseline keeps its existing meaning.
Private beliefs, errors and intentions belong only to their named character and
must not become objective facts or another character's knowledge.

The optional planned-cast snapshot remains compatible with older snapshots.
Render it inside the existing required, non-summarizable participant context block
so metadata-driven preparation and existing advanced templates retain the same
contract. Preserve required hard facts without another rendering/repair count cap.
Retrieval puts the complete required names before optional mission text. These
requirements may exceed soft budgets and cost more; they do not expand the model
window or introduce a new global quality stop.

### POV-scoped secret isolation and secret-text-free writer guardrails

Prose-generating context blocks (`buildChapterWriterContextBlocks` in `full`, `incremental`, and `repair` modes, plus `buildChapterRepairContextBlocks`) enforce POV knowledge boundaries through `povKnowledgePolicy`:

- **Single-POV vs. ensemble resolution**: `resolveWriterPovScope` binds `mode: "limited"` when an explicit `povCharacterId` is provided, when `narrativePov` is `first_person`/`third_limited`, or when the planned cast has a single character; multi-character ensemble chapters without an explicit single POV stay in `mode: "ensemble"` so every planned character keeps their attributed cast knowledge while still obeying withheld-secret guards.
- **No raw secret text in negative constraints**: secrets held only by non-POV characters and withheld `protectedSecrets` are never quoted verbatim into Writer or Repair prompt blocks (`state_goal`, `chapter_mission.riskNotes`, `obligation_contract.forbiddenCrossings`, `payoff_directives`, `chapter_boundary`, `repair_boundaries`, `local_state`, `character_hard_facts`, `participant_subset`, or `character_dynamics`). Instead, Writer and Repair receive an abstract, secret-text-free behavioral guardrail (`信息隔离约束`), while in `limited` POV mode non-POV characters' private `CharacterMindSnapshot` (`plannedCast.knowledge` and `mindGuidance`) are excluded and the active POV character retains private access to secrets they hold.
- **Audit visibility**: `review` mode (`buildChapterReviewContextBlocks`) keeps temporally bounded confirmed state, boundary rules, and local quality debt (`historical_issues`) visible so chapter auditing can verify continuity and detect premature disclosures without seeing future chapters.

## Index and lifecycle rules

A document version must be indexed before it is searchable. Archiving is
recoverable and removes a document from default recall; restoring it queues a
new index build. Facets and chapter anchors must use one shared field contract
across local chunks and vector payloads.

Manual chapter saves invalidate obsolete automatic projection metadata in the
same transaction as prose. Indexing commits local source-locked `KnowledgeChunk`
rows first (`embedProvider = "local"`, `vectorStatus = "local_only"`,
`indexedAt` set immediately) with zero external network calls, then executes
optional vector embedding and Qdrant upsert as a second fail-open stage.
Stage B computes a secret-free `vectorConfigFingerprint` over
`(provider, model, embedVersion, qdrantUrl, qdrantCollection)`, checks that the
committed chunks and pinned vector config have not drifted, and acquires the
live source lock again before marking `vectorStatus = "ready"`; concurrent
source edits abort vector publication and clean up orphaned Qdrant points.
Offline deletes remove captured local `KnowledgeChunk` IDs first and clean
Qdrant best-effort so local recall invalidation succeeds even when Qdrant is
unreachable. An updated projection still queues a successor when an earlier
index job is running; a shared prose hash alone cannot deduplicate those events
safely.

Vector backfill uses three lightweight triggers without a permanent Qdrant
health polling daemon:

1. Saving RAG settings (`PUT /api/settings/rag`) or saving credentials for the
   active embedding provider (`PUT /api/settings/api-keys/:provider`), where
   chunking/provider/model changes queue full rebuilds and collection/URL
   changes queue `vector_backfill`.
2. Explicit reindex or backfill (`POST /api/rag/reindex` with optional
   `mode: "rebuild" | "vector_backfill"`), which skips already-ready owners and
   automatically re-chunks owners whose local chunks exceed a smaller model's
   token budget.
3. Opportunistic idle piggyback inside `RagWorker` armed only after a real
   vector write succeeds: normal jobs always preempt backfill, each idle tick
   obeys strict owner/chunk/scan/time caps, stale sources are skipped before
   embedding with owner backoff, and any vector error immediately circuit-breaks
   idle backfill until the next successful write or config update. Failed
   `vector_backfill` jobs never revoke an already-searchable
   `KnowledgeDocument`'s `latestIndexStatus = "succeeded"`.

## Failure diagnosis

Check active version, index completion, vector-store connectivity, scope,
budget, and resolver integration. A required context block may not be silently
dropped; preview and trace output must explain missing or discarded blocks.
