import { prisma } from "../../../db/prisma";
import type { LlmTokenUsageSnapshot } from "../../../llm/usageTracking";

export const BOOK_ANALYSIS_BUDGET_EXCEEDED_CODE = "budget_exceeded";
const DEFAULT_SECTION_RESERVATION_TOKENS = 1_500;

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

export class BookAnalysisBudgetGuard {
  private reservedInFlightTokens = 0;
  private reservationChain: Promise<void> = Promise.resolve();

  constructor(private readonly analysisId: string) {}

  /**
   * Reserves an exact all-or-nothing estimated token slice before launching any
   * paid LLM call (leaf notes, recursive rollup, sections, character extraction,
   * appearance scans, or preview optimization). Refuses launch immediately if
   * remaining budget is smaller than the requested reservation.
   */
  async reserveBeforeSection(estimatedTokens = DEFAULT_SECTION_RESERVATION_TOKENS): Promise<number> {
    const reserve = Math.max(1, Math.floor(estimatedTokens));
    const previous = this.reservationChain;
    let releaseLock!: () => void;
    this.reservationChain = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    await previous;
    try {
      const current = await prisma.bookAnalysis.findUnique({
        where: { id: this.analysisId },
        select: { budgetTokens: true, usedTokens: true },
      });
      if (!current?.budgetTokens) {
        return 0;
      }
      const usedTokens = current.usedTokens ?? 0;
      const projectedTokens = usedTokens + this.reservedInFlightTokens + reserve;
      if (projectedTokens > current.budgetTokens) {
        throw new BookAnalysisBudgetExceededError(
          this.analysisId,
          projectedTokens,
          current.budgetTokens,
        );
      }
      this.reservedInFlightTokens += reserve;
      return reserve;
    } finally {
      releaseLock();
    }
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
    fallbackEstimatedTokens = 0,
  ): Promise<void> {
    this.releaseReservation(reservedTokens);
    const actualTokens = readUsageTokens(usage);
    const select = { budgetTokens: true, usedTokens: true } as const;
    let tokenCount = actualTokens;

    if (tokenCount <= 0) {
      const conservativeCharge = Math.max(0, Math.floor(fallbackEstimatedTokens || reservedTokens));
      const current = await prisma.bookAnalysis.findUnique({ where: { id: this.analysisId }, select });
      if (!current?.budgetTokens || conservativeCharge <= 0) {
        return this.assertWithinBudget(current);
      }
      // Provider omitted usage on a budgeted call: retain conservative charge
      // instead of releasing down to zero so budget limits cannot be bypassed.
      tokenCount = conservativeCharge;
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
