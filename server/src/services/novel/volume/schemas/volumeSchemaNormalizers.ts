import {
  normalizeChapterPayoffPlans,
} from "@novelfoundry/shared/types/canonicalState";
import {
  getVolumeBeatRoleLabel,
  getVolumeBeatSlot,
  resolveVolumeBeatSlotKey,
} from "@novelfoundry/shared/types/volumeBeatSlots";

function normalizeObjectAlias(raw: unknown, aliasMap: Record<string, string[]>): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const record = raw as Record<string, unknown>;
  const normalized: Record<string, unknown> = { ...record };

  for (const [targetKey, aliases] of Object.entries(aliasMap)) {
    if (normalized[targetKey] !== undefined && normalized[targetKey] !== null) {
      continue;
    }
    const matchedAlias = aliases.find((alias) => record[alias] !== undefined && record[alias] !== null);
    if (matchedAlias) {
      normalized[targetKey] = record[matchedAlias];
    }
  }

  return normalized;
}

function normalizeInteger(value: unknown): unknown {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.round(value);
  }
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) {
      return Math.round(parsed);
    }
  }
  return value;
}

function normalizeStringArray(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value;
  }
  if (typeof value === "string") {
    return value
      .split(/[\n,，;；、|]/g)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return value;
}

function normalizeTextValue(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(Math.round(value));
  }
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeVolumeReference(value: unknown): unknown {
  const normalized = normalizeTextValue(value);
  if (!normalized) {
    return value;
  }
  const volumeMatch = normalized.match(/(?:volume|卷|第)?\s*(\d+)(?:\s*卷)?$/i);
  return volumeMatch?.[1] ?? normalized;
}

function normalizeRebalanceSeverity(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (normalized === "high" || normalized === "medium" || normalized === "low") {
    return normalized;
  }
  if (normalized === "urgent" || normalized === "critical") {
    return "high";
  }
  if (normalized === "mid") {
    return "medium";
  }
  if (normalized === "minor") {
    return "low";
  }
  return value;
}

function normalizeRebalanceDirection(value: unknown, actions?: unknown): unknown {
  const normalizedActions = normalizeStringArray(actions);
  const normalizedActionList = Array.isArray(normalizedActions)
    ? normalizedActions.map((item) => String(item).trim().toLowerCase()).filter(Boolean)
    : [];

  if (normalizedActionList.length === 1 && normalizedActionList[0] === "hold") {
    return "hold";
  }

  if (typeof value !== "string") {
    return value;
  }

  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  switch (normalized) {
    case "pull_forward":
    case "pullforward":
    case "backward":
    case "back":
      return "pull_forward";
    case "push_back":
    case "pushback":
    case "forward":
    case "next":
      return "push_back";
    case "tighten_current":
    case "tighten":
    case "compress_current":
      return "tighten_current";
    case "expand_adjacent":
    case "expand":
    case "expand_neighbor":
    case "expand_neighbour":
    case "adjacent":
      return "expand_adjacent";
    case "hold":
    case "no_change":
    case "none":
    case "stable":
      return "hold";
    default:
      return value;
  }
}

export function normalizeBeatPayload(raw: unknown): unknown {
  const normalized = normalizeObjectAlias(raw, {
    key: ["beatKey", "stageKey", "id", "slot", "slotKey", "roleKey"],
    label: ["beatLabel", "stageLabel", "roleLabel", "职能", "节奏职能"],
    title: ["shortTitle", "customTitle", "displayTitle", "name", "短标题", "本卷标题"],
    summary: ["beatSummary", "description", "detail", "content", "摘要", "概要", "说明"],
    chapterSpanHint: [
      "chapterSpan",
      "chapterRange",
      "chapterWindow",
      "chapterHint",
      "spanHint",
      "chapter_span_hint",
      "章节范围",
      "章数范围",
    ],
    mustDeliver: [
      "deliverables",
      "mustHit",
      "mustLand",
      "requiredPayoffs",
      "requiredPoints",
      "payoffs",
      "deliver",
      "must_deliver",
      "关键兑现",
      "必要兑现",
    ],
  });

  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
    return normalized;
  }

  const record = normalized as Record<string, unknown>;
  const rawKey = typeof record.key === "string" ? record.key : "";
  const rawLabel = typeof record.label === "string" ? record.label : "";
  const rawTitle = typeof record.title === "string" ? record.title.trim() : "";
  const resolvedKey = resolveVolumeBeatSlotKey(rawKey) ?? resolveVolumeBeatSlotKey(rawLabel);
  const roleLabel = resolvedKey
    ? getVolumeBeatRoleLabel(resolvedKey)
    : (rawLabel.trim() || "节奏段");
  const slot = resolvedKey ? getVolumeBeatSlot(resolvedKey) : null;
  const aliasTokens = new Set(
    [roleLabel, ...(slot?.aliases ?? [])]
      .map((item) => item.trim().toLowerCase().replace(/[\s_\-·・]+/g, ""))
      .filter(Boolean),
  );
  let title = rawTitle;
  if (!title && rawLabel.trim() && rawLabel.trim() !== roleLabel) {
    const prefix = `${roleLabel} · `;
    const candidate = rawLabel.trim().startsWith(prefix)
      ? rawLabel.trim().slice(prefix.length).trim()
      : rawLabel.trim();
    const candidateToken = candidate.toLowerCase().replace(/[\s_\-·・]+/g, "");
    if (!aliasTokens.has(candidateToken)) {
      title = candidate;
    }
  }
  if (title === roleLabel || aliasTokens.has(title.toLowerCase().replace(/[\s_\-·・]+/g, ""))) {
    title = "";
  }

  return {
    ...record,
    key: resolvedKey ?? rawKey.trim(),
    label: roleLabel,
    title: title || null,
    mustDeliver: normalizeStringArray(record.mustDeliver),
  };
}

