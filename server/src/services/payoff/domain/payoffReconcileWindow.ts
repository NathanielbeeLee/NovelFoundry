import type { PayoffLedgerItem, PayoffLedgerStatus } from "@novelfoundry/shared/types/payoffLedger";
import { prisma as defaultPrisma } from "../../../db/prisma";
import { AppError } from "../../../middleware/errorHandler";
import { lockProjectionSourceRow } from "../../../modules/novel/quality/sourceRowLock";
import { buildContentHash } from "../../novel/artifacts/domain/ChapterSourceIdentity";
import { loadFoldedHistoricalState } from "../../state/folding";
import {
  computeNextValidatedThroughOrder,
  getBlockingHistoryBoundariesForOrder,
} from "../../state/history/domain/HistoryBoundaryPolicy";
import { buildSyntheticPayoffIssues } from "../payoffLedgerShared";
import {
  isUserRetiredPayoff,
  mergePayoffEvidenceWithHostMetadata,
  splitPayoffEvidenceAndHostMetadata,
} from "./payoffHostMetadata";

export interface ReconcileLedgerRowLike {
  id: string;
  ledgerKey: string;
  title: string;
  summary: string;
  currentStatus: PayoffLedgerStatus;
  targetStartChapterOrder: number | null;
  targetEndChapterOrder: number | null;
  firstSeenChapterOrder: number | null;
  lastTouchedChapterOrder: number | null;
  setupChapterId: string | null;
  payoffChapterId: string | null;
  evidenceJson: string | null;
}

export interface ReconcileVolumeRowLike {
  id: string;
  sortOrder: number;
  title: string;
  summary: string | null;
  openPayoffsJson: string | null;
  chapters: Array<{
    id: string;
    chapterOrder: number;
    title: string;
    summary: string | null;
    payoffRefsJson: string | null;
  }>;
}

export interface FoldedForeshadowEntry {
  title: string;
  status: string;
  summary: string | null;
  setupChapterId: string | null;
  payoffChapterId: string | null;
}

export interface Stage2FoldedStateResult {
  latestSnapshotId: string | null;
  sourceChapterLabel: string;
  snapshotSummary: string;
  foreshadowStates: FoldedForeshadowEntry[];
}

/**
 * Loads folded historical foreshadowing state for Stage 2 payoff reconciliation.
 * When `chapterOrder` is currently blocked by active P1.4 `NovelHistoryBoundary` rows
 * during sequential recovery (e.g. rebuilding Ch. 25 while `validatedThroughOrder = 24`),
 * safely overlays the verified Stage 1 `StoryStateSnapshot` ONLY when EVERY blocking
 * boundary permits continuous advance (`cutoffVerdict in ["changed", "uncertain"]` and
 * `chapterOrder === (validatedThroughOrder ?? editedChapterOrder) + 1`), without
 * prematurely advancing `NovelHistoryBoundary`.
 */
