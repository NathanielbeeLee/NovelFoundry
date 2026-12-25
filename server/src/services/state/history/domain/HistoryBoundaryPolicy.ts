export type HistoryBoundaryStatus =
  | "active"
  | "resolved_equivalent"
  | "resolved_reconciled"
  | "superseded";

export type HistoryCutoffVerdict = "equivalent" | "changed" | "uncertain";

export type HistoryEditReason =
  | "prose_edit"
  | "chapter_cleared"
  | "chapter_deleted"
  | "chapter_reordered"
  | "snapshot_restore"
  | "polish_undo";

export interface HistoryBoundaryLike {
  id: string;
  novelId: string;
  boundaryRevision: number;
  editedChapterId: string | null;
  editedChapterOrder: number;
  editReason: string;
  saveEventId: string | null;
  status: string;
  cutoffVerdict: string | null;
  cutoffReason: string | null;
  validatedThroughOrder: number | null;
  beforeContentHash?: string | null;
  afterContentHash?: string | null;
  beforeEvidenceJson: string | null;
  afterEvidenceJson: string | null;
  resolvedAt?: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface HistoryEvidenceSnapshot {
  chapterId: string;
  chapterOrder: number;
  contentHash: string;
  hasContent: boolean;
  summary: string | null;
  keyEvents: string | null;
  characterStatesSummary: string | null;
  hook: string | null;
  snapshotSummary: string | null;
  characterStates: Array<{
    characterId: string;
    summary: string | null;
    currentGoal: string | null;
    emotion: string | null;
  }>;
  relationStates: Array<{
    sourceCharacterId: string;
    targetCharacterId: string;
    summary: string | null;
  }>;
  informationStates: Array<{
    holderType: string;
    holderRefId: string | null;
    fact: string;
    status: string;
  }>;
  foreshadowStates: Array<{
    title: string;
    status: string;
    summary: string | null;
  }>;
  facts: string[];
}

export function isOrderBlockedByHistoryBoundary(
  order: number,
  boundary: Pick<HistoryBoundaryLike, "status" | "editedChapterOrder" | "validatedThroughOrder">,
): boolean {
  if (boundary.status !== "active") {
    return false;
  }
  if (!Number.isFinite(order) || order <= boundary.editedChapterOrder) {
    return false;
  }
  if (typeof boundary.validatedThroughOrder === "number" && Number.isFinite(boundary.validatedThroughOrder)) {
    return order > boundary.validatedThroughOrder;
  }
  return true;
}

export function isOrderBlockedByAnyHistoryBoundary(
  order: number,
  boundaries: ReadonlyArray<Pick<HistoryBoundaryLike, "status" | "editedChapterOrder" | "validatedThroughOrder">>,
): boolean {
  return boundaries.some((boundary) => isOrderBlockedByHistoryBoundary(order, boundary));
}

export function getBlockingHistoryBoundariesForOrder<
  T extends Pick<HistoryBoundaryLike, "status" | "editedChapterOrder" | "validatedThroughOrder">,
>(
  order: number,
  boundaries: ReadonlyArray<T>,
): T[] {
  return boundaries
    .filter((boundary) => isOrderBlockedByHistoryBoundary(order, boundary))
    .sort((left, right) => left.editedChapterOrder - right.editedChapterOrder);
}

/**
 * Enforces strictly continuous forward reconciliation after a changed/uncertain historical edit:
 * rebuilding chapter k only advances validatedThroughOrder if k is the edited chapter itself
 * or immediately follows the current validated frontier (no skipping stale middle chapters).
 */
export function computeNextValidatedThroughOrder(
  boundary: Pick<HistoryBoundaryLike, "status" | "editedChapterOrder" | "validatedThroughOrder" | "cutoffVerdict">,
  rebuiltChapterOrder: number,
): number | null {
  if (boundary.status !== "active" || !Number.isFinite(rebuiltChapterOrder)) {
    return null;
  }
  if (rebuiltChapterOrder < boundary.editedChapterOrder) {
    return null;
  }
  const currentFrontier = typeof boundary.validatedThroughOrder === "number" && Number.isFinite(boundary.validatedThroughOrder)
    ? boundary.validatedThroughOrder
    : null;
  if (rebuiltChapterOrder === boundary.editedChapterOrder) {
    return currentFrontier === null ? boundary.editedChapterOrder : Math.max(currentFrontier, boundary.editedChapterOrder);
  }
  // Advancing strictly past editedChapterOrder is allowed only after cutoff settled as changed/uncertain
  // and only one contiguous chapter at a time.
  if (boundary.cutoffVerdict !== "changed" && boundary.cutoffVerdict !== "uncertain") {
    return null;
  }
  const expectedNext = (currentFrontier ?? boundary.editedChapterOrder) + 1;
  if (rebuiltChapterOrder === expectedNext) {
    return rebuiltChapterOrder;
  }
  return null;
}

export function parseHistoryEvidence(raw: string | null | undefined): HistoryEvidenceSnapshot | null {
  if (!raw?.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.chapterId !== "string" || typeof record.contentHash !== "string") {
      return null;
    }
    return {
      chapterId: record.chapterId,
      chapterOrder: typeof record.chapterOrder === "number" ? record.chapterOrder : 0,
      contentHash: record.contentHash,
      hasContent: Boolean(record.hasContent),
      summary: typeof record.summary === "string" ? record.summary : null,
      keyEvents: typeof record.keyEvents === "string" ? record.keyEvents : null,
      characterStatesSummary: typeof record.characterStatesSummary === "string" ? record.characterStatesSummary : null,
      hook: typeof record.hook === "string" ? record.hook : null,
      snapshotSummary: typeof record.snapshotSummary === "string" ? record.snapshotSummary : null,
      characterStates: Array.isArray(record.characterStates) ? record.characterStates : [],
      relationStates: Array.isArray(record.relationStates) ? record.relationStates : [],
      informationStates: Array.isArray(record.informationStates) ? record.informationStates : [],
      foreshadowStates: Array.isArray(record.foreshadowStates) ? record.foreshadowStates : [],
      facts: Array.isArray(record.facts) ? record.facts.map((item) => String(item)) : [],
    };
  } catch {
    return null;
  }
}

