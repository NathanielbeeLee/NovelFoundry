import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import { getProviderDefaultBaseUrl, normalizeBaseURL } from "./providers";

export interface ModelCapacity {
  provider: LLMProvider;
  model: string;
  contextTokens: number | null;
  outputTokens: number | null;
  confidence: "official" | "conservative";
}

const OFFICIAL_CAPACITIES: Record<string, { contextTokens: number; outputTokens: number }> = {
  "openai:gpt-4o": { contextTokens: 128_000, outputTokens: 16_384 },
  "openai:gpt-4o-mini": { contextTokens: 128_000, outputTokens: 16_384 },
  "anthropic:claude-3-5-sonnet-20241022": { contextTokens: 200_000, outputTokens: 8_192 },
  "anthropic:claude-3-7-sonnet-20250219": { contextTokens: 200_000, outputTokens: 8_192 },
  "gemini:gemini-2.5-flash": { contextTokens: 1_048_576, outputTokens: 65_536 },
};

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function matchesOfficialEndpoint(provider: LLMProvider, baseURL: string): boolean {
  const endpoint = getProviderDefaultBaseUrl(provider);
  if (!endpoint) return false;
  try {
    return normalizeBaseURL(new URL(baseURL).href) === endpoint;
  } catch {
    return false;
  }
}

export function resolveModelCapacity(provider: LLMProvider, model: string, baseURL: string): ModelCapacity {
  const normalizedModel = model.trim();
  const official = OFFICIAL_CAPACITIES[`${provider}:${normalizedModel}`];
  if (official && matchesOfficialEndpoint(provider, baseURL)) {
    return { provider, model: normalizedModel, ...official, confidence: "official" };
  }
  return {
    provider,
    model: normalizedModel,
    contextTokens: null,
    outputTokens: null,
    confidence: "conservative",
  };
}

export function capOutputTokens(requested: number | undefined, capacity: ModelCapacity): number | undefined {
  if (!positiveInteger(requested)) return requested;
  if (!positiveInteger(capacity.outputTokens)) return requested;
  return Math.min(requested, capacity.outputTokens);
}

export function resolveInputBudget(capacity: ModelCapacity, requestedOutputTokens: number): number | null {
  if (!positiveInteger(capacity.contextTokens) || !positiveInteger(requestedOutputTokens)) return null;
  const available = capacity.contextTokens - requestedOutputTokens;
  if (available <= 0) return null;
  return Math.max(1, Math.floor(available * 0.9));
}