export async function loadFoldedForeshadowsForStage2(input: {
  novelId: string;
  chapterOrder: number | null;
  sourceChapterId?: string | null;
  expectedContentHash?: string;
  stage1StateSnapshotId?: string | null;
  db?: typeof defaultPrisma;
}): Promise<Stage2FoldedStateResult> {
  const db = input.db ?? defaultPrisma;
  const targetOrder = typeof input.chapterOrder === "number" && Number.isFinite(input.chapterOrder)
    ? input.chapterOrder
    : null;

  const folded = await loadFoldedHistoricalState({
    novelId: input.novelId,
    ...(targetOrder !== null ? { beforeChapterOrder: targetOrder, includeCurrentChapter: true } : {}),
    db: db as unknown as Parameters<typeof loadFoldedHistoricalState>[0]["db"],
  });

  const foreshadowMap = new Map<string, FoldedForeshadowEntry>();
  for (const item of folded?.foreshadowStates ?? []) {
    const key = item.title.trim().toLowerCase();
    if (!key) continue;
    foreshadowMap.set(key, {
      title: item.title,
      status: item.status,
      summary: item.summary ?? null,
      setupChapterId: item.setupChapterId ?? null,
      payoffChapterId: item.payoffChapterId ?? null,
    });
  }

  let latestSnapshotId = folded?.id ?? null;
  let sourceChapterLabel = folded?.sourceChapter
    ? `第${folded.sourceChapter.order}章《${folded.sourceChapter.title}》`
    : "无";
  let snapshotSummary = folded?.summary ?? "";

  // Check if current chapter is a verified sequential Stage 1 rebuild sitting immediately after active boundaries.
  if (
    targetOrder !== null
    && input.stage1StateSnapshotId
    && input.sourceChapterId
    && typeof db.novelHistoryBoundary?.findMany === "function"
    && typeof db.storyStateSnapshot?.findUnique === "function"
  ) {
    const activeBoundaries = await db.novelHistoryBoundary.findMany({
      where: { novelId: input.novelId, status: "active" },
    });
    const blockingBoundaries = getBlockingHistoryBoundariesForOrder(targetOrder, activeBoundaries);
    const canOverlayStage1 = blockingBoundaries.length > 0
      && blockingBoundaries.every((boundary) => computeNextValidatedThroughOrder(boundary, targetOrder) === targetOrder);

    if (canOverlayStage1) {
      const stage1Snap = await db.storyStateSnapshot.findUnique({
        where: { id: input.stage1StateSnapshotId },
        include: {
          sourceChapter: { select: { id: true, order: true, title: true, content: true } },
          foreshadowStates: true,
        },
      });
      const stage1MatchesSource = Boolean(
        stage1Snap
        && stage1Snap.novelId === input.novelId
        && stage1Snap.sourceChapterId === input.sourceChapterId
        && stage1Snap.sourceChapter
        && stage1Snap.sourceChapter.order === targetOrder
        && (!input.expectedContentHash
          || buildContentHash(stage1Snap.sourceChapter.content ?? "") === input.expectedContentHash),
      );
      if (stage1MatchesSource && stage1Snap) {
        latestSnapshotId = stage1Snap.id;
        sourceChapterLabel = `第${stage1Snap.sourceChapter!.order}章《${stage1Snap.sourceChapter!.title}》`;
        snapshotSummary = stage1Snap.summary ?? snapshotSummary;
        for (const item of stage1Snap.foreshadowStates) {
          const key = item.title.trim().toLowerCase();
          if (!key) continue;
          foreshadowMap.set(key, {
            title: item.title,
            status: item.status,
            summary: item.summary ?? null,
            setupChapterId: item.setupChapterId ?? null,
            payoffChapterId: item.payoffChapterId ?? null,
          });
        }
      }
    }
  }

  return {
    latestSnapshotId,
    sourceChapterLabel,
    snapshotSummary,
    foreshadowStates: Array.from(foreshadowMap.values()),
  };
}

/**
 * Builds bounded evidence inputs + full identity index for Stage 2 payoff reconciliation.
 * Crucially returns `windowedLedgerKeys` so out-of-window open items are NEVER falsely
 * marked stale or mutated when they are outside this reconciliation's evidence window.
 */