export function formatHistoryEvidenceForPrompt(evidence: HistoryEvidenceSnapshot | null): string {
  if (!evidence) {
    return "（无可用历史证据）";
  }
  const lines: string[] = [
    `章节序号：第${evidence.chapterOrder}章`,
    `正文存在：${evidence.hasContent ? "是" : "否"}`,
    `正文哈希：${evidence.contentHash.slice(0, 16)}`,
  ];
  if (evidence.summary) lines.push(`章节摘要：${evidence.summary}`);
  if (evidence.keyEvents) lines.push(`关键事件：${evidence.keyEvents}`);
  if (evidence.characterStatesSummary) lines.push(`角色状态摘要：${evidence.characterStatesSummary}`);
  if (evidence.hook) lines.push(`章末钩子：${evidence.hook}`);
  if (evidence.snapshotSummary) lines.push(`状态快照概述：${evidence.snapshotSummary}`);
  if (evidence.characterStates.length > 0) {
    lines.push("角色状态明细：");
    for (const item of evidence.characterStates.slice(0, 12)) {
      lines.push(`- ${item.characterId}: state=${item.summary ?? "无"} | goal=${item.currentGoal ?? "无"} | emotion=${item.emotion ?? "无"}`);
    }
  }
  if (evidence.relationStates.length > 0) {
    lines.push("关系状态明细：");
    for (const item of evidence.relationStates.slice(0, 10)) {
      lines.push(`- ${item.sourceCharacterId} -> ${item.targetCharacterId}: ${item.summary ?? "无"}`);
    }
  }
  if (evidence.informationStates.length > 0) {
    lines.push("信息/认知与秘密明细：");
    for (const item of evidence.informationStates.slice(0, 12)) {
      lines.push(`- [${item.holderType}${item.holderRefId ? `:${item.holderRefId}` : ""}] (${item.status}) ${item.fact}`);
    }
  }
  if (evidence.foreshadowStates.length > 0) {
    lines.push("伏笔状态明细：");
    for (const item of evidence.foreshadowStates.slice(0, 10)) {
      lines.push(`- ${item.title} (${item.status}): ${item.summary ?? "无"}`);
    }
  }
  if (evidence.facts.length > 0) {
    lines.push("一致性事实：");
    for (const fact of evidence.facts.slice(0, 12)) {
      lines.push(`- ${fact}`);
    }
  }
  return lines.join("\n");
}
