import {
  mergePayoffEvidenceWithHostMetadata,
  splitPayoffEvidenceAndHostMetadata,
} from "./payoffHostMetadata";

type PayoffTemporalRow = {
  currentStatus: "setup" | "hinted" | "pending_payoff" | "paid_off" | "failed" | "overdue";
  summary: string;
  targetStartChapterOrder: number | null;
  targetEndChapterOrder: number | null;
  firstSeenChapterOrder: number | null;
  lastTouchedChapterOrder: number | null;
  lastTouchedChapterId: string | null;
  setupChapterId: string | null;
  payoffChapterId: string | null;
  sourceRefsJson: string | null;
  evidenceJson: string | null;
  riskSignalsJson: string | null;
  statusReason: string | null;
};

type ParsedEvidenceItem = {
  summary?: unknown;
  chapterId?: unknown;
  chapterOrder?: unknown;
};

type ParsedSourceRefItem = {
  chapterId?: unknown;
  chapterOrder?: unknown;
};

function parseJsonArray<T>(raw: string | null | undefined): T[] | null {
  if (!raw?.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : null;
  } catch {
    return null;
  }
}

export function collectPayoffReferencedChapterIds(rows: Array<Pick<
  PayoffTemporalRow,
  "setupChapterId" | "payoffChapterId" | "lastTouchedChapterId" | "evidenceJson" | "sourceRefsJson"
>>): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.setupChapterId) ids.add(row.setupChapterId);
    if (row.payoffChapterId) ids.add(row.payoffChapterId);
    if (row.lastTouchedChapterId) ids.add(row.lastTouchedChapterId);
    const evidence = parseJsonArray<ParsedEvidenceItem>(row.evidenceJson);
    if (evidence) {
      for (const entry of evidence) {
        if (entry && typeof entry === "object" && typeof entry.chapterId === "string" && entry.chapterId.trim()) {
          ids.add(entry.chapterId.trim());
        }
      }
    }
    const refs = parseJsonArray<ParsedSourceRefItem>(row.sourceRefsJson);
    if (refs) {
      for (const entry of refs) {
        if (entry && typeof entry === "object" && typeof entry.chapterId === "string" && entry.chapterId.trim()) {
          ids.add(entry.chapterId.trim());
        }
      }
    }
  }
  return Array.from(ids);
}

function resolveEntryChapterOrder(
  entry: { chapterId?: unknown; chapterOrder?: unknown },
  chapterOrderById: Map<string, number>,
): { hasChapterRef: boolean; order: number | null } {
  const chapterId = typeof entry.chapterId === "string" && entry.chapterId.trim() ? entry.chapterId.trim() : null;
  if (chapterId) {
    return {
      hasChapterRef: true,
      order: chapterOrderById.has(chapterId) ? chapterOrderById.get(chapterId)! : null,
    };
  }
  if (typeof entry.chapterOrder === "number" && Number.isFinite(entry.chapterOrder)) {
    return { hasChapterRef: true, order: entry.chapterOrder };
  }
  return { hasChapterRef: false, order: null };
}

function filterEvidenceForOrder(
  raw: string | null,
  maxOrder: number,
  chapterOrderById: Map<string, number>,
  strictVerifyWhenMutated: boolean,
): { json: string | null; firstSafeSummary: string | null } {
  const parsed = parseJsonArray<ParsedEvidenceItem>(raw);
  if (!parsed) {
    return { json: strictVerifyWhenMutated ? "[]" : raw, firstSafeSummary: null };
  }
  const kept: ParsedEvidenceItem[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const { hasChapterRef, order } = resolveEntryChapterOrder(entry, chapterOrderById);
    if (hasChapterRef) {
      if (order === null || order > maxOrder) {
        continue;
      }
      kept.push(entry);
    } else if (!strictVerifyWhenMutated) {
      kept.push(entry);
    }
  }
  const firstSafeSummary = kept
    .filter((item) => !(item as { __hostMeta?: unknown }).__hostMeta)
    .map((item) => (typeof item.summary === "string" ? item.summary.trim() : ""))
    .find(Boolean) ?? null;
  return {
    json: JSON.stringify(kept),
    firstSafeSummary,
  };
}

function filterSourceRefsForOrder(
  raw: string | null,
  maxOrder: number,
  chapterOrderById: Map<string, number>,
): string | null {
  const parsed = parseJsonArray<ParsedSourceRefItem>(raw);
  if (!parsed) {
    return raw;
  }
  const kept = parsed.filter((entry) => {
    if (!entry || typeof entry !== "object") {
      return false;
    }
    const { hasChapterRef, order } = resolveEntryChapterOrder(entry, chapterOrderById);
    if (!hasChapterRef) {
      return true;
    }
    return order !== null && order <= maxOrder;
  });
  return JSON.stringify(kept);
}

/**
 * Projects persisted book-level payoff rows onto a historical chapter upper bound (`maxOrder`).
 * - Excludes items introduced after `maxOrder`.
 * - Preserves `paid_off` when `payoffChapterId` resolves to `<= maxOrder` even if later chapters mentioned it.
 * - Scrubs future mutable `summary`, `statusReason`, `evidenceJson`, `sourceRefsJson`, and `riskSignalsJson`
 *   whenever a row was touched or resolved after `maxOrder`.
 */
