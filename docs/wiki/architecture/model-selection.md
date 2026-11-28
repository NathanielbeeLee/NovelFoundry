# Model Selection

Model selection is a task policy, not a keyword switch. The route considers task type, provider capability, protocol, structured-output support, context size, and configured overrides.

Start with one verified default model. Add task-specific routes only after normal and structured tests pass. An explicit protocol choice must not silently fall through to another protocol after a formal request fails.

## Visible-output probes

A successful HTTP request alone does not establish plain generation capability.
The plain probe requires non-empty final text, including supported text blocks.
Reasoning fields, reasoning-only blocks and `<think>` content do not count as an
answer. Empty output remains a failed probe with actionable configuration or
output-budget guidance, so beginner setup does not claim readiness prematurely.
This check establishes visible output only; structured capability has its own
probe and neither result guarantees literary quality.

## Endpoint labels and model parameters

A compatible relay can expose a model under a different provider label.
Request-parameter guards must honor known model requirements across those
labels: recognized Kimi K2/K3 models use their required fixed temperature even
through a custom endpoint. Ordinary models retain their configured temperature.

This guard validates request parameters after model selection. It does not
classify user intent, choose another model, or authorize switching protocols.
Keep it in the shared capability policy consumed by the LLM factory rather
than duplicating it in chapter and planning services.

## Structured output allowances

Explicit task and model-route output allowances take precedence over a
profile's generic structured-output safety default. Keep the resolved allowance
through strategy changes, prepared execution and JSON repair. Registered prompt
output caps and provider-specific route normalization still constrain that
allowance; native protocols that require omitting the parameter keep their
existing compatibility behavior.

Resolving no allowance must leave it unset. Output length, chapter review request
counts and book token budgets are separate controls with their own owners.

## Last-known custom model catalogs

The provider module owns persisted discovery history in existing settings
storage. Discovery binds the provider incarnation, endpoint, credential digest,
authentication mode and protocol. A conditional provider-revision lock and request
ordering prevent stale requests from replacing current history. Credentials are
not duplicated into history or returned as discovery metadata.

Successful history survives process restart. Manual model choices are merged and
hidden options filtered at response time. A failed refresh neither replaces a
successful list with fallback data nor advances its timestamp. A changed endpoint
or credential starts a separate identity. The UI reports the last discovery time;
a listed model still needs a successful capability/connection check before formal
use. No model is selected or probed automatically by catalog persistence.

See [provider discovery ownership](../../../server/src/services/settings/providers/README.md).

## Conversation model ownership and capacity

Character conversation sessions persist the provider and model chosen when the
conversation starts. Every later turn reuses that selection, including legacy
novel-character dialogue sessions mirrored into the generic conversation model.
The session model is a routing choice for that conversation; it does not change
the book's default model or any other task route.

Known model capacities belong to the resolved provider, model and service
endpoint together. The LLM factory applies verified official limits only to the
matching official endpoint. Custom gateways and unknown models keep their
configured output allowance and unknown context capacity. Endpoint comparison
includes the protocol, host and path.

Novel-character dialogue prepares the registered prompt and model invocation
once. Its capacity guard estimates tokens from the final rendered messages for
the prepared primary target, then executes the same prepared invocation. A known capacity
limit produces guidance to open another conversation while preserving history.
The guard uses a character estimate and covers the primary target. Fallback
attempts retain their own model configuration and provider error handling.

Both character conversation entry points select the latest twelve messages
using creation time and ID, then render them in chronological order. Context
blocks use content-based estimates so short history can fit alongside character
evidence. Required identity, knowledge boundaries and the current author message
remain intact. Conversation reads retain the complete history. Each send returns
the reply ID saved by that request, including through the legacy dialogue mirror.
