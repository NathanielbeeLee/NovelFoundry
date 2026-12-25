import type { PromptContextBlock, PromptContextCacheTier } from "./promptTypes";

const STABLE_PREFIX_GROUPS = new Set([
  "writing_platform",
  "book_contract",
  "production_foundation",
  "macro_constraints",
  "world_rules",
  "story_world",
  "book_bible",
  "style_profile",
  "continuation_rules",
  "character_roster_static",
  "genre_rules",
  "volume_skeleton",
]);

const DELIMITED_ENVELOPE_PATTERN = /^<([a-zA-Z][a-zA-Z0-9_-]*)([^>]*)>\n?([\s\S]*?)\n?<\/\1>$/;

export function classifyContextBlockCacheTier(block: Pick<PromptContextBlock, "group" | "cacheTier">): PromptContextCacheTier {
  if (block.cacheTier) {
    return block.cacheTier;
  }
  return STABLE_PREFIX_GROUPS.has(block.group) ? "stable_prefix" : "chapter_dynamic";
}

export function estimateTextTokens(text: string): number {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return 0;
  }
  return Math.max(1, Math.ceil(normalized.length / 4));
}

function escapeForgedClosingTag(text: string, tagName: string): string {
  const closingPattern = new RegExp(`</\\s*${tagName}\\s*>`, "gi");
  return text.replace(closingPattern, `[/${tagName}]`);
}

