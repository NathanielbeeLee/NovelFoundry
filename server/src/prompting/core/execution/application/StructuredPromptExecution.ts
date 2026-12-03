import { executionSignal } from "../../../../platform/db";
import { type BaseMessage, type BaseMessageChunk } from "@langchain/core/messages";
import { getResolvedLLMClientOptionsFromInstance } from "../../../../llm/factory";
import { isLlmRequestBudgetExhausted } from "../../../../llm/requestBudget";
import { parseStructuredLlmRawContentDetailed, type StructuredInvokeResult, type PreparedStructuredInvocation } from "../../../../llm/structuredInvoke";
import { buildStructuredResponseFormat, resolveStructuredOutputProfile, selectStructuredOutputStrategy } from "../../../../llm/structuredOutput";
import { logMemoryUsage } from "../../../../runtime/memoryTelemetry";
import { beginLlmLiveSession, formatLivePrompt } from "../../../../platform/llm/live/llmLiveSession";
import { resolveAdvancedPromptMessages } from "../../../templates/templateRuntime";
import { selectContextBlocks } from "../../contextSelection";
import { recordPromptQualityEvent } from "../../promptQualityTelemetry";
import { appendStructuredOutputHintMessages } from "../../structuredOutputHint";
import type { PromptAsset, PromptExecutionOptions, PromptInvocationMeta, PromptRenderContext, PromptRunResult, PromptStreamRunResult } from "../../promptTypes";
import { buildPromptInvocationMeta, resolvePromptOverlaysForAsset, preparePromptExecution } from "./PromptPreparation";
import { renderStructuredPromptExecution, buildStructuredInvocationRequest, type StructuredPromptExecutionInput, type RenderedStructuredPromptExecution, type PreparedStructuredPromptExecution } from "./StructuredPromptPreparation";
import { resolvePromptMaxTokens, resolveStructuredRepairAttempts, resolveStructuredRepairSourceTokenLimit, resolveStructuredSemanticRetryAttempts, stringifyPromptError, estimateRenderedPromptChars, assertRenderedPromptWithinBudget, markPromptQualityFailure, buildSemanticRetryMessages, applyPromptPostValidate } from "../domain/PromptExecutionPolicy";
import { promptRunnerLLMFactory, promptRunnerStructuredInvoker } from "../infrastructure/PromptExecutionDependencies";
import { logPromptEvent, recordPromptFailure, buildPromptRunResult } from "../infrastructure/PromptExecutionTelemetry";
import { captureStreamOutput } from "../infrastructure/PromptStreamCapture";

type TokenUsageSnapshot = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
} | null | undefined;

function mergeTokenUsage(
  left: TokenUsageSnapshot,
  right: TokenUsageSnapshot,
): { promptTokens: number; completionTokens: number; totalTokens: number } | null {
  if (!left && !right) {
    return null;
  }
  const promptTokens = (left?.promptTokens ?? 0) + (right?.promptTokens ?? 0);
  const completionTokens = (left?.completionTokens ?? 0) + (right?.completionTokens ?? 0);
  const totalTokens = (left?.totalTokens ?? 0) + (right?.totalTokens ?? 0);
  return {
    promptTokens,
    completionTokens,
    totalTokens: totalTokens > 0 ? totalTokens : promptTokens + completionTokens,
  };
}

