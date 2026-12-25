import { createHash } from "node:crypto";
import type { PayoffLedgerEvidence, PayoffLedgerScopeType, PayoffLedgerStatus } from "@novelfoundry/shared/types/payoffLedger";
import { trimThenDelimitUntrustedText } from "../../../prompting/core/contextBudget";

export interface HostPayoffSetupAnchor {
  __hostMeta: "setup_anchor";
  chapterId: string;
  chapterOrder: number | null;
  sourceContentHash: string;
  excerptHash: string;
  startOffset: number;
  endOffset: number;
}

export interface HostPayoffUserRetirement {
  __hostMeta: "user_retirement";
  retiredAt: string;
  reason: string;
}

export type PayoffHostMetadataEntry = HostPayoffSetupAnchor | HostPayoffUserRetirement;

export type PayoffDormancyLevel =
  | "healthy"
  | "in_window"
  | "overdue"
  | "dormant"
  | "planned_dormant";

export interface PayoffDormancyHealth {
  level: PayoffDormancyLevel;
  chaptersSinceLastTouch: number | null;
  thresholdChapters: number;
  summary: string;
}

export const DORMANCY_THRESHOLD_BY_SCOPE: Record<PayoffLedgerScopeType, number> = {
  chapter: 5,
  volume: 15,
  book: 30,
};

export function hashExactExcerpt(excerpt: string): string {
  return createHash("sha256").update(excerpt, "utf8").digest("hex");
}

function isHostMetaEntry(value: unknown): value is PayoffHostMetadataEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const tag = (value as { __hostMeta?: unknown }).__hostMeta;
  return tag === "setup_anchor" || tag === "user_retirement";
}

function isValidSetupAnchor(value: unknown): value is HostPayoffSetupAnchor {
  if (!isHostMetaEntry(value) || value.__hostMeta !== "setup_anchor") {
    return false;
  }
  const v = value as unknown as Record<string, unknown>;
  return typeof v.chapterId === "string"
    && v.chapterId.trim().length > 0
    && typeof v.sourceContentHash === "string"
    && v.sourceContentHash.trim().length > 0
    && typeof v.excerptHash === "string"
    && v.excerptHash.trim().length > 0
    && typeof v.startOffset === "number"
    && Number.isInteger(v.startOffset)
    && v.startOffset >= 0
    && typeof v.endOffset === "number"
    && Number.isInteger(v.endOffset)
    && v.endOffset > v.startOffset;
}

function isValidUserRetirement(value: unknown): value is HostPayoffUserRetirement {
  if (!isHostMetaEntry(value) || value.__hostMeta !== "user_retirement") {
    return false;
  }
  const v = value as unknown as Record<string, unknown>;
  return typeof v.retiredAt === "string" && v.retiredAt.trim().length > 0;
}

export function splitPayoffEvidenceAndHostMetadata(rawEvidenceJson: string | null | undefined): {
  publicEvidence: PayoffLedgerEvidence[];
  setupAnchors: HostPayoffSetupAnchor[];
  userRetirement: HostPayoffUserRetirement | null;
} {
  if (!rawEvidenceJson?.trim()) {
    return { publicEvidence: [], setupAnchors: [], userRetirement: null };
  }
  try {
    const parsed = JSON.parse(rawEvidenceJson) as unknown;
    if (!Array.isArray(parsed)) {
      return { publicEvidence: [], setupAnchors: [], userRetirement: null };
    }
    const publicEvidence: PayoffLedgerEvidence[] = [];
    const setupAnchors: HostPayoffSetupAnchor[] = [];
    let userRetirement: HostPayoffUserRetirement | null = null;
    for (const item of parsed) {
      if (isValidSetupAnchor(item)) {
        setupAnchors.push(item);
        continue;
      }
      if (isValidUserRetirement(item)) {
        userRetirement = item;
        continue;
      }
      if (isHostMetaEntry(item)) {
        continue;
      }
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const summary = typeof (item as { summary?: unknown }).summary === "string"
          ? (item as { summary: string }).summary.trim()
          : "";
        if (summary) {
          publicEvidence.push(item as PayoffLedgerEvidence);
        }
      }
    }
    return { publicEvidence, setupAnchors, userRetirement };
  } catch {
    return { publicEvidence: [], setupAnchors: [], userRetirement: null };
  }
}

export function isUserRetiredPayoff(rawEvidenceJson: string | null | undefined): boolean {
  return splitPayoffEvidenceAndHostMetadata(rawEvidenceJson).userRetirement !== null;
}

export function mergePayoffEvidenceWithHostMetadata(input: {
  nextPublicEvidence: PayoffLedgerEvidence[];
  previousRawEvidenceJson?: string | null;
  additionalAnchors?: HostPayoffSetupAnchor[];
  setUserRetirement?: HostPayoffUserRetirement | null | "keep";
}): string {
  const prev = splitPayoffEvidenceAndHostMetadata(input.previousRawEvidenceJson);
  const anchorMap = new Map<string, HostPayoffSetupAnchor>();
  for (const anchor of [...prev.setupAnchors, ...(input.additionalAnchors ?? [])]) {
    const key = `${anchor.chapterId}:${anchor.startOffset}:${anchor.endOffset}:${anchor.excerptHash}`;
    if (!anchorMap.has(key)) {
      anchorMap.set(key, anchor);
    }
  }
  const anchors = Array.from(anchorMap.values()).slice(0, 3);
  const retirement = input.setUserRetirement === "keep" || input.setUserRetirement === undefined
    ? prev.userRetirement
    : input.setUserRetirement;
  const combined: Array<PayoffLedgerEvidence | PayoffHostMetadataEntry> = [
    ...input.nextPublicEvidence.filter((item) => typeof item?.summary === "string" && item.summary.trim().length > 0),
    ...anchors,
    ...(retirement ? [retirement] : []),
  ];
  return JSON.stringify(combined);
}

