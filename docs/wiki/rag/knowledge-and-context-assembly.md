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
- Unset RAG numeric environment variables (`server/src/config/rag.ts`) fall back cleanly to their documented defaults rather than coercing empty strings to `0`.

Vector and keyword retrieval run in parallel, then use fusion and optional
reranking. Reranking is fail-open and cannot be a hard dependency for basic
recall. Retrieval traces keep a digest, scope, candidate counts, hit summaries,
timings, and fallback markers without storing chunk text.

The chapter retrieval query also includes a bounded set of payoff titles from
the current chapter's structured directives. This helps find an older setup
passage when a due thread is relevant to the chapter mission. The query is a
recall hint: it does not authorize a reveal or replace the payoff operation,
reader-knowledge boundary, or source chapter. A missing payoff should be
diagnosed from the ledger and context trace before changing retrieval ranking
or increasing prompt size.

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

## Index and lifecycle rules

A document version must be indexed before it is searchable. Archiving is
recoverable and removes a document from default recall; restoring it queues a
new index build. Facets and chapter anchors must use one shared field contract
across local chunks and vector payloads.

Manual chapter saves invalidate obsolete automatic projection metadata in the
same transaction as prose. An in-flight index build cannot restore deleted or
replaced facts/timelines: commit locks and checks the current owner revision,
and retrieval checks owner existence and revision again. Chapter metadata and
summary revisions are distinct from the normalized prose identity. An updated
projection needs a queued successor when an earlier index job is running; a
shared prose hash alone cannot deduplicate those events safely.

## Failure diagnosis

Check active version, index completion, vector-store connectivity, scope,
budget, and resolver integration. A required context block may not be silently
dropped; preview and trace output must explain missing or discarded blocks.