export function buildBoundedReconcileWindow(input: {
  volumeRows: ReconcileVolumeRowLike[];
  existingRows: ReconcileLedgerRowLike[];
  chapterOrder: number | null;
  parsePayoffRefs: (json: string | null) => string[];
  compactText: (value: string | null | undefined, fallback?: string) => string;
}): {
  existingLedgerIndexText: string;
  chapterPayoffRefsText: string;
  windowedLedgerKeys: Set<string>;
  retiredLedgerKeys: Set<string>;
} {
  const retiredLedgerKeys = new Set<string>();
  const openRows: ReconcileLedgerRowLike[] = [];
  const closedKeys: string[] = [];

  for (const row of input.existingRows) {
    if (isUserRetiredPayoff(row.evidenceJson)) {
      retiredLedgerKeys.add(row.ledgerKey);
      closedKeys.push(`${row.ledgerKey}(人工弃线)`);
      continue;
    }
    if (row.currentStatus === "paid_off" || row.currentStatus === "failed") {
      closedKeys.push(`${row.ledgerKey}(${row.currentStatus})`);
      continue;
    }
    openRows.push(row);
  }

  const activeVolumeIndex = typeof input.chapterOrder === "number"
    ? input.volumeRows.findIndex((volume) => volume.chapters.some((ch) => ch.chapterOrder === input.chapterOrder))
    : input.volumeRows.length - 1;
  const safeActiveIndex = activeVolumeIndex >= 0 ? activeVolumeIndex : Math.max(0, input.volumeRows.length - 1);

  const windowVolumeIds = new Set<string>();
  for (let i = Math.max(0, safeActiveIndex - 1); i <= Math.min(input.volumeRows.length - 1, safeActiveIndex + 1); i += 1) {
    if (input.volumeRows[i]) {
      windowVolumeIds.add(input.volumeRows[i].id);
    }
  }

  const windowChapterOrders = new Set<number>();
  for (const volume of input.volumeRows) {
    if (!windowVolumeIds.has(volume.id)) continue;
    for (const chapter of volume.chapters) {
      windowChapterOrders.add(chapter.chapterOrder);
    }
  }

  const inWindowCandidates: Array<{ row: ReconcileLedgerRowLike; priority: number }> = [];
  for (const row of openRows) {
    const recentTouch = typeof input.chapterOrder === "number"
      && typeof row.lastTouchedChapterOrder === "number"
      && Math.abs(input.chapterOrder - row.lastTouchedChapterOrder) <= 20;
    const dueSoon = typeof input.chapterOrder === "number"
      && typeof row.targetEndChapterOrder === "number"
      && row.targetEndChapterOrder <= input.chapterOrder + 15;
    const activeStart = typeof input.chapterOrder === "number"
      && typeof row.targetStartChapterOrder === "number"
      && row.targetStartChapterOrder <= input.chapterOrder + 10;
    const seededInWindow = typeof row.firstSeenChapterOrder === "number"
      && windowChapterOrders.has(row.firstSeenChapterOrder);
    const inCurrentRange = typeof input.chapterOrder !== "number"
      || recentTouch
      || dueSoon
      || activeStart
      || seededInWindow
      || row.currentStatus === "overdue"
      || row.currentStatus === "pending_payoff";
    if (inCurrentRange) {
      const priority = row.currentStatus === "overdue"
        ? 400
        : recentTouch
          ? 350
          : dueSoon || row.currentStatus === "pending_payoff"
            ? 300
            : seededInWindow
              ? 200
              : 100;
      inWindowCandidates.push({ row, priority });
    }
  }

  // Strictly bound active reconciliation window to at most 60 prioritized rows so every
  // windowed row has its chapter evidence included and excess rows stay out_of_window_preserve.
  const MAX_WINDOWED_LEDGER_ROWS = 60;
  inWindowCandidates.sort((left, right) => right.priority - left.priority
    || (right.row.lastTouchedChapterOrder ?? 0) - (left.row.lastTouchedChapterOrder ?? 0));
  const selectedWindowRows = inWindowCandidates.slice(0, MAX_WINDOWED_LEDGER_ROWS).map((entry) => entry.row);

  const windowedLedgerKeys = new Set<string>();
  const referencedChapterIds = new Set<string>();
  for (const row of selectedWindowRows) {
    windowedLedgerKeys.add(row.ledgerKey);
    if (row.setupChapterId) referencedChapterIds.add(row.setupChapterId);
    if (row.payoffChapterId) referencedChapterIds.add(row.payoffChapterId);
  }

  // Keep windowed chapterPayoffRefs bounded while guaranteeing evidence for referenced windowed rows.
  const requiredRefLines: string[] = [];
  const volumeWindowRefLines: string[] = [];
  for (const volume of input.volumeRows) {
    const inVolumeWindow = windowVolumeIds.has(volume.id);
    for (const chapter of volume.chapters) {
      const refs = input.parsePayoffRefs(chapter.payoffRefsJson);
      if (refs.length === 0) continue;
      const line = `第${chapter.chapterOrder}章《${chapter.title}》 | ${refs.map((item) => input.compactText(item, "无")).join("；")}`;
      if (referencedChapterIds.has(chapter.id)) {
        requiredRefLines.push(line);
      } else if (inVolumeWindow) {
        volumeWindowRefLines.push(line);
      }
    }
  }
  const chapterRefLines = [
    ...requiredRefLines,
    ...volumeWindowRefLines.slice(-Math.max(20, 80 - requiredRefLines.length)),
  ];

  // Keep ALL existing ledger items (open + closed) in the compact identity index so Stage 2
  // never loses track of existing keys on 100+ item novels and never duplicates keys.
  const indexLines = openRows.map((row) => (
    windowedLedgerKeys.has(row.ledgerKey)
      ? [
          `key=${row.ledgerKey}`,
          `title=${input.compactText(row.title)}`,
          `status=${row.currentStatus}`,
          row.targetStartChapterOrder || row.targetEndChapterOrder
            ? `window=${row.targetStartChapterOrder ?? "?"}-${row.targetEndChapterOrder ?? "?"}`
            : "",
          row.lastTouchedChapterOrder ? `lastTouch=第${row.lastTouchedChapterOrder}章` : "",
          "scope=in_window",
        ].filter(Boolean).join(" | ")
      : `key=${row.ledgerKey} | title=${input.compactText(row.title)} | status=${row.currentStatus} | scope=out_of_window_preserve`
  ));

  const closedSummary = closedKeys.length > 0
    ? `已终态键（勿重复建账或复活人工弃线）：${closedKeys.join("、")}`
    : "";

  const existingLedgerIndexText = [
    ...indexLines,
    closedSummary,
  ].filter(Boolean).join("\n") || "无";

  return {
    existingLedgerIndexText,
    chapterPayoffRefsText: chapterRefLines.join("\n\n") || "无",
    windowedLedgerKeys,
    retiredLedgerKeys,
  };
}

