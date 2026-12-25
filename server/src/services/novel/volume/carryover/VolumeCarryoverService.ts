import type { VolumePlan } from "@novelfoundry/shared/types/novel";
import type { PayoffLedgerScopeType, PayoffLedgerStatus } from "@novelfoundry/shared/types/payoffLedger";
import { prisma as defaultPrisma } from "../../../../db/prisma";
import { createContextBlock } from "../../../../prompting/core/contextBudget";
import type { PromptContextBlock } from "../../../../prompting/core/promptTypes";
import { computePayoffDormancyHealth, isUserRetiredPayoff } from "../../../payoff/domain/payoffHostMetadata";
import { projectPayoffRowsForChapterOrder } from "../../../payoff/domain/payoffTemporalScope";
import { loadFoldedHistoricalState } from "../../../state/folding";

export interface VolumeCarryoverSnapshot {
  boundaryChapterOrder: number;
  payoffCarryoverBlock: PromptContextBlock | null;
  previousCanonBlock: PromptContextBlock | null;
  carryoverLedgerKeys: string[];
}

/**
 * Resolves the authoritative temporal boundary (`boundaryChapterOrder`) for a target volume
 * strictly from persisted `Chapter` orders (via `chapterId -> order`), falling back to the
 * previous volumes' persisted/planned chapter range only when no linked chapters exist yet.
 * Never trusts shifted unsaved draft orders over persisted chapter identities.
 */
export async function resolveVolumeTemporalBoundaryOrder(input: {
  novelId: string;
  volumes: VolumePlan[];
  targetVolumeId: string;
  db?: typeof defaultPrisma;
}): Promise<number> {
  const db = input.db ?? defaultPrisma;
  const sortedVolumes = input.volumes.slice().sort((a, b) => a.sortOrder - b.sortOrder);
  const targetIndex = sortedVolumes.findIndex((v) => v.id === input.targetVolumeId);
  if (targetIndex <= 0) {
    return 1;
  }
  const targetVolume = sortedVolumes[targetIndex];
  const linkedChapterIds = targetVolume.chapters
    .map((ch) => ch.chapterId)
    .filter((id): id is string => typeof id === "string" && id.trim().length > 0);

  if (linkedChapterIds.length > 0 && typeof db.chapter?.findMany === "function") {
    const persistedTargetChapters = await db.chapter.findMany({
      where: { novelId: input.novelId, id: { in: linkedChapterIds } },
      select: { order: true },
      orderBy: { order: "asc" },
    });
    if (persistedTargetChapters.length > 0) {
      return Math.max(1, persistedTargetChapters[0].order);
    }
  }

  const prevLinkedIds = sortedVolumes
    .slice(0, targetIndex)
    .flatMap((vol) => vol.chapters.map((ch) => ch.chapterId))
    .filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  if (prevLinkedIds.length > 0 && typeof db.chapter?.findMany === "function") {
    const persistedPrevChapters = await db.chapter.findMany({
      where: { novelId: input.novelId, id: { in: prevLinkedIds } },
      select: { order: true },
      orderBy: { order: "desc" },
      take: 1,
    });
    if (persistedPrevChapters.length > 0) {
      return persistedPrevChapters[0].order + 1;
    }
  }

  const priorPlannedCount = sortedVolumes
    .slice(0, targetIndex)
    .reduce((sum, vol) => sum + vol.chapters.length, 0);
  return Math.max(1, priorPlannedCount + 1);
}

/**
 * Builds read-only, temporally fenced carryover context for volume-level planning
 * (`beat_sheet`, `chapter_list`, `chapter_detail`, `rebalance`):
 * - Projects ALL PayoffLedgerItem rows to strictly `< boundaryChapterOrder` FIRST,
 *   then selects open/overdue/dormant items (so a payoff paid off in Volume 3 still
 *   appears open when regenerating Volume 2, without leaking Volume 3 answers).
 * - Summarizes folded historical canon up to `< boundaryChapterOrder` (respecting
 *   P1.4 active NovelHistoryBoundary fences).
 */