export async function resolveStructuredOutput<I, O, R = O>(input: {
  asset: PromptAsset<I, O, R>;
  promptInput: I;
  context: PromptRenderContext;
  baseMessages: BaseMessage[];
  outputSchema: NonNullable<PromptAsset<I, O, R>["outputSchema"]>;
  initialResult: StructuredInvokeResult<R>;
  options?: PromptExecutionOptions;
  preparedInvocation?: PreparedStructuredInvocation;
}): Promise<{
  output: O;
  invocation: PromptInvocationMeta;
  postValidateFailureRecovered: boolean;
  tokenUsage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
}> {
  const asset = input.asset as PromptAsset<unknown, unknown, unknown>;
  let currentMessages = input.baseMessages;
  let currentResult = input.initialResult;
  let totalRepairAttempts = currentResult.repairAttempts;
  let repairUsed = currentResult.repairUsed;
  let totalTokenUsage = mergeTokenUsage(null, currentResult.tokenUsage);
  let semanticRetryAttempts = 0;
  const maxSemanticRetryAttempts = resolveStructuredSemanticRetryAttempts(asset);

  while (true) {
    try {
      const output = applyPromptPostValidate({
        asset: input.asset,
        promptInput: input.promptInput,
        context: input.context,
        rawOutput: currentResult.data,
      });
      return {
        output,
        invocation: buildPromptInvocationMeta(
          asset,
          input.context,
          repairUsed,
          totalRepairAttempts,
          semanticRetryAttempts > 0,
          semanticRetryAttempts,
          input.options,
        ),
        postValidateFailureRecovered: false,
        tokenUsage: totalTokenUsage,
      };
    } catch (error) {
      if (isLlmRequestBudgetExhausted(error)) throw error;
      if (semanticRetryAttempts >= maxSemanticRetryAttempts) {
        if (input.asset.postValidateFailureRecovery) {
          logPromptEvent({
            event: "semantic_retry_recovered",
            asset: asset as PromptAsset<unknown, unknown, unknown>,
            context: input.context,
            provider: input.options?.provider,
            model: input.options?.model,
            attempt: semanticRetryAttempts,
            validationError: stringifyPromptError(error),
          });
          recordPromptQualityEvent({
            event: "semantic_retry_recovered",
            promptId: asset.id,
            promptVersion: asset.version,
            taskType: asset.taskType,
            mode: asset.mode,
            provider: input.options?.provider,
            model: input.options?.model,
            stage: input.options?.stage,
            entrypoint: input.options?.entrypoint,
            estimatedInputTokens: input.context.estimatedInputTokens,
            semanticRetryUsed: semanticRetryAttempts > 0,
            semanticRetryAttempts,
            postValidateFailureRecovered: true,
          });
          return {
            output: input.asset.postValidateFailureRecovery({
              promptInput: input.promptInput,
              context: input.context,
              rawOutput: currentResult.data,
              validationError: stringifyPromptError(error),
              semanticRetryAttempts,
            }),
            invocation: buildPromptInvocationMeta(
              asset,
              input.context,
              repairUsed,
              totalRepairAttempts,
              semanticRetryAttempts > 0,
              semanticRetryAttempts,
              input.options,
            ),
            postValidateFailureRecovered: true,
            tokenUsage: totalTokenUsage,
          };
        }
        throw markPromptQualityFailure(error, "post_validate_failed");
      }

      semanticRetryAttempts += 1;
      recordPromptQualityEvent({
        event: "semantic_retry_start",
        promptId: asset.id,
        promptVersion: asset.version,
        taskType: asset.taskType,
        mode: asset.mode,
        provider: input.options?.provider,
        model: input.options?.model,
        stage: input.options?.stage,
        entrypoint: input.options?.entrypoint,
        estimatedInputTokens: input.context.estimatedInputTokens,
        semanticRetryUsed: true,
        semanticRetryAttempts,
      });
      logPromptEvent({
        event: "semantic_retry_start",
        asset: asset as PromptAsset<unknown, unknown, unknown>,
        context: input.context,
        provider: input.options?.provider,
        model: input.options?.model,
        attempt: semanticRetryAttempts,
        validationError: stringifyPromptError(error),
      });
      currentMessages = buildSemanticRetryMessages({
        asset: input.asset,
        promptInput: input.promptInput,
        context: input.context,
        baseMessages: currentMessages,
        parsedOutput: currentResult.data,
        validationError: stringifyPromptError(error),
        attempt: semanticRetryAttempts,
      });
      assertRenderedPromptWithinBudget(asset, estimateRenderedPromptChars(currentMessages));
      currentResult = await promptRunnerStructuredInvoker<R>({
        label: `${input.asset.id}@${input.asset.version}#semantic-retry-${semanticRetryAttempts}`,
        provider: input.options?.provider,
        model: input.options?.model,
        temperature: input.options?.temperature,
        reasoningEnabled: input.options?.reasoningEnabled,
        maxTokens: resolvePromptMaxTokens(input.asset as PromptAsset<unknown, unknown, unknown>, input.options),
        maxTokensCap: input.asset.maxOutputTokens,
        timeoutMs: input.options?.timeoutMs,
        signal: input.options?.signal,
        taskType: input.asset.taskType,
        messages: currentMessages,
        schema: input.outputSchema,
        preparedInvocation: input.preparedInvocation,
        maxRepairAttempts: resolveStructuredRepairAttempts(asset),
        maxRepairSourceTokens: resolveStructuredRepairSourceTokenLimit(asset),
        promptMeta: buildPromptInvocationMeta(
          asset,
          input.context,
          repairUsed,
          totalRepairAttempts,
          true,
          semanticRetryAttempts,
          input.options,
        ),
      });
      logPromptEvent({
        event: "semantic_retry_done",
        asset: asset as PromptAsset<unknown, unknown, unknown>,
        context: input.context,
        provider: input.options?.provider,
        model: input.options?.model,
        attempt: semanticRetryAttempts,
      });
      recordPromptQualityEvent({
        event: "semantic_retry_done",
        promptId: asset.id,
        promptVersion: asset.version,
        taskType: asset.taskType,
        mode: asset.mode,
        provider: input.options?.provider,
        model: input.options?.model,
        stage: input.options?.stage,
        entrypoint: input.options?.entrypoint,
        estimatedInputTokens: input.context.estimatedInputTokens,
        repairUsed: currentResult.repairUsed,
        repairAttempts: currentResult.repairAttempts,
        semanticRetryUsed: true,
        semanticRetryAttempts,
      });
      totalRepairAttempts += currentResult.repairAttempts;
      repairUsed = repairUsed || currentResult.repairUsed;
      totalTokenUsage = mergeTokenUsage(totalTokenUsage, currentResult.tokenUsage);
    }
  }
}