export function projectPayoffRowsForChapterOrder<T extends PayoffTemporalRow>(
  rows: T[],
  maxOrder: number | null | undefined,
  chapterOrderById: Map<string, number> = new Map(),
): T[] {
  if (typeof maxOrder !== "number" || !Number.isFinite(maxOrder)) {
    return rows;
  }
  const projected: T[] = [];
  for (const row of rows) {
    const setupOrder = row.setupChapterId ? chapterOrderById.get(row.setupChapterId) ?? null : null;
    const payoffOrder = row.payoffChapterId ? chapterOrderById.get(row.payoffChapterId) ?? null : null;
    const lastTouchedIdOrder = row.lastTouchedChapterId ? chapterOrderById.get(row.lastTouchedChapterId) ?? null : null;

    const effectiveFirstSeen = setupOrder ?? row.firstSeenChapterOrder;
    if (typeof effectiveFirstSeen === "number" && effectiveFirstSeen > maxOrder) {
      continue;
    }
    if (typeof setupOrder === "number" && setupOrder > maxOrder) {
      continue;
    }

    const userRetirement = splitPayoffEvidenceAndHostMetadata(row.evidenceJson).userRetirement;
    const effectiveLastTouched = lastTouchedIdOrder ?? row.lastTouchedChapterOrder;
    const paidOffBeforeBound = row.currentStatus === "paid_off"
      && typeof payoffOrder === "number"
      && payoffOrder <= maxOrder;
    const resolvedInFuture = !paidOffBeforeBound
      && (row.currentStatus === "paid_off" || row.currentStatus === "failed")
      && (
        (typeof payoffOrder === "number" && payoffOrder > maxOrder)
        || (payoffOrder === null && typeof effectiveLastTouched === "number" && effectiveLastTouched > maxOrder)
      );
    const touchedInFuture = (
      (typeof effectiveLastTouched === "number" && effectiveLastTouched > maxOrder)
      || (typeof payoffOrder === "number" && payoffOrder > maxOrder)
    );

    const evidence = filterEvidenceForOrder(row.evidenceJson, maxOrder, chapterOrderById, touchedInFuture || resolvedInFuture);
    const sourceRefsJson = filterSourceRefsForOrder(row.sourceRefsJson, maxOrder, chapterOrderById);

    // User-retired payoff threads stay retired across all temporal projections and NEVER
    // resurrect as overdue/pending when projecting onto an earlier chapter boundary.
    if (userRetirement) {
      const preservedEvidenceJson = mergePayoffEvidenceWithHostMetadata({
        nextPublicEvidence: splitPayoffEvidenceAndHostMetadata(evidence.json).publicEvidence,
        previousRawEvidenceJson: evidence.json,
        setUserRetirement: userRetirement,
      });
      projected.push({
        ...row,
        currentStatus: "failed",
        summary: evidence.firstSafeSummary ?? row.summary,
        payoffChapterId: null,
        lastTouchedChapterId: setupOrder !== null && setupOrder <= maxOrder ? row.setupChapterId : null,
        lastTouchedChapterOrder: typeof effectiveFirstSeen === "number" && effectiveFirstSeen <= maxOrder ? effectiveFirstSeen : null,
        statusReason: userRetirement.reason || row.statusReason,
        evidenceJson: preservedEvidenceJson,
        sourceRefsJson,
        riskSignalsJson: "[]",
      });
      continue;
    }

    if (!touchedInFuture && !resolvedInFuture) {
      projected.push({
        ...row,
        evidenceJson: evidence.json,
        sourceRefsJson,
      });
      continue;
    }

    if (paidOffBeforeBound) {
      // Payoff was legitimately paid off at or before maxOrder; keep paid_off status
      // while scrubbing any post-maxOrder touches, signals, or mutated summary text.
      projected.push({
        ...row,
        currentStatus: "paid_off",
        summary: evidence.firstSafeSummary ?? "该伏笔已在此前章节兑现。",
        payoffChapterId: row.payoffChapterId,
        lastTouchedChapterId: row.payoffChapterId,
        lastTouchedChapterOrder: payoffOrder,
        statusReason: null,
        evidenceJson: evidence.json,
        sourceRefsJson,
        riskSignalsJson: "[]",
      });
      continue;
    }

    const revertedStatus: PayoffTemporalRow["currentStatus"] =
      row.currentStatus === "paid_off" || row.currentStatus === "failed" || row.currentStatus === "overdue"
        ? (typeof row.targetEndChapterOrder === "number" && row.targetEndChapterOrder < maxOrder
          ? "overdue"
          : typeof row.targetStartChapterOrder === "number" && row.targetStartChapterOrder <= maxOrder
            ? "pending_payoff"
            : "setup")
        : row.currentStatus;

    projected.push({
      ...row,
      currentStatus: revertedStatus,
      summary: evidence.firstSafeSummary ?? "历史已埋伏笔，当前尚未兑现。",
      payoffChapterId: null,
      lastTouchedChapterId: setupOrder !== null && setupOrder <= maxOrder ? row.setupChapterId : null,
      lastTouchedChapterOrder: typeof effectiveFirstSeen === "number" && effectiveFirstSeen <= maxOrder ? effectiveFirstSeen : null,
      statusReason: null,
      evidenceJson: evidence.json,
      sourceRefsJson,
      riskSignalsJson: "[]",
    });
  }
  return projected;
}