/**
 * Grounds a candidate setup quote in the exact persisted UTF-16 chapter content.
 * Returns null if the quote is missing, too short, or occurs ambiguously more than once.
 */
export function buildVerifiedSetupAnchor(input: {
  chapterId: string;
  chapterOrder: number | null;
  chapterContent: string;
  sourceContentHash: string;
  candidateExcerpt: string;
}): HostPayoffSetupAnchor | null {
  const candidate = input.candidateExcerpt.trim();
  if (candidate.length < 8 || candidate.length > 240) {
    return null;
  }
  const firstIndex = input.chapterContent.indexOf(candidate);
  if (firstIndex < 0) {
    return null;
  }
  // Reject ambiguous duplicate matches so offsets never point to the wrong scene.
  if (input.chapterContent.indexOf(candidate, firstIndex + 1) >= 0) {
    return null;
  }
  return {
    __hostMeta: "setup_anchor",
    chapterId: input.chapterId,
    chapterOrder: input.chapterOrder,
    sourceContentHash: input.sourceContentHash,
    excerptHash: hashExactExcerpt(candidate),
    startOffset: firstIndex,
    endOffset: firstIndex + candidate.length,
  };
}

/**
 * Re-verifies exact UTF-16 offsets and excerptHash against current persisted chapter text.
 * Whitespace shifts that leave normalized contentHash unchanged are caught by excerptHash!
 */
export function readVerifiedSetupAnchorExcerpt(input: {
  anchor: HostPayoffSetupAnchor;
  chapterContent: string | null | undefined;
  maxChars?: number;
}): string | null {
  const { anchor, chapterContent } = input;
  if (typeof chapterContent !== "string" || !chapterContent) {
    return null;
  }
  if (anchor.startOffset < 0 || anchor.endOffset > chapterContent.length || anchor.endOffset <= anchor.startOffset) {
    return null;
  }
  const slice = chapterContent.slice(anchor.startOffset, anchor.endOffset);
  if (hashExactExcerpt(slice) !== anchor.excerptHash) {
    return null;
  }
  return trimThenDelimitUntrustedText({
    text: slice,
    maxChars: Math.min(200, Math.max(60, input.maxChars ?? 140)),
    tagName: "setup_anchor",
  });
}

export function computePayoffDormancyHealth(input: {
  scopeType: PayoffLedgerScopeType;
  currentStatus: PayoffLedgerStatus;
  firstSeenChapterOrder: number | null;
  lastTouchedChapterOrder: number | null;
  targetStartChapterOrder: number | null;
  targetEndChapterOrder: number | null;
  currentChapterOrder: number;
}): PayoffDormancyHealth {
  const thresholdChapters = DORMANCY_THRESHOLD_BY_SCOPE[input.scopeType] ?? 15;
  const lastTouch = input.lastTouchedChapterOrder ?? input.firstSeenChapterOrder;
  const chaptersSinceLastTouch = typeof lastTouch === "number" && Number.isFinite(lastTouch)
    ? Math.max(0, input.currentChapterOrder - lastTouch)
    : null;

  if (input.currentStatus === "paid_off" || input.currentStatus === "failed") {
    return {
      level: "healthy",
      chaptersSinceLastTouch,
      thresholdChapters,
      summary: "已完结或已终止。",
    };
  }
  if (
    input.currentStatus === "overdue"
    || (typeof input.targetEndChapterOrder === "number" && input.targetEndChapterOrder < input.currentChapterOrder)
  ) {
    return {
      level: "overdue",
      chaptersSinceLastTouch,
      thresholdChapters,
      summary: `已超过目标兑现窗口（截止第${input.targetEndChapterOrder ?? "?"}章），建议在后续卷/章安排推进或明确弃线。`,
    };
  }
  if (
    typeof input.targetStartChapterOrder === "number"
    && input.targetStartChapterOrder > input.currentChapterOrder
  ) {
    return {
      level: chaptersSinceLastTouch !== null && chaptersSinceLastTouch >= thresholdChapters
        ? "planned_dormant"
        : "healthy",
      chaptersSinceLastTouch,
      thresholdChapters,
      summary: `计划内远期长线（目标窗口第${input.targetStartChapterOrder}-${input.targetEndChapterOrder ?? "?"}章）。`,
    };
  }
  if (
    typeof input.targetEndChapterOrder === "number"
    && input.targetEndChapterOrder <= input.currentChapterOrder + 5
  ) {
    return {
      level: "in_window",
      chaptersSinceLastTouch,
      thresholdChapters,
      summary: `已进入临近兑现窗口（截止第${input.targetEndChapterOrder}章）。`,
    };
  }
  if (chaptersSinceLastTouch !== null && chaptersSinceLastTouch >= thresholdChapters) {
    return {
      level: "dormant",
      chaptersSinceLastTouch,
      thresholdChapters,
      summary: `已连续 ${chaptersSinceLastTouch} 章未在正文中触碰（${input.scopeType} 阈值 ${thresholdChapters} 章），建议决定排入下卷回收、续热提醒或显式弃线。`,
    };
  }
  return {
    level: "healthy",
    chaptersSinceLastTouch,
    thresholdChapters,
    summary: "伏笔处于正常推进状态。",
  };
}
