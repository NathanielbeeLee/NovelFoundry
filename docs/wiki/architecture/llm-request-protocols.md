# LLM Request Protocols

The LLM layer supports explicit OpenAI Responses, OpenAI-compatible Chat Completions, and Anthropic-compatible requests. Provider defaults, task overrides, and call-level protocol choices have a documented precedence.

Connection probes test the protocol that will actually be used. Responses compatibility normalizes incomplete gateway events without inventing missing content. Formal writing requests do not silently replay through another protocol.

## Provider reasoning controls

The reasoning policy maps configured preferences to provider-specific request
fields. For the built-in Ollama provider, disabling thinking sends
`reasoning_effort: "none"` through its OpenAI-compatible client. Enabling it leaves
the effort unspecified so the selected model retains its default. Do not infer
an Ollama provider from a custom endpoint URL or send the native `think` field
through Chat Completions. Support for the control depends on the Ollama version
and selected model.

For other reasoning-capable providers and protocols:

- **Anthropic-compatible clients** (`AnthropicClient`) forward normalized
  `modelKwargs` (such as `thinking: { type: "disabled" }`) directly into the
  request payload rather than dropping provider-specific reasoning controls.
- **DeepSeek** maps disabled thinking to `reasoning: { effort: "none" }` on
  OpenAI Responses requests and `thinking: { type: "disabled" }` (without
  OpenAI-only `reasoning_effort`) on Anthropic-compatible requests.
- **Gemini thinking-required models** (such as Gemini 2.5 / 3 / 4 reasoning
  variants) floor disabled-thinking requests to `reasoning_effort: "low"`
  instead of sending an unsupported disable flag.
- **Plain connectivity probes** (`testPlainConnection`) keep the compact `16`-token
  cap for standard models, disable thinking where supported, and grant thinking
  models extra headroom (`128` tokens, or `256` tokens for thinking-required
  models) so visible output is not crowded out by internal reasoning tokens.
- **Route `maxTokens` precedence**: service call sites pass `fallbackMaxTokens`
  (rather than hardcoding `maxTokens` overrides such as `1600`/`2400`) when they
  only need a safety floor, so an explicit model-route `maxTokens` setting wins.
  Chapter writing logs explicit `output_limit` diagnostics when a model stops
  because of token truncation.

## Prompt-cache and TTFT telemetry

`usageTracking` and `AnthropicClient` extract provider-reported prompt-cache
counters across OpenAI Chat Completions, OpenAI Responses, DeepSeek, and
Anthropic (`cachedPromptTokens` and `cacheCreationTokens`) and record
streaming time-to-first-content-token (`firstContentLatencyMs`) in stream usage
summaries and director stage metadata without requiring schema migrations.

## Request lifetime and concurrency

Provider/model limits count active requests through complete stream consumption,
failure, cancellation or iterator return. Returning a stream object does not end
the request. Queued calls honor their abort signal without starting a provider
request, and permits are released once. Batch adapters that call `invoke` per
item use those individual permits; an additional batch permit would deadlock a
limit of one. LangChain's disabled-stream adapter can reuse its own stream
permit for its single internal invocation.

Logging and usage observers preserve cancellation, iterator return and stream
chunks. Cancellation closes the underlying stream before releasing its permit,
including when the consumer never requested a chunk. A caller that opens a
stream must consume it, cancel it or return its iterator; abandoning a live
stream without any of these actions can retain its permit. Request deadlines
remain a transport guard; they do not replace the caller's ownership of an
unconsumed iterator.

Anthropic-compatible calls retain the timeout and caller abort subscription
through JSON body consumption or streaming completion. `message_stop` confirms
completion; EOF without it is interrupted even if a preceding event contained a
stop reason. Usage and stop-reason chunks remain available to consumers. A
confirmed terminal event closes the body without waiting for the server to close
the socket. Completion, errors, early return and cancellation dispose the
deadline and caller subscription.
