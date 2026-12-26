import { prisma } from "../../../db/prisma";
import type { LlmTokenUsageSnapshot } from "../../../llm/usageTracking";

export const BOOK_ANALYSIS_BUDGET_EXCEEDED_CODE = "budget_exceeded";
const DEFAULT_SECTION_RESERVATION_TOKENS = 1_500;

// Process-wide per-analysis serialization chain so multiple BookAnalysisBudgetGuard
// instances (e.g. concurrent HTTP requests for optimize/character/generation)
// never race ahead of each other before the DB conditional CAS update runs.
const analysisReservationChains = new Map<string, Promise<void>>();

export function estimateBookAnalysisCallTokens(
  inputChars: number,
  maxOutputTokens?: number,
): number {
  const safeChars = Math.max(0, Math.floor(inputChars));
  const promptTokens = Math.max(256, Math.ceil(safeChars * 0.75));
  const outputTokens = typeof maxOutputTokens === "number" && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
    ? Math.min(4_000, Math.max(256, Math.floor(maxOutputTokens)))
    : 1_200;
  return Math.max(512, promptTokens + outputTokens);
}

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

async function withAnalysisBudgetLock<T>(analysisId: string, fn: () => Promise<T>): Promise<T> {
  const previous = analysisReservationChains.get(analysisId) ?? Promise.resolve();
  let releaseLock!: () => void;
  const next = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  analysisReservationChains.set(analysisId, next);
  await previous;
  try {
    return await fn();
  } finally {
    releaseLock();
    if (analysisReservationChains.get(analysisId) === next) {
      analysisReservationChains.delete(analysisId);
    }
  }
}

export class BookAnalysisBudgetGuard {
  constructor(private readonly analysisId: string) {}

  /**
   * Performs an all-or-nothing **database-persisted conditional atomic reservation**
   * directly on `BookAnalysis.usedTokens` before launching any paid LLM call.
   * Multiple concurrent HTTP requests, background workers, and separate guard
   * instances all contend on the same DB row so combined in-flight calls can
   * never exceed `budgetTokens`.
   */
  async reserveBeforeSection(estimatedTokens = DEFAULT_SECTION_RESERVATION_TOKENS): Promise<number> {
    const reserve = Math.max(1, Math.floor(estimatedTokens));
    return withAnalysisBudgetLock(this.analysisId, async () => {
      const current = await prisma.bookAnalysis.findUnique({
        where: { id: this.analysisId },
        select: { budgetTokens: true, usedTokens: true },
      });
      if (!current?.budgetTokens) {
        return 0;
      }

      if (current.usedTokens === null) {
        await prisma.bookAnalysis.updateMany({
          where: { id: this.analysisId, usedTokens: null },
          data: { usedTokens: 0 },
        });
      }

      const maxAllowedBeforeReserve = current.budgetTokens - reserve;
      const currentUsed = current.usedTokens ?? 0;
      if (maxAllowedBeforeReserve < 0 || currentUsed > maxAllowedBeforeReserve) {
        throw new BookAnalysisBudgetExceededError(
          this.analysisId,
          currentUsed + reserve,
          current.budgetTokens,
        );
      }

      const claimed = await prisma.bookAnalysis.updateMany({
        where: {
          id: this.analysisId,
          budgetTokens: { not: null },
          usedTokens: { lte: maxAllowedBeforeReserve },
        },
        data: {
          usedTokens: { increment: reserve },
        },
      });
      if (claimed.count === 0) {
        const latest = await prisma.bookAnalysis.findUnique({
          where: { id: this.analysisId },
          select: { budgetTokens: true, usedTokens: true },
        });
        const latestBudget = latest?.budgetTokens ?? current.budgetTokens;
        const latestUsed = latest?.usedTokens ?? currentUsed;
        throw new BookAnalysisBudgetExceededError(
          this.analysisId,
          latestUsed + reserve,
          latestBudget,
        );
      }
      return reserve;
    });
  }

  /**
   * Refunds a DB-persisted reservation ONLY when the paid LLM call was never
   * completed (e.g., failed before receiving a model response).
   */
  async releaseReservation(reservedTokens: number): Promise<void> {
    if (reservedTokens <= 0) {
      return;
    }
    await withAnalysisBudgetLock(this.analysisId, async () => {
      await this.decrementUsedTokensLocked(reservedTokens);
    });
  }

  /**
   * Settles a completed paid LLM call immediately upon provider response.
   * - If tokens were reserved in DB (`reservedTokens > 0`), adjusts by the exact
   *   delta `effectiveCharge - reservedTokens`. When the provider omits usage,
   *   `effectiveCharge = max(reservedTokens, fallbackEstimatedTokens)` so the
   *   conservative reservation is retained (never refunded down to zero).
   * - If `reservedTokens === 0` (direct/unreserved call or unlimited budget),
   *   atomically increments actual usage when `> 0`.
   */
  async onSectionFinished(
    usage: LlmTokenUsageSnapshot | null | undefined,
    reservedTokens = 0,
    fallbackEstimatedTokens = 0,
  ): Promise<void> {
    const actualTokens = readUsageTokens(usage);
    const select = { budgetTokens: true, usedTokens: true } as const;

    await withAnalysisBudgetLock(this.analysisId, async () => {
      if (reservedTokens > 0) {
        const effectiveCharge = actualTokens > 0
          ? actualTokens
          : Math.max(reservedTokens, Math.floor(fallbackEstimatedTokens));
        const delta = effectiveCharge - reservedTokens;
        if (delta === 0) {
          const current = await prisma.bookAnalysis.findUnique({ where: { id: this.analysisId }, select });
          this.assertWithinBudget(current);
          return;
        }
        if (delta > 0) {
          const updated = await prisma.bookAnalysis.update({
            where: { id: this.analysisId },
            data: { usedTokens: { increment: delta } },
            select,
          });
          this.assertWithinBudget(updated);
          return;
        }
        await this.decrementUsedTokensLocked(Math.abs(delta));
        const current = await prisma.bookAnalysis.findUnique({ where: { id: this.analysisId }, select });
        this.assertWithinBudget(current);
        return;
      }

      let tokenCount = actualTokens;
      if (tokenCount <= 0) {
        const conservativeCharge = Math.max(0, Math.floor(fallbackEstimatedTokens));
        const current = await prisma.bookAnalysis.findUnique({ where: { id: this.analysisId }, select });
        if (!current?.budgetTokens || conservativeCharge <= 0) {
          this.assertWithinBudget(current);
          return;
        }
        tokenCount = conservativeCharge;
      }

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
    });
  }

  private async decrementUsedTokensLocked(amount: number): Promise<void> {
    const releaseAmount = Math.floor(amount);
    if (releaseAmount <= 0) {
      return;
    }
    const current = await prisma.bookAnalysis.findUnique({
      where: { id: this.analysisId },
      select: { usedTokens: true },
    });
    if (!current || current.usedTokens === null) {
      return;
    }
    const nextUsed = Math.max(0, current.usedTokens - releaseAmount);
    const refund = current.usedTokens - nextUsed;
    if (refund <= 0) {
      return;
    }
    await prisma.bookAnalysis.updateMany({
      where: { id: this.analysisId, usedTokens: { gte: refund } },
      data: { usedTokens: { decrement: refund } },
    });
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
