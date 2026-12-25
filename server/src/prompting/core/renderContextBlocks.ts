import { classifyContextBlockCacheTier } from "./contextBudget";
import type { PromptContextBlock, PromptRenderContext } from "./promptTypes";

/**
 * Orders context blocks so cache-stable book-level prefix blocks always precede
 * chapter-dynamic suffix blocks while preserving relative order inside each tier.
 */
export function orderContextBlocksForPrefixCache(blocks: PromptContextBlock[]): PromptContextBlock[] {
  if (blocks.length <= 1) {
    return blocks;
  }
  const stablePrefix: PromptContextBlock[] = [];
  const chapterDynamic: PromptContextBlock[] = [];
  for (const block of blocks) {
    if (classifyContextBlockCacheTier(block) === "stable_prefix") {
      stablePrefix.push(block);
    } else {
      chapterDynamic.push(block);
    }
  }
  return [...stablePrefix, ...chapterDynamic];
}

export function renderSelectedContextBlocks(context: PromptRenderContext, emptyLabel = "none"): string {
  if (context.blocks.length === 0) {
    return emptyLabel;
  }
  return orderContextBlocksForPrefixCache(context.blocks)
    .map((block) => block.content.trim())
    .filter(Boolean)
    .join("\n\n");
}