export async function runStructuredPrompt<I, O, R = O>(input: StructuredPromptExecutionInput<I, O, R>): Promise<PromptRunResult<O>> {
  return executeRenderedStructuredPrompt(await renderStructuredPromptExecution(input));
}

export async function runPreparedStructuredPrompt<I, O, R = O>(prepared: PreparedStructuredPromptExecution<I, O, R>): Promise<PromptRunResult<O>> {
  return executeRenderedStructuredPrompt(prepared, prepared.preparedInvocation);
}

async function executeRenderedStructuredPrompt<I, O, R = O>(
  input: RenderedStructuredPromptExecution<I, O, R>,
  preparedInvocation?: PreparedStructuredInvocation,
): Promise<PromptRunResult<O>> {
  input = { ...input, options: { ...input.options, signal: executionSignal(input.options?.signal) } };
  const prepared = input;
  const messages = prepared.messages;
  const outputSchema = input.asset.outputSchema!;
  logPromptEvent({
    event: "started",
    asset: input.asset as PromptAsset<unknown, unknown, unknown>,
    context: prepared.context,
    provider: input.options?.provider,
    model: input.options?.model,
  });
  const startedAt = Date.now();
  const renderedPromptChars = estimateRenderedPromptChars(messages);
  try {
    assertRenderedPromptWithinBudget(
      input.asset as PromptAsset<unknown, unknown, unknown>,
      renderedPromptChars,
    );
    const result = await promptRunnerStructuredInvoker<R>({
      ...buildStructuredInvocationRequest(prepared), preparedInvocation,
    });
    logMemoryUsage({
      event: "structured_invoke_done",
      component: "runStructuredPrompt",
      taskId: input.options?.taskId,
      novelId: input.options?.novelId,
      chapterId: input.options?.chapterId,
      volumeId: input.options?.volumeId,
      stage: input.options?.stage,
      itemKey: input.options?.itemKey,
      scope: input.options?.scope ?? input.options?.triggerReason,
      entrypoint: input.options?.entrypoint,
      promptId: input.asset.id,
      promptVersion: input.asset.version,
      provider: input.options?.provider,
      model: input.options?.model,
      renderedPromptChars,
    });
    const resolved = await resolveStructuredOutput({
      asset: input.asset,
      promptInput: input.promptInput,
      context: prepared.context,
      baseMessages: messages,
      outputSchema,
      initialResult: result,
      options: input.options,
      preparedInvocation,
    });
    logMemoryUsage({
      event: "before_prompt_result_return",
      component: "runStructuredPrompt",
      taskId: input.options?.taskId,
      novelId: input.options?.novelId,
      chapterId: input.options?.chapterId,
      volumeId: input.options?.volumeId,
      stage: input.options?.stage,
      itemKey: input.options?.itemKey,
      scope: input.options?.scope ?? input.options?.triggerReason,
      entrypoint: input.options?.entrypoint,
      promptId: input.asset.id,
      promptVersion: input.asset.version,
      provider: input.options?.provider,
      model: input.options?.model,
      renderedPromptChars,
    });
    return buildPromptRunResult({
      asset: input.asset as PromptAsset<unknown, unknown, unknown>,
      output: resolved.output,
      context: prepared.context,
      provider: input.options?.provider,
      model: input.options?.model,
      latencyMs: Date.now() - startedAt,
      invocation: resolved.invocation,
      renderedPromptChars,
      tokenUsage: resolved.tokenUsage,
      postValidateFailureRecovered: resolved.postValidateFailureRecovered,
    });
  } catch (error) {
    recordPromptFailure({
      asset: input.asset as PromptAsset<unknown, unknown, unknown>,
      context: prepared.context,
      invocation: prepared.invocation,
      provider: input.options?.provider,
      model: input.options?.model,
      latencyMs: Date.now() - startedAt,
      renderedPromptChars,
      error,
    });
    throw error;
  }
}