export function normalizeChapterListItemPayload(raw: unknown, expectedBeatKey?: string): unknown {
  const normalized = normalizeObjectAlias(raw, {
    title: ["chapterTitle", "name"],
    summary: ["description", "content", "outline"],
    beatKey: ["beat", "beat_key", "stageKey", "stage_key"],
    payoffRefs: ["payoff_refs", "payoffs", "兑现关联"],
    payoffPlans: ["payoff_plans", "payoffOperations", "payoff_operations", "伏笔安排"],
  });
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
    return normalized;
  }
  const record = normalized as Record<string, unknown>;
  const payoffPlans = normalizeChapterPayoffPlans(record.payoffPlans);
  const rawPayoffRefs = normalizeStringArray(record.payoffRefs);
  const payoffRefs = Array.from(new Set([
    ...(Array.isArray(rawPayoffRefs) ? rawPayoffRefs.map((item) => String(item).trim()).filter(Boolean) : []),
    ...payoffPlans.map((plan) => plan.ledgerKey),
  ])).slice(0, 8);
  return {
    ...record,
    ...(expectedBeatKey && record.beatKey == null ? { beatKey: expectedBeatKey } : {}),
    payoffRefs,
    payoffPlans,
  };
}

export function normalizeChapterBeatBlockPayload(
  raw: unknown,
  config: {
    expectedBeatKey?: string;
    expectedBeatLabel?: string | null;
  } = {},
): unknown {
  const expectedBeatLabel = config.expectedBeatLabel?.trim();
  if (Array.isArray(raw) && config.expectedBeatKey && expectedBeatLabel) {
    return {
      beatKey: config.expectedBeatKey,
      beatLabel: expectedBeatLabel,
      chapterCount: raw.length,
      chapters: raw.map((item) => normalizeChapterListItemPayload(item, config.expectedBeatKey)),
    };
  }

  const normalized = normalizeObjectAlias(raw, {
    beatKey: ["beat", "beat_key", "stageKey", "stage_key"],
    beatLabel: ["label", "beat", "beat_label", "stageLabel", "stage_label", "name", "title"],
    chapterCount: ["count", "chapter_count", "chapterTotal", "chapter_total"],
    chapters: ["items", "chapterList", "chapter_list"],
  });

  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
    return normalized;
  }

  const record = normalized as Record<string, unknown>;
  return {
    ...record,
    chapterCount: normalizeInteger(record.chapterCount),
    chapters: Array.isArray(record.chapters)
      ? record.chapters.map((item) => normalizeChapterListItemPayload(item, config.expectedBeatKey))
      : record.chapters,
  };
}

export function normalizeBeatSheetPayload(raw: unknown): unknown {
  if (Array.isArray(raw)) {
    return { beats: raw };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }

  const record = raw as Record<string, unknown>;
  const candidates = [
    record.beats,
    record.items,
    record.stages,
    record.outline,
    record.beatSheet,
  ];

  let beats = record.beats;
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      beats = candidate;
      break;
    }
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const nestedBeats = (candidate as { beats?: unknown }).beats;
      if (Array.isArray(nestedBeats)) {
        beats = nestedBeats;
        break;
      }
    }
  }

  return {
    ...record,
    beats,
  };
}

export function normalizeRebalanceDecisionPayload(raw: unknown): unknown {
  const normalized = normalizeObjectAlias(raw, {
    anchorVolumeId: ["anchorVolume", "anchorVolumeOrder", "anchorVolumeRef", "sourceVolumeId", "sourceVolumeOrder"],
    affectedVolumeId: ["affectedVolume", "affectedVolumeOrder", "affectedVolumeRef", "adjacentVolumeId", "adjacentVolumeOrder", "targetVolumeId", "targetVolumeOrder", "neighborVolumeId", "neighborVolumeOrder"],
    direction: ["rebalanceDirection", "adjustDirection", "moveDirection"],
    severity: ["impactLevel", "priority", "risk"],
    summary: ["reason", "detail", "explanation"],
    actions: ["recommendedActions", "actionItems", "suggestedActions", "recommendations"],
  });

  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
    return normalized;
  }

  const record = normalized as Record<string, unknown>;
  const normalizedDirection = normalizeRebalanceDirection(record.direction, record.actions);
  const normalizedActions = normalizeStringArray(record.actions);
  const fallbackActions = Array.isArray(normalizedActions) && normalizedActions.length > 0
    ? normalizedActions
    : normalizedDirection === "hold"
      ? ["hold"]
      : normalizedActions;
  return {
    ...record,
    anchorVolumeId: normalizeVolumeReference(record.anchorVolumeId),
    affectedVolumeId: normalizeVolumeReference(record.affectedVolumeId),
    direction: normalizedDirection,
    severity: normalizeRebalanceSeverity(record.severity),
    actions: fallbackActions,
  };
}

export function normalizeRebalancePayload(raw: unknown): unknown {
  if (Array.isArray(raw)) {
    return { decisions: raw };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }

  const record = raw as Record<string, unknown>;
  const candidates = [
    record.decisions,
    record.items,
    record.recommendations,
    record.rebalanceDecisions,
  ];

  let decisions = record.decisions;
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      decisions = candidate;
      break;
    }
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const nestedDecisions = (candidate as { decisions?: unknown }).decisions;
      if (Array.isArray(nestedDecisions)) {
        decisions = nestedDecisions;
        break;
      }
    }
  }

  return {
    ...record,
    decisions,
  };
}
