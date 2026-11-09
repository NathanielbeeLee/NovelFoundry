import { prisma } from "../../../db/prisma";
import type { LlmTokenUsageSnapshot } from "../../../llm/usageTracking";

export const BOOK_ANALYSIS_BUDGET_EXCEEDED_CODE = "budget_exceeded";

export class BookAnalysisBudgetExceededError extends Error {
  constructor(
    readonly analysisId: string,
    readonly usedTokens: number,
    readonly budgetTokens: number,
  ) {
    super(`${BOOK_ANALYSIS_BUDGET_EXCEEDED_CODE}: used ${usedTokens} tokens exceeds budget ${budgetTokens}`);
    this.name = "BookAnalysisBudgetExceededError";
  }
}

export function normalizeBookAnalysisBudgetTokens(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  const normalized = Math.floor(value);
  return normalized > 0 ? normalized : null;
}

function readUsageTokens(usage: LlmTokenUsageSnapshot | null | undefined): number {
  if (!usage) {
    return 0;
  }
  return Math.max(0, Math.round(usage.totalTokens));
}

export class BookAnalysisBudgetGuard {
  constructor(private readonly analysisId: string) {}

  async onSectionFinished(usage: LlmTokenUsageSnapshot | null | undefined): Promise<void> {
    const tokenCount = readUsageTokens(usage);
    const select = { budgetTokens: true, usedTokens: true } as const;
    if (tokenCount <= 0) {
      const current = await prisma.bookAnalysis.findUnique({ where: { id: this.analysisId }, select });
      return this.assertWithinBudget(current);
    }
    // Sections and character profiles finish concurrently, so the count must be
    // an atomic increment rather than read-then-write. Prisma's increment
    // leaves NULL as NULL, so a NULL count is first normalized to zero.
    await prisma.bookAnalysis.updateMany({
      where: { id: this.analysisId, usedTokens: null },
      data: { usedTokens: 0 },
    });
    const updated = await prisma.bookAnalysis.update({
      where: { id: this.analysisId },
      data: { usedTokens: { increment: tokenCount } },
      select,
    });
    this.assertWithinBudget(updated);
  }

  private assertWithinBudget(
    updated: { budgetTokens: number | null; usedTokens: number | null } | null,
  ): void {
    if (!updated?.budgetTokens) {
      return;
    }
    const usedTokens = updated.usedTokens ?? 0;
    if (usedTokens > updated.budgetTokens) {
      throw new BookAnalysisBudgetExceededError(this.analysisId, usedTokens, updated.budgetTokens);
    }
  }
}
