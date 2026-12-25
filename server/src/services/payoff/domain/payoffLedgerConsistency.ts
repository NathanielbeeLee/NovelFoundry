import type { OpenConflict } from "@novelfoundry/shared/types/novel";
import { buildContentHash } from "../../novel/artifacts/domain/ChapterSourceIdentity";

export class PayoffLedgerConcurrentUpdateError extends Error {
  constructor(message = "伏笔账本在 AI 对账期间已被其他章节更新，需重新对账。") {
    super(message);
    this.name = "PayoffLedgerConcurrentUpdateError";
  }
}

export interface PayoffLedgerVersionRow {
  id: string;
  novelId?: string | null;
  ledgerKey: string;
  title?: string | null;
  summary?: string | null;
  scopeType?: string | null;
  currentStatus: string;
  targetStartChapterOrder?: number | null;
  targetEndChapterOrder?: number | null;
  firstSeenChapterOrder?: number | null;
  lastTouchedChapterOrder?: number | null;
  lastTouchedChapterId?: string | null;
  setupChapterId?: string | null;
  payoffChapterId?: string | null;
  lastSnapshotId?: string | null;
  sourceRefsJson?: string | null;
  evidenceJson?: string | null;
  riskSignalsJson?: string | null;
  statusReason?: string | null;
  confidence?: number | null;
  createdAt?: Date | null;
  updatedAt: Date;
}

export function buildPayoffLedgerVersionFingerprint(rows: PayoffLedgerVersionRow[]): string {
  return rows
    .map((row) => JSON.stringify([
      row.id,
      row.novelId ?? null,
      row.ledgerKey,
      row.title ?? null,
      row.summary ?? null,
      row.scopeType ?? null,
      row.currentStatus,
      row.targetStartChapterOrder ?? null,
      row.targetEndChapterOrder ?? null,
      row.firstSeenChapterOrder ?? null,
      row.lastTouchedChapterOrder ?? null,
      row.lastTouchedChapterId ?? null,
      row.setupChapterId ?? null,
      row.payoffChapterId ?? null,
      row.lastSnapshotId ?? null,
      row.sourceRefsJson ?? null,
      row.evidenceJson ?? null,
      row.riskSignalsJson ?? null,
      row.statusReason ?? null,
      row.confidence ?? null,
      row.createdAt ? row.createdAt.getTime() : null,
      row.updatedAt.getTime(),
    ]))
    .sort((left, right) => left.localeCompare(right))
    .join("\u001e");
}

export interface PayoffChapterOrderRow {
  id: string;
  order: number;
  content: string | null;
}

export function buildPayoffUpstreamSnapshot(
  chapters: PayoffChapterOrderRow[],
  sourceChapterId: string,
): { sourceOrder: number | null; upstreamSignature: string } {
  const source = chapters.find((chapter) => chapter.id === sourceChapterId);
  const sourceOrder = source?.order ?? null;
  if (sourceOrder === null) {
    return { sourceOrder: null, upstreamSignature: "" };
  }
  const upstreamSignature = chapters
    .filter((chapter) => chapter.id !== sourceChapterId && chapter.order < sourceOrder)
    .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
    .map((chapter) => `${chapter.id}:${chapter.order}:${buildContentHash(chapter.content ?? "")}`)
    .join("|");
  return { sourceOrder, upstreamSignature };
}

export function compactPayoffText(value: string | null | undefined, fallback = "无"): string {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  return normalized || fallback;
}

export function safeParsePayoffJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw?.trim()) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function normalizePayoffConflict(row: {
  id: string;
  novelId: string;
  chapterId: string | null;
  sourceSnapshotId: string | null;
  sourceIssueId: string | null;
  sourceType: string;
  conflictType: string;
  conflictKey: string;
  title: string;
  summary: string;
  severity: string;
  status: string;
  evidenceJson: string | null;
  affectedCharacterIdsJson: string | null;
  resolutionHint: string | null;
  lastSeenChapterOrder: number | null;
  createdAt: Date;
  updatedAt: Date;
}): OpenConflict {
  return {
    id: row.id,
    novelId: row.novelId,
    chapterId: row.chapterId,
    sourceSnapshotId: row.sourceSnapshotId,
    sourceIssueId: row.sourceIssueId,
    sourceType: row.sourceType,
    conflictType: row.conflictType,
    conflictKey: row.conflictKey,
    title: row.title,
    summary: row.summary,
    severity: row.severity,
    status: row.status,
    evidenceJson: row.evidenceJson,
    affectedCharacterIdsJson: row.affectedCharacterIdsJson,
    resolutionHint: row.resolutionHint,
    lastSeenChapterOrder: row.lastSeenChapterOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function formatMajorPayoffs(rawPlanJson: string | null | undefined): string {
  const parsed = safeParsePayoffJson<{ major_payoffs?: unknown }>(rawPlanJson, {});
  const majorPayoffs = Array.isArray(parsed.major_payoffs)
    ? parsed.major_payoffs.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  return majorPayoffs.length > 0
    ? majorPayoffs.map((item, index) => `${index + 1}. ${item}`).join("\n")
    : "无";
}
