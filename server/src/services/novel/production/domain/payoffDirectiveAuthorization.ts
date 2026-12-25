import {
  normalizeChapterPayoffPlans,
  type CanonicalPayoffState,
  type ChapterPayoffDirective,
  type ChapterPayoffPlan,
} from "@novelfoundry/shared/types/canonicalState";

function normalizeForBoundaryMatch(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

export function isClosedPayoffStatus(status: string | null | undefined): boolean {
  const normalized = (status ?? "").trim().toLowerCase();
  return normalized === "paid_off" || normalized === "failed";
}

export function dedupeCanonicalPayoffs(payoffs: CanonicalPayoffState[]): CanonicalPayoffState[] {
  const seen = new Set<string>();
  const unique: CanonicalPayoffState[] = [];
  for (const payoff of payoffs) {
    const key = payoff.ledgerKey?.trim()
      || payoff.id?.trim()
      || normalizeForBoundaryMatch(payoff.title);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(payoff);
  }
  return unique;
}

export function resolveForbiddenRevealForPayoff(
  payoff: CanonicalPayoffState,
  protectedSecrets: string[],
): string | null {
  const haystack = normalizeForBoundaryMatch(`${payoff.title}\n${payoff.summary}\n${payoff.statusReason ?? ""}`);
  return protectedSecrets.find((secret) => {
    const normalized = normalizeForBoundaryMatch(secret);
    return normalized.length > 0 && haystack.includes(normalized);
  }) ?? null;
}

function buildFallbackOperation(
  payoff: CanonicalPayoffState,
  chapterOrder: number,
): Exclude<ChapterPayoffDirective["operation"], "partial_reveal" | "payoff" | "forbid"> {
  const targetStart = payoff.targetStartChapterOrder;
  if (payoff.currentStatus === "setup") {
    return typeof targetStart === "number" && targetStart <= chapterOrder ? "touch" : "seed";
  }
  if (payoff.currentStatus === "hinted") {
    return "touch";
  }
  if (payoff.currentStatus === "pending_payoff" || payoff.currentStatus === "overdue") {
    return "pressure";
  }
  return "touch";
}

export interface ResolvePayoffDirectivesInput {
  chapterOrder: number;
  overduePayoffs: CanonicalPayoffState[];
  urgentPayoffs: CanonicalPayoffState[];
  pendingPayoffs: CanonicalPayoffState[];
  protectedSecrets: string[];
  authorizedPayoffPlans?: ChapterPayoffPlan[];
  retiredLedgerKeys?: Set<string>;
  setupAnchorsByLedgerKey?: Map<string, { chapterOrder: number | null; excerpt: string }>;
  limit?: number;
}

/**
 * Host-verified chapter payoff directive builder.
 *
 * Security & AI-First invariant:
 * - Overdue/due windows NEVER automatically grant `partial_reveal` or `payoff`.
 * - `partial_reveal` / `payoff` requires:
 *     (1) explicit structured AI authorization in `authorizedPayoffPlans` for this chapter
 *     (2) matching valid payoff identity in the temporally projected canonical snapshot
 *     (3) not closed (`paid_off`/`failed`) and not user-retired
 *     (4) not blocked by `protectedSecrets` (checked against the FULL hidden knowledge set)
 * - Protected payoffs receive an opaque local handle (`P01`, `P02`, ...) so prompt layers
 *   never leak semantic Chinese `ledgerKey` strings or setup quotes.
 */
export function resolveAuthorizedChapterPayoffDirectives(
  input: ResolvePayoffDirectivesInput,
): ChapterPayoffDirective[] {
  const limit = Math.max(1, input.limit ?? 5);
  const allPayoffs = dedupeCanonicalPayoffs([
    ...input.overduePayoffs,
    ...input.urgentPayoffs,
    ...input.pendingPayoffs,
  ]).filter((item) => !isClosedPayoffStatus(item.currentStatus) && !input.retiredLedgerKeys?.has(item.ledgerKey));

  const authorizedPlans = normalizeChapterPayoffPlans(input.authorizedPayoffPlans ?? []);
  const planByKey = new Map<string, ChapterPayoffPlan>();
  for (const plan of authorizedPlans) {
    planByKey.set(plan.ledgerKey.trim().toLowerCase(), plan);
  }

  // Prioritize payoffs that carry an explicit AI authorization for this chapter,
  // preserving overdue -> urgent -> pending priority within each bucket.
  const prioritized = [
    ...allPayoffs.filter((item) => planByKey.has(item.ledgerKey.trim().toLowerCase())),
    ...allPayoffs.filter((item) => !planByKey.has(item.ledgerKey.trim().toLowerCase())),
  ].slice(0, limit);

  let protectedIndex = 0;
  return prioritized.map((payoff) => {
    const forbiddenReveal = resolveForbiddenRevealForPayoff(payoff, input.protectedSecrets);
    if (forbiddenReveal) {
      protectedIndex += 1;
      const opaqueHandle = `P${String(protectedIndex).padStart(2, "0")}`;
      return {
        title: payoff.title,
        ledgerKey: payoff.ledgerKey,
        operation: "forbid",
        reason: "该伏笔触及当前受保护信息，本章只能保持外部压力或铺垫，不得揭开答案。",
        forbiddenReveal,
        setupChapterOrder: null,
        setupAnchorExcerpt: null,
        opaqueHandle,
      };
    }

    const explicitPlan = planByKey.get(payoff.ledgerKey.trim().toLowerCase());
    const operation: ChapterPayoffDirective["operation"] = explicitPlan
      ? explicitPlan.operation
      : buildFallbackOperation(payoff, input.chapterOrder);
    const reason = explicitPlan?.reason?.trim()
      || payoff.statusReason?.trim()
      || payoff.summary?.trim()
      || "按当前章节窗口轻触该伏笔，不提前兑现。";
    const anchor = input.setupAnchorsByLedgerKey?.get(payoff.ledgerKey);

    return {
      title: payoff.title,
      ledgerKey: payoff.ledgerKey,
      operation,
      reason,
      forbiddenReveal: null,
      setupChapterOrder: anchor?.chapterOrder ?? payoff.firstSeenChapterOrder ?? null,
      setupAnchorExcerpt: anchor?.excerpt ?? null,
      opaqueHandle: null,
    };
  });
}
