import type { PromptContextBlock } from "./promptTypes";

export function estimateTextTokens(text: string): number {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return 0;
  }
  return Math.max(1, Math.ceil(normalized.length / 4));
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
  };
}

export function summarizeContextBlock(block: PromptContextBlock, maxTokens: number): PromptContextBlock | null {
  if (!block.allowSummary || maxTokens <= 0) {
    return null;
  }

  const marker = "[context summarized: middle omitted]";
  const markerTokens = estimateTextTokens(marker);
  const available = Math.max(2, maxTokens - markerTokens);
  const headBudget = Math.max(1, Math.floor(available / 2));
  const tailBudget = Math.max(1, available - headBudget);
  const source = block.content.trim();
  const headChars = Math.max(1, headBudget * 4);
  const tailChars = Math.max(1, tailBudget * 4);
  const head = source.slice(0, headChars).trimEnd();
  const tail = source.slice(-tailChars).trimStart();

  if (block.estimatedTokens <= maxTokens) {
    return block;
  }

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
