import { prisma } from "../../../db/prisma";
import type { LlmTokenUsageSnapshot } from "../../../llm/usageTracking";

export const BOOK_ANALYSIS_BUDGET_EXCEEDED_CODE = "budget_exceeded";
const DEFAULT_SECTION_RESERVATION_TOKENS = 1_500;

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
  private reservedInFlightTokens = 0;

  constructor(private readonly analysisId: string) {}

  /**
   * Reserves an estimated token slice before launching a concurrent section LLM call
   * so parallel sections cannot stampede past the configured budget ceiling.
   */
  async reserveBeforeSection(estimatedTokens = DEFAULT_SECTION_RESERVATION_TOKENS): Promise<number> {
    const reserve = Math.max(1, Math.floor(estimatedTokens));
    const current = await prisma.bookAnalysis.findUnique({
      where: { id: this.analysisId },
      select: { budgetTokens: true, usedTokens: true },
    });
    if (!current?.budgetTokens) {
      return 0;
    }
    const usedTokens = current.usedTokens ?? 0;
    if (usedTokens >= current.budgetTokens || usedTokens + this.reservedInFlightTokens >= current.budgetTokens) {
      throw new BookAnalysisBudgetExceededError(
        this.analysisId,
        usedTokens + this.reservedInFlightTokens,
        current.budgetTokens,
      );
    }
    const remaining = Math.max(1, current.budgetTokens - usedTokens - this.reservedInFlightTokens);
    const granted = Math.min(reserve, remaining);
    this.reservedInFlightTokens += granted;
    return granted;
  }

  releaseReservation(reservedTokens: number): void {
    if (reservedTokens <= 0) {
      return;
    }
    this.reservedInFlightTokens = Math.max(0, this.reservedInFlightTokens - reservedTokens);
  }

  async onSectionFinished(
    usage: LlmTokenUsageSnapshot | null | undefined,
    reservedTokens = 0,
  ): Promise<void> {
    this.releaseReservation(reservedTokens);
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