export async function streamStructuredPrompt<I, O, R = O>(input: {
  asset: PromptAsset<I, O, R>;
  promptInput: I;
  contextBlocks?: Parameters<typeof selectContextBlocks>[0];
  options?: PromptExecutionOptions;
}): Promise<PromptStreamRunResult<O>> {
  input = { ...input, options: { ...input.options, signal: executionSignal(input.options?.signal) } };
  if (input.asset.mode !== "structured" || !input.asset.outputSchema) {
    throw new Error(`Prompt asset ${input.asset.id}@${input.asset.version} is not a structured prompt.`);
  }

  const outputSchema = input.asset.outputSchema;
  const overlays = await resolvePromptOverlaysForAsset({
    asset: input.asset as PromptAsset<unknown, unknown, unknown>,
    contextBlocks: input.contextBlocks,
    options: input.options,
  });
  const prepared = preparePromptExecution({
    ...input,
    contextBlocks: overlays.blocks,
    resolvedSlots: overlays.resolvedSlots,
  });
  const templateMessages = await resolveAdvancedPromptMessages({
    asset: input.asset,
    promptInput: input.promptInput,
    context: prepared.context,
    officialMessages: prepared.messages,
    novelId: input.options?.novelId,
  });
  const messages = templateMessages === prepared.messages ? prepared.messages : appendStructuredOutputHintMessages({
    asset: input.asset,
    promptInput: input.promptInput,
    context: prepared.context,
    messages: templateMessages,
  });
  const startedAt = Date.now();
  const renderedPromptChars = estimateRenderedPromptChars(messages);
  const liveSession = beginLlmLiveSession({
    label: input.asset.id + "@" + input.asset.version,
    mode: "structured",
    promptMeta: prepared.invocation,
    provider: input.options?.provider,
    model: input.options?.model,
    promptText: formatLivePrompt(messages),
  });
  let captured: ReturnType<typeof captureStreamOutput>;
  let strategy!: ReturnType<typeof selectStructuredOutputStrategy>;
  let resolvedLLM: ReturnType<typeof getResolvedLLMClientOptionsFromInstance>;
  let profile!: ReturnType<typeof resolveStructuredOutputProfile>;
  try {
    assertRenderedPromptWithinBudget(input.asset as PromptAsset<unknown, unknown, unknown>, renderedPromptChars);
    const llm = await promptRunnerLLMFactory(input.options?.provider, {
      fallbackProvider: "deepseek",
      model: input.options?.model,
      temperature: input.options?.temperature,
      reasoningEnabled: input.options?.reasoningEnabled,
      maxTokens: resolvePromptMaxTokens(input.asset as PromptAsset<unknown, unknown, unknown>, input.options),
      timeoutMs: input.options?.timeoutMs,
      taskType: input.asset.taskType,
      promptMeta: prepared.invocation,
      executionMode: "structured",
    });
    resolvedLLM = getResolvedLLMClientOptionsFromInstance(llm);
    profile = resolvedLLM?.structuredProfile ?? resolveStructuredOutputProfile({
      provider: resolvedLLM?.provider ?? input.options?.provider ?? "deepseek",
      model: resolvedLLM?.model ?? input.options?.model,
      baseURL: resolvedLLM?.baseURL,
      requestProtocol: resolvedLLM?.requestProtocol,
      executionMode: "structured",
    });
    strategy = resolvedLLM?.structuredStrategy ?? selectStructuredOutputStrategy(profile, outputSchema);
    const invokeOptions: Record<string, unknown> = {};
    const responseFormat = buildStructuredResponseFormat({
      strategy,
      schema: outputSchema,
      label: `${input.asset.id}@${input.asset.version}`,
    });
    if (responseFormat) {
      invokeOptions.response_format = responseFormat;
    }
    if (input.options?.signal) {
      invokeOptions.signal = input.options.signal;
    }
    liveSession.phase("streaming", "模型正在返回结构化结果");
    const rawStream = await llm.stream(messages, invokeOptions);
    captured = captureStreamOutput(rawStream as AsyncIterable<BaseMessageChunk>, (content) => liveSession.delta(content), (reasoning) => liveSession.reasoning(reasoning));
  } catch (error) {
    liveSession.fail(error);
    recordPromptFailure({
      asset: input.asset as PromptAsset<unknown, unknown, unknown>,
      context: prepared.context,
      invocation: prepared.invocation,
      provider: input.options?.provider,
      model: input.options?.model,
      latencyMs: Date.now() - startedAt,
      renderedPromptChars,
      error,
    });
    throw error;
  }

  return {
    stream: captured.stream,
    complete: captured.completedText.then(async (rawContent) => {
      liveSession.phase("validating", "正在检查生成结果");
      let repairStarted = false;
      const parsed = await parseStructuredLlmRawContentDetailed({
        rawContent,
        schema: outputSchema,
        provider: input.options?.provider,
        model: input.options?.model,
        temperature: input.options?.temperature,
        reasoningEnabled: input.options?.reasoningEnabled,
        maxTokens: resolvePromptMaxTokens(input.asset as PromptAsset<unknown, unknown, unknown>, input.options),
        timeoutMs: input.options?.timeoutMs,
        signal: input.options?.signal,
        taskType: input.asset.taskType,
        label: `${input.asset.id}@${input.asset.version}`,
        maxRepairSourceTokens: resolveStructuredRepairSourceTokenLimit(input.asset as PromptAsset<unknown, unknown, unknown>),
        tokenUsage: await captured.completedUsage,
        authMode: resolvedLLM?.authMode,
        requestProtocol: resolvedLLM?.requestProtocol,
        maxRepairAttempts: resolveStructuredRepairAttempts(input.asset as PromptAsset<unknown, unknown, unknown>),
        promptMeta: prepared.invocation,
        onRepairOutputDelta: (content) => {
          if (!repairStarted) {
            repairStarted = true;
            liveSession.phase("repairing", "正在修复生成结果");
          }
          liveSession.delta(content);
        },
        strategy,
        profile,
      });
      const resolved = await resolveStructuredOutput({
        asset: input.asset,
        promptInput: input.promptInput,
        context: prepared.context,
        baseMessages: messages,
        outputSchema,
        initialResult: parsed,
        options: input.options,
      });
      const result = buildPromptRunResult({
        asset: input.asset as PromptAsset<unknown, unknown, unknown>,
        output: resolved.output,
        context: prepared.context,
        provider: input.options?.provider,
        model: input.options?.model,
        latencyMs: Date.now() - startedAt,
        invocation: resolved.invocation,
        renderedPromptChars,
        tokenUsage: await captured.completedUsage.catch(() => null),
        postValidateFailureRecovered: resolved.postValidateFailureRecovered,
      });
      liveSession.usage(result.meta.tokenUsage ? { ...result.meta.tokenUsage, reasoningTokens: result.meta.tokenUsage.reasoningTokens ?? null } : null);
      liveSession.complete();
      return result;
    }).catch((error) => {
      liveSession.fail(error);
      recordPromptFailure({
        asset: input.asset as PromptAsset<unknown, unknown, unknown>,
        context: prepared.context,
        invocation: prepared.invocation,
        provider: input.options?.provider,
        model: input.options?.model,
        latencyMs: Date.now() - startedAt,
        renderedPromptChars,
        error,
      });
      throw error;
    }),
    context: prepared.context,
    invocation: prepared.invocation,
  };
}