/**
 * Updates OpenConflict rows strictly for in-window ledger keys so out-of-window
 * items' existing conflicts and `updatedAt` timestamps remain untouched.
 */
export async function syncWindowedLedgerOpenConflicts(input: {
  novelId: string;
  items: PayoffLedgerItem[];
  scopedLedgerKeys: Set<string>;
  dbClient?: { openConflict: typeof defaultPrisma.openConflict };
}): Promise<void> {
  const dbClient = input.dbClient ?? defaultPrisma;
  const scopedItems = input.items.filter((item) => input.scopedLedgerKeys.has(item.ledgerKey));
  const syntheticIssues = buildSyntheticPayoffIssues(scopedItems);
  const activeConflictKeys = new Set(syntheticIssues.map((issue) => `payoff:${issue.ledgerKey}:${issue.code}`));

  const existingOpenConflicts = await dbClient.openConflict.findMany({
    where: {
      novelId: input.novelId,
      sourceType: "payoff_ledger",
      status: "open",
    },
    select: {
      id: true,
      conflictKey: true,
    },
  });
  const toResolveIds = existingOpenConflicts
    .filter((row) => {
      if (!row.conflictKey?.startsWith("payoff:")) return false;
      const parts = row.conflictKey.split(":");
      const ledgerKey = parts.slice(1, -1).join(":");
      return input.scopedLedgerKeys.has(ledgerKey) && !activeConflictKeys.has(row.conflictKey);
    })
    .map((row) => row.id);
  if (toResolveIds.length > 0) {
    await dbClient.openConflict.updateMany({
      where: { id: { in: toResolveIds } },
      data: { status: "resolved" },
    });
  }

  for (const issue of syntheticIssues) {
    const ledgerItem = scopedItems.find((item) => item.ledgerKey === issue.ledgerKey);
    const conflictKey = `payoff:${issue.ledgerKey}:${issue.code}`;
    const data = {
      chapterId: ledgerItem?.lastTouchedChapterId ?? ledgerItem?.setupChapterId ?? ledgerItem?.payoffChapterId ?? null,
      sourceSnapshotId: ledgerItem?.lastSnapshotId ?? null,
      sourceIssueId: null,
      conflictType: issue.code,
      title: `payoff/${issue.code}`,
      summary: issue.description,
      severity: issue.severity,
      status: "open",
      evidenceJson: JSON.stringify([issue.evidence]),
      affectedCharacterIdsJson: JSON.stringify([]),
      resolutionHint: issue.fixSuggestion,
      lastSeenChapterOrder: ledgerItem?.lastTouchedChapterOrder ?? ledgerItem?.targetEndChapterOrder ?? null,
    };
    const updated = await dbClient.openConflict.updateMany({
      where: {
        novelId: input.novelId,
        sourceType: "payoff_ledger",
        conflictKey,
      },
      data,
    });
    if (updated.count === 0) {
      await dbClient.openConflict.create({
        data: {
          novelId: input.novelId,
          sourceType: "payoff_ledger",
          conflictKey,
          ...data,
        },
      });
    }
  }
}