export async function buildVolumeCarryoverContext(input: {
  novelId: string;
  volumes: VolumePlan[];
  targetVolumeId: string;
  db?: typeof defaultPrisma;
}): Promise<VolumeCarryoverSnapshot> {
  const db = input.db ?? defaultPrisma;
  const boundaryChapterOrder = await resolveVolumeTemporalBoundaryOrder(input);
  if (boundaryChapterOrder <= 1) {
    return {
      boundaryChapterOrder: 1,
      payoffCarryoverBlock: null,
      previousCanonBlock: null,
      carryoverLedgerKeys: [],
    };
  }
  const historicalUpperBound = boundaryChapterOrder - 1;

  const [chapters, payoffRows, foldedState] = await Promise.all([
    typeof db.chapter?.findMany === "function"
      ? db.chapter.findMany({
          where: { novelId: input.novelId },
          select: { id: true, order: true },
        })
      : Promise.resolve([]),
    typeof db.payoffLedgerItem?.findMany === "function"
      ? db.payoffLedgerItem.findMany({
          where: { novelId: input.novelId },
          orderBy: [{ updatedAt: "desc" }],
        })
      : Promise.resolve([]),
    loadFoldedHistoricalState({
      novelId: input.novelId,
      beforeChapterOrder: boundaryChapterOrder,
      includeCurrentChapter: false,
      db: db as unknown as Parameters<typeof loadFoldedHistoricalState>[0]["db"],
    }).catch(() => null),
  ]);

  const chapterOrderById = new Map(chapters.map((ch) => [ch.id, ch.order]));
  const projectedRows = projectPayoffRowsForChapterOrder(payoffRows, historicalUpperBound, chapterOrderById);

  const openCarryover = projectedRows
    .filter((row) => row.currentStatus !== "paid_off" && row.currentStatus !== "failed")
    .filter((row) => !isUserRetiredPayoff(row.evidenceJson))
    .map((row) => {
      const health = computePayoffDormancyHealth({
        scopeType: (row.scopeType as PayoffLedgerScopeType) || "volume",
        currentStatus: row.currentStatus as PayoffLedgerStatus,
        firstSeenChapterOrder: row.firstSeenChapterOrder,
        lastTouchedChapterOrder: row.lastTouchedChapterOrder,
        targetStartChapterOrder: row.targetStartChapterOrder,
        targetEndChapterOrder: row.targetEndChapterOrder,
        currentChapterOrder: boundaryChapterOrder,
      });
      const weight = health.level === "overdue"
        ? 400
        : health.level === "in_window"
          ? 300
          : health.level === "dormant"
            ? 200
            : health.level === "planned_dormant"
              ? 120
              : 100;
      return { row, health, weight };
    })
    .sort((left, right) => right.weight - left.weight
      || (right.health.chaptersSinceLastTouch ?? 0) - (left.health.chaptersSinceLastTouch ?? 0))
    .slice(0, 18);

  const payoffLines = openCarryover.map(({ row, health }) => [
    `- [${health.level}] key=${row.ledgerKey} | ${row.title}`,
    `status=${row.currentStatus}`,
    row.targetStartChapterOrder || row.targetEndChapterOrder
      ? `window=第${row.targetStartChapterOrder ?? "?"}-${row.targetEndChapterOrder ?? "?"}章`
      : "",
    health.chaptersSinceLastTouch !== null ? `距上次触碰=${health.chaptersSinceLastTouch}章` : "",
    row.summary ? `摘要=${row.summary.slice(0, 120)}` : "",
  ].filter(Boolean).join(" | "));

  const payoffCarryoverBlock = payoffLines.length > 0
    ? createContextBlock({
        id: "volume_payoff_carryover",
        group: "volume_payoff_carryover",
        priority: 95,
        cacheTier: "chapter_dynamic",
        content: [
          `前序已发生正史遗留伏笔账本（时间边界：截至第 ${historicalUpperBound} 章；不含未来章节剧透）：`,
          "规划本卷节奏与章节时，请针对 overdue / in_window / dormant 伏笔明确分配：本卷兑现（payoff）、阶段揭晓（partial_reveal）、续热提醒（touch/pressure）或跨卷暂缓，并在具体章节输出 payoffPlans（使用下方真实 key）与 payoffRefs。",
          ...payoffLines,
        ].join("\n"),
      })
    : null;

  const canonParts: string[] = [];
  if (foldedState) {
    if (foldedState.summary?.trim()) {
      canonParts.push(`截至第 ${historicalUpperBound} 章正史局面：${foldedState.summary.trim()}`);
    }
    const charLines = foldedState.characterStates
      .map((item) => item.summary?.trim())
      .filter((s): s is string => Boolean(s))
      .slice(0, 8);
    if (charLines.length > 0) {
      canonParts.push(`主要人物已发生状态：\n- ${charLines.join("\n- ")}`);
    }
    const publicInfo = foldedState.informationStates
      .filter((item) => item.holderType === "reader" || item.holderType === "public")
      .map((item) => item.fact.trim())
      .filter(Boolean)
      .slice(0, 8);
    if (publicInfo.length > 0) {
      canonParts.push(`读者已知正史事实：\n- ${publicInfo.join("\n- ")}`);
    }
  }

  const previousCanonBlock = canonParts.length > 0
    ? createContextBlock({
        id: "previous_volume_canon",
        group: "previous_volume_canon",
        priority: 91,
        cacheTier: "chapter_dynamic",
        content: canonParts.join("\n\n"),
      })
    : null;

  return {
    boundaryChapterOrder,
    payoffCarryoverBlock,
    previousCanonBlock,
    carryoverLedgerKeys: openCarryover.map(({ row }) => row.ledgerKey),
  };
}