function formatAttributes(attributes?: Record<string, string>): string {
  if (!attributes) {
    return "";
  }
  const entries = Object.entries(attributes)
    .map(([key, value]) => {
      const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, "");
      const safeValue = String(value).replace(/["<>]/g, "").trim();
      return safeKey && safeValue ? `${safeKey}="${safeValue}"` : "";
    })
    .filter(Boolean);
  return entries.length > 0 ? ` ${entries.join(" ")}` : "";
}

/**
 * TRIM-THEN-DELIMIT invariant:
 * Sanitizes forged closing tags and trims untrusted prose/notes/RAG excerpts
 * to fit `maxChars` (reserving exact delimiter overhead upfront) BEFORE wrapping
 * in balanced `<tagName>...</tagName>` delimiters so truncation can never slice
 * a closing delimiter tag.
 */
export function trimThenDelimitUntrustedText(input: {
  text: string;
  maxChars: number;
  tagName?: string;
  attributes?: Record<string, string>;
}): string {
  const tagName = (input.tagName ?? "untrusted_data").replace(/[^a-zA-Z0-9_-]/g, "") || "untrusted_data";
  const openTag = `<${tagName}${formatAttributes(input.attributes)}>`;
  const closeTag = `</${tagName}>`;
  const sanitized = escapeForgedClosingTag(input.text.trim(), tagName);
  const overhead = openTag.length + closeTag.length + 2; // two newlines
  const bodyBudget = Math.max(0, Math.floor(input.maxChars) - overhead);
  if (bodyBudget <= 0 || !sanitized) {
    return `${openTag}\n\n${closeTag}`;
  }
  if (sanitized.length <= bodyBudget) {
    return `${openTag}\n${sanitized}\n${closeTag}`;
  }
  const marker = "\n[content truncated]\n";
  if (bodyBudget <= marker.length + 8) {
    return `${openTag}\n${sanitized.slice(0, bodyBudget).trimEnd()}\n${closeTag}`;
  }
  const innerBudget = bodyBudget - marker.length;
  const headChars = Math.max(1, Math.floor(innerBudget * 0.65));
  const tailChars = Math.max(1, innerBudget - headChars);
  const trimmed = `${sanitized.slice(0, headChars).trimEnd()}${marker}${sanitized.slice(-tailChars).trimStart()}`;
  return `${openTag}\n${trimmed}\n${closeTag}`;
}

export function createContextBlock(input: {
  id: string;
  group: string;
  priority: number;
  required?: boolean;
  content: string;
  conflictGroup?: string;
  freshness?: number;
  allowSummary?: boolean;
  cacheTier?: PromptContextCacheTier;
}): PromptContextBlock {
  return {
    id: input.id,
    group: input.group,
    priority: input.priority,
    required: input.required ?? false,
    content: input.content.trim(),
    estimatedTokens: estimateTextTokens(input.content),
    conflictGroup: input.conflictGroup,
    freshness: input.freshness,
    allowSummary: input.allowSummary ?? true,
    ...(input.cacheTier ? { cacheTier: input.cacheTier } : {}),
  };
}

export function summarizeContextBlock(block: PromptContextBlock, maxTokens: number): PromptContextBlock | null {
  if (!block.allowSummary || maxTokens <= 0) {
    return null;
  }

  if (block.estimatedTokens <= maxTokens) {
    return block;
  }

  const source = block.content.trim();
  const envelopeMatch = source.match(DELIMITED_ENVELOPE_PATTERN);
  if (envelopeMatch) {
    const [, tagName, rawAttrs, innerBody] = envelopeMatch;
    const openTag = `<${tagName}${rawAttrs}>`;
    const closeTag = `</${tagName}>`;
    const marker = "[context summarized: middle omitted]";
    const overheadTokens = estimateTextTokens(`${openTag}\n${marker}\n${closeTag}`);
    const available = Math.max(2, maxTokens - overheadTokens);
    const headChars = Math.max(1, Math.floor(available / 2) * 4);
    const tailChars = Math.max(1, (available - Math.floor(available / 2)) * 4);
    const safeInner = escapeForgedClosingTag(innerBody.trim(), tagName);
    const summarizedBody = safeInner.length <= headChars + tailChars
      ? safeInner
      : `${safeInner.slice(0, headChars).trimEnd()}\n${marker}\n${safeInner.slice(-tailChars).trimStart()}`;
    const content = `${openTag}\n${summarizedBody}\n${closeTag}`;
    return {
      ...block,
      content,
      estimatedTokens: estimateTextTokens(content),
    };
  }

  const marker = "[context summarized: middle omitted]";
  const markerTokens = estimateTextTokens(marker);
  const available = Math.max(2, maxTokens - markerTokens);
  const headBudget = Math.max(1, Math.floor(available / 2));
  const tailBudget = Math.max(1, available - headBudget);
  const headChars = Math.max(1, headBudget * 4);
  const tailChars = Math.max(1, tailBudget * 4);
  const head = source.slice(0, headChars).trimEnd();
  const tail = source.slice(-tailChars).trimStart();

  const content = `${head}\n${marker}\n${tail}`;
  return {
    ...block,
    content,
    estimatedTokens: estimateTextTokens(content),
  };
}

export function buildCompressionLog(
  blocks: PromptContextBlock[],
  totalBudgetTokens: number,
): { dropped: string[]; summarized: string[]; usedTokens: number; budgetTokens: number } {
  let used = 0;
  const dropped: string[] = [];
  const summarized: string[] = [];
  const sorted = [...blocks].sort((a, b) => b.priority - a.priority);
  for (const block of sorted) {
    if (used + block.estimatedTokens <= totalBudgetTokens) {
      used += block.estimatedTokens;
      continue;
    }

    const remaining = Math.max(0, totalBudgetTokens - used);
    const summarizedBlock = summarizeContextBlock(block, remaining);
    if (summarizedBlock && used + summarizedBlock.estimatedTokens <= totalBudgetTokens) {
      if (summarizedBlock !== block && !summarized.includes(block.id)) {
        summarized.push(block.id);
      }
      used += summarizedBlock.estimatedTokens;
      continue;
    }

    if (!block.required) {
      dropped.push(block.id);
    } else {
      used += block.estimatedTokens;
    }
  }
  return { dropped, summarized, usedTokens: used, budgetTokens: totalBudgetTokens };
}