export async function retirePayoffLedgerItemByUser(input: {
  novelId: string;
  ledgerKey: string;
  reason?: string;
  db?: typeof defaultPrisma;
}): Promise<boolean> {
  const execute = async (db: Pick<typeof defaultPrisma, "payoffLedgerItem"> & Partial<Pick<typeof defaultPrisma, "openConflict">>) => {
    await lockProjectionSourceRow(db as any, "novel", input.novelId, input.novelId);
    const row = await db.payoffLedgerItem.findUnique({
      where: { novelId_ledgerKey: { novelId: input.novelId, ledgerKey: input.ledgerKey } },
    });
    if (!row) return false;
    const { publicEvidence } = splitPayoffEvidenceAndHostMetadata(row.evidenceJson);
    const retirementReason = input.reason?.trim() || "作者明确弃线归档，不再要求后续章节回收。";
    const nextEvidenceJson = mergePayoffEvidenceWithHostMetadata({
      nextPublicEvidence: publicEvidence,
      previousRawEvidenceJson: row.evidenceJson,
      setUserRetirement: {
        __hostMeta: "user_retirement",
        retiredAt: new Date().toISOString(),
        reason: retirementReason,
      },
    });
    await db.payoffLedgerItem.update({
      where: { id: row.id },
      data: {
        currentStatus: "failed",
        statusReason: retirementReason,
        evidenceJson: nextEvidenceJson,
        riskSignalsJson: "[]",
        updatedAt: new Date(),
      },
    });
    if (typeof db.openConflict?.findMany === "function" && typeof db.openConflict?.updateMany === "function") {
      const openConflicts = await db.openConflict.findMany({
        where: {
          novelId: input.novelId,
          sourceType: "payoff_ledger",
          status: "open",
        },
        select: { id: true, conflictKey: true },
      });
      const exactConflictIds = openConflicts
        .filter((conflict) => {
          if (!conflict.conflictKey?.startsWith("payoff:")) return false;
          const parts = conflict.conflictKey.split(":");
          return parts.length >= 3 && parts.slice(1, -1).join(":") === input.ledgerKey;
        })
        .map((conflict) => conflict.id);
      if (exactConflictIds.length > 0) {
        await db.openConflict.updateMany({
          where: { id: { in: exactConflictIds } },
          data: { status: "resolved" },
        });
      }
    }
    return true;
  };

  if (input.db) {
    return execute(input.db);
  }
  return defaultPrisma.$transaction((tx) => execute(tx));
}

export async function restoreUserRetiredPayoffLedgerItem(input: {
  novelId: string;
  ledgerKey: string;
  restoreStatus?: "setup" | "hinted" | "pending_payoff";
  db?: typeof defaultPrisma;
}): Promise<boolean> {
  const execute = async (db: Pick<typeof defaultPrisma, "payoffLedgerItem">) => {
    await lockProjectionSourceRow(db as any, "novel", input.novelId, input.novelId);
    const row = await db.payoffLedgerItem.findUnique({
      where: { novelId_ledgerKey: { novelId: input.novelId, ledgerKey: input.ledgerKey } },
    });
    if (!row) return false;
    if (!isUserRetiredPayoff(row.evidenceJson)) {
      throw new AppError("Only user-retired payoff ledger items can be restored.", 409);
    }
    const { publicEvidence } = splitPayoffEvidenceAndHostMetadata(row.evidenceJson);
    const nextEvidenceJson = mergePayoffEvidenceWithHostMetadata({
      nextPublicEvidence: publicEvidence,
      previousRawEvidenceJson: row.evidenceJson,
      setUserRetirement: null,
    });
    await db.payoffLedgerItem.update({
      where: { id: row.id },
      data: {
        currentStatus: input.restoreStatus ?? "pending_payoff",
        statusReason: "作者显式恢复跟踪。",
        evidenceJson: nextEvidenceJson,
        riskSignalsJson: "[]",
        updatedAt: new Date(),
      },
    });
    return true;
  };

  if (input.db) {
    return execute(input.db);
  }
  return defaultPrisma.$transaction((tx) => execute(tx));
}
