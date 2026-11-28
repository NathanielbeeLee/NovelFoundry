# Beginner-First Novel Completion

## Background

The primary user is a writing beginner who may not know how to design a full
outline, character arc, pacing plan, or recovery strategy. The product must
help the user finish a book instead of handing every structural decision back
to them.

## Decision

Product, UX, prompt, agent, and runtime decisions prioritize lower cognitive
load, strong defaults, and one clear next action. AI owns planning, judgment,
scheduling, execution, continuity checks, and repair guidance. Deterministic
code owns validation, permissions, idempotency, safety, persistence, and
post-processing of structured output.

## Current rules

- Every primary page explains the current stage, the next action, why it is
  recommended, and what scope a risk affects.
- First-run setup confirms a usable normal and structured-output model before
  allowing AI writes.
- The onboarding journey reads real provider, director, novel, and chapter
  state. Browser storage may remember dismissed help, but cannot fabricate
  milestones.
- The first-novel milestone ends at a readable first chapter with review and
  continuity state. It does not force a beginner to understand every module or
  wait for the whole book.
- Preparation is progressive: prepare only the world, cast, and chapter context
  needed for the next useful step, then expand assets as the book grows.
- Advanced routing, knowledge, style, image, and world controls remain
  available but cannot block the first chapter.
- Candidate directions and alternate routes remain proposals until explicitly
  confirmed. They must not write canon or long-term facts automatically.
- Local quality debt is visible and repairable. It does not stop the global
  director chain unless the structured decision requests a replan or a safety
  failure leaves no usable content.
- UI copy describes the user's action and result. It does not narrate internal
  migrations or implementation history.

## Review questions

Before adding a new workflow, ask whether it helps a beginner reach a readable
chapter, reduces a real decision burden, or improves recoverability. If it adds
another state machine, prompt path, or required form without improving that
outcome, keep it out of the main path.

## Book setup resource recommendations

AI selects the genre foundation and primary/optional secondary story mode from
the supplied catalog through `novel.create.resource_recommendation`. The
application validates the structured selection before resolving saved resources;
it does not infer a genre or story mode from keywords in the author's idea.

Catalog normalization may accept an exact allowed ID, an existing one-based
ordinal, or a unique exact name/path. A name with an ordinal must identify the
same catalog entry. Conflicting labels, unknown entries, and ambiguous names
remain validation errors for the bounded AI retry. Never select an entry using
only the number attached to an unrecognized name. The optional secondary mode
must still differ from the primary and include its recommendation reason.

Keep catalog identities in the registered prompt input and version changes to
post-validation semantics. This normalization removes avoidable formatting
failures without creating a second planning or recommendation path.

## Opening wizard drafts

Before a director task exists, the auto-director opening wizard keeps a
device-local draft of the idea, basic settings, world and style choices, run
mode and the last unfinished step. A refresh or a later visit to the wizard
without a task link restores that draft. Opening a task link never reads or
overwrites the draft. Once the opening creates a director task, the task owns
the opening state and the draft is cleared. Invalid saved values fall back to
defaults instead of blocking the wizard. Storage that is full or unavailable
leaves the wizard usable without a draft.

The final step lists every unmet condition for starting direction generation
next to the disabled button, from the same check that disables it. Add a new
start condition to `domain/generationReadiness.ts` rather than only disabling
the button.

A recovered task may contain a null chapter estimate from an older seed.
Form restoration retains the current valid estimate for null or omitted values
and preserves an explicitly supplied count. The director request boundary treats
null as an omitted estimate while validating explicit integers against the
supported range. Form restoration and candidate generation must share this rule.
