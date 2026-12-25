import type { FullTrustedStoryStateSnapshot } from "../../infrastructure/TrustedSnapshotSelector";

export type HistoricalFieldDisposition =
  | "unchanged"
  | "set"
  | "clear"
  | "unknown"
  | "pending_review";

export interface FoldedPendingInformationItem {
  holderType: string;
  holderRefId: string | null;
  fact: string;
  status: string;
  sourceChapterOrder: number;
}

export interface FoldedScopedSecretItem {
  holderCharacterId: string | null;
  fact: string;
  status: string;
  sourceChapterOrder: number;
}

export interface FoldedHistoricalStoryState extends FullTrustedStoryStateSnapshot {
  foldedSnapshotIds: string[];
  foldedChapterOrders: number[];
  latestTrustedChapterOrder: number | null;
  fieldDispositions: Record<string, HistoricalFieldDisposition>;
  clearedFacts: string[];
  resolvedForeshadowTitles: string[];
  pendingInformationStates: FoldedPendingInformationItem[];
  characterScopedSecrets: FoldedScopedSecretItem[];
  confirmedPublicFacts: string[];
}

const CLEAR_TEXT_SENTINELS = new Set(["__clear__", "[clear]", "[已清除]", "[cleared]"]);
const UNKNOWN_TEXT_SENTINELS = new Set(["__unknown__", "[unknown]", "[未知]"]);
const CLEAR_PREFIXES = ["__clear__:", "[clear]", "[已清除]", "[cleared]"];
const UNKNOWN_PREFIXES = ["__unknown__:", "[unknown]", "[未知]"];
const PENDING_PREFIXES = ["__pending_review__:", "[pending_review]", "[待确认]"];

const INFO_CLEAR_STATUSES = new Set([
  "cleared",
  "clear",
  "invalidated",
  "revoked",
  "removed",
  "obsolete",
  "retracted",
  "false",
  "debunked",
  "resolved",
  "transferred",
]);

const INFO_UNKNOWN_STATUSES = new Set(["unknown", "uncertain", "unverified"]);
const INFO_PENDING_STATUSES = new Set(["pending_review", "pending", "proposed"]);
const INFO_PUBLIC_REVEAL_STATUSES = new Set(["revealed", "public", "disclosed"]);

const FORESHADOW_CLEAR_STATUSES = new Set([
  "paid_off",
  "resolved",
  "cleared",
  "clear",
  "failed",
  "invalidated",
  "removed",
  "cancelled",
  "dropped",
]);

const FORESHADOW_PENDING_STATUSES = new Set(["pending_review", "pending", "proposed"]);
const FORESHADOW_UNKNOWN_STATUSES = new Set(["unknown", "uncertain"]);

function compactText(value: string | null | undefined): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function normalizeKey(value: string | null | undefined): string {
  return compactText(value).toLowerCase();
}

interface RawStateFoldDirectives {
  characterDispositions?: Record<string, Record<string, HistoricalFieldDisposition>>;
  clearedFacts?: string[];
  clearedForeshadows?: string[];
  clearedRelations?: Array<{ sourceCharacterId?: string; targetCharacterId?: string }>;
}

function parseRawStateDirectives(rawStateJson: string | null | undefined): RawStateFoldDirectives {
  if (!rawStateJson?.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(rawStateJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const directives = (
      parsed.fieldDispositions && typeof parsed.fieldDispositions === "object"
        ? parsed.fieldDispositions
        : parsed
    ) as Record<string, unknown>;
    const characterDispositions =
      directives.characterStates && typeof directives.characterStates === "object" && !Array.isArray(directives.characterStates)
        ? (directives.characterStates as Record<string, Record<string, HistoricalFieldDisposition>>)
        : undefined;
    const clearedFacts = Array.isArray(parsed.clearedFacts)
      ? parsed.clearedFacts.map((item) => compactText(String(item ?? ""))).filter(Boolean)
      : Array.isArray(directives.clearedFacts)
        ? directives.clearedFacts.map((item) => compactText(String(item ?? ""))).filter(Boolean)
        : undefined;
    const clearedForeshadows = Array.isArray(parsed.clearedForeshadows)
      ? parsed.clearedForeshadows.map((item) => compactText(String(item ?? ""))).filter(Boolean)
      : Array.isArray(directives.clearedForeshadows)
        ? directives.clearedForeshadows.map((item) => compactText(String(item ?? ""))).filter(Boolean)
        : undefined;
    const clearedRelations = Array.isArray(parsed.clearedRelations)
      ? (parsed.clearedRelations as Array<{ sourceCharacterId?: string; targetCharacterId?: string }>)
      : Array.isArray(directives.clearedRelations)
        ? (directives.clearedRelations as Array<{ sourceCharacterId?: string; targetCharacterId?: string }>)
        : undefined;
    return {
      characterDispositions,
      clearedFacts,
      clearedForeshadows,
      clearedRelations,
    };
  } catch {
    return {};
  }
}

function classifyNullableStringField(
  rawValue: string | null | undefined,
  explicitDisposition?: HistoricalFieldDisposition,
): { disposition: HistoricalFieldDisposition; value: string | null } {
  if (explicitDisposition === "clear") {
    return { disposition: "clear", value: null };
  }
  if (explicitDisposition === "unknown") {
    return { disposition: "unknown", value: null };
  }
  if (explicitDisposition === "pending_review") {
    return { disposition: "pending_review", value: compactText(rawValue) || null };
  }
  if (explicitDisposition === "unchanged") {
    return { disposition: "unchanged", value: null };
  }
  const text = compactText(rawValue);
  if (!text) {
    return { disposition: "unchanged", value: null };
  }
  const lower = text.toLowerCase();
  if (CLEAR_TEXT_SENTINELS.has(lower)) {
    return { disposition: "clear", value: null };
  }
  if (UNKNOWN_TEXT_SENTINELS.has(lower)) {
    return { disposition: "unknown", value: null };
  }
  for (const prefix of PENDING_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return { disposition: "pending_review", value: text.slice(prefix.length).trim() || null };
    }
  }
  return { disposition: "set", value: text };
}

interface ParsedFactEntry {
  disposition: HistoricalFieldDisposition;
  fact: string;
}

function parseFactListJson(rawJson: string | null | undefined): ParsedFactEntry[] {
  if (!rawJson?.trim()) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const entries: ParsedFactEntry[] = [];
  for (const item of parsed) {
    if (typeof item === "string") {
      const text = compactText(item);
      if (!text) continue;
      const lower = text.toLowerCase();
      const clearPrefix = CLEAR_PREFIXES.find((prefix) => lower.startsWith(prefix));
      if (clearPrefix) {
        const fact = compactText(text.slice(clearPrefix.length));
        if (fact) entries.push({ disposition: "clear", fact });
        continue;
      }
      const unknownPrefix = UNKNOWN_PREFIXES.find((prefix) => lower.startsWith(prefix));
      if (unknownPrefix) {
        const fact = compactText(text.slice(unknownPrefix.length));
        if (fact) entries.push({ disposition: "unknown", fact });
        continue;
      }
      const pendingPrefix = PENDING_PREFIXES.find((prefix) => lower.startsWith(prefix));
      if (pendingPrefix) {
        const fact = compactText(text.slice(pendingPrefix.length));
        if (fact) entries.push({ disposition: "pending_review", fact });
        continue;
      }
      entries.push({ disposition: "set", fact: text });
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      const fact = compactText(String(record.fact ?? record.text ?? record.value ?? ""));
      if (!fact) continue;
      const rawOp = normalizeKey(String(record.op ?? record.disposition ?? record.status ?? "set"));
      const disposition: HistoricalFieldDisposition =
        rawOp === "clear" || rawOp === "cleared" || rawOp === "remove" || rawOp === "removed" || rawOp === "delete"
          ? "clear"
          : rawOp === "unknown" || rawOp === "uncertain"
            ? "unknown"
            : rawOp === "pending_review" || rawOp === "pending"
              ? "pending_review"
              : rawOp === "unchanged"
                ? "unchanged"
                : "set";
      entries.push({ disposition, fact });
    }
  }
  return entries;
}

function applyFactEntries(
  activeMap: Map<string, string>,
  clearedKeys: Set<string>,
  entries: ParsedFactEntry[],
  fieldDispositions: Record<string, HistoricalFieldDisposition>,
  keyPrefix: string,
): void {
  for (const entry of entries) {
    const key = normalizeKey(entry.fact);
    if (!key) continue;
    if (entry.disposition === "unchanged") {
      continue;
    }
    if (entry.disposition === "clear") {
      activeMap.delete(key);
      clearedKeys.add(key);
      fieldDispositions[`${keyPrefix}:${key}`] = "clear";
      continue;
    }
    if (entry.disposition === "unknown") {
      activeMap.delete(key);
      clearedKeys.add(key);
      fieldDispositions[`${keyPrefix}:${key}`] = "unknown";
      continue;
    }
    if (entry.disposition === "pending_review") {
      // Pending review proposals must NEVER overwrite or insert into confirmed folded facts.
      if (!activeMap.has(key)) {
        fieldDispositions[`${keyPrefix}:${key}`] = "pending_review";
      }
      continue;
    }
    clearedKeys.delete(key);
    activeMap.set(key, entry.fact);
    fieldDispositions[`${keyPrefix}:${key}`] = "set";
  }
}

export function foldHistoricalSnapshots(
  snapshots: FullTrustedStoryStateSnapshot[],
): FoldedHistoricalStoryState | null {
  if (snapshots.length === 0) {
    return null;
  }

  const ordered = snapshots.slice().sort((left, right) => {
    const leftOrder = left.sourceChapter?.order ?? 0;
    const rightOrder = right.sourceChapter?.order ?? 0;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    const leftCreated = left.createdAt instanceof Date ? left.createdAt.getTime() : new Date(left.createdAt).getTime();
    const rightCreated = right.createdAt instanceof Date ? right.createdAt.getTime() : new Date(right.createdAt).getTime();
    if (leftCreated !== rightCreated) return leftCreated - rightCreated;
    return left.id.localeCompare(right.id);
  });

  const latest = ordered[ordered.length - 1];
  const fieldDispositions: Record<string, HistoricalFieldDisposition> = {};
  const clearedFacts = new Set<string>();
  const resolvedForeshadowTitles = new Set<string>();
  const pendingInformationStates: FoldedPendingInformationItem[] = [];

  type MutableCharacterFold = {
    row: FullTrustedStoryStateSnapshot["characterStates"][number];
    knownFacts: Map<string, string>;
    clearedKnownFacts: Set<string>;
    misbeliefs: Map<string, string>;
    clearedMisbeliefs: Set<string>;
  };
  const characterFolds = new Map<string, MutableCharacterFold>();
  const relationFolds = new Map<string, FullTrustedStoryStateSnapshot["relationStates"][number]>();
  const activeInfoByKey = new Map<string, FullTrustedStoryStateSnapshot["informationStates"][number] & { sourceChapterOrder: number }>();
  const activeForeshadowByKey = new Map<string, FullTrustedStoryStateSnapshot["foreshadowStates"][number]>();

  for (const snapshot of ordered) {
    const chapterOrder = snapshot.sourceChapter?.order ?? 0;
    const directives = parseRawStateDirectives(snapshot.rawStateJson);

    // Apply explicit snapshot-level cleared relations.
    for (const rel of directives.clearedRelations ?? []) {
      if (rel.sourceCharacterId && rel.targetCharacterId) {
        const pairKey = `${rel.sourceCharacterId}:${rel.targetCharacterId}`;
        relationFolds.delete(pairKey);
        fieldDispositions[`relation:${pairKey}`] = "clear";
      }
    }

    // Apply explicit snapshot-level cleared facts across reader & character scopes.
    for (const fact of directives.clearedFacts ?? []) {
      const normalizedFact = normalizeKey(fact);
      if (!normalizedFact) continue;
      clearedFacts.add(fact);
      fieldDispositions[`fact:${normalizedFact}`] = "clear";
      for (const [infoKey, infoRow] of activeInfoByKey.entries()) {
        if (normalizeKey(infoRow.fact) === normalizedFact) {
          activeInfoByKey.delete(infoKey);
        }
      }
      for (const fold of characterFolds.values()) {
        fold.knownFacts.delete(normalizedFact);
        fold.clearedKnownFacts.add(normalizedFact);
      }
    }

    // Apply explicit snapshot-level cleared foreshadows.
    for (const title of directives.clearedForeshadows ?? []) {
      const normalizedTitle = normalizeKey(title);
      if (!normalizedTitle) continue;
      activeForeshadowByKey.delete(normalizedTitle);
      resolvedForeshadowTitles.add(title);
      fieldDispositions[`foreshadow:${normalizedTitle}`] = "clear";
    }

    // Fold CharacterState rows.
    for (const state of snapshot.characterStates ?? []) {
      const explicitForChar = directives.characterDispositions?.[state.characterId] ?? {};
      let fold = characterFolds.get(state.characterId);
      if (!fold) {
        fold = {
          row: {
            ...state,
            currentGoal: null,
            emotion: null,
            stressLevel: null,
            secretExposure: null,
            knownFactsJson: null,
            misbeliefsJson: null,
            summary: null,
          },
          knownFacts: new Map(),
          clearedKnownFacts: new Set(),
          misbeliefs: new Map(),
          clearedMisbeliefs: new Set(),
        };
        characterFolds.set(state.characterId, fold);
      }

      const stringFields: Array<"currentGoal" | "emotion" | "secretExposure" | "summary"> = [
        "currentGoal",
        "emotion",
        "secretExposure",
        "summary",
      ];
      for (const field of stringFields) {
        const result = classifyNullableStringField(state[field], explicitForChar[field]);
        const dispKey = `character:${state.characterId}:${field}`;
        if (result.disposition === "set") {
          fold.row = { ...fold.row, [field]: result.value };
          fieldDispositions[dispKey] = "set";
        } else if (result.disposition === "clear" || result.disposition === "unknown") {
          fold.row = { ...fold.row, [field]: null };
          fieldDispositions[dispKey] = result.disposition;
        } else if (result.disposition === "pending_review") {
          // Preserve confirmed value; record advisory disposition only if no confirmed value exists.
          if (!fold.row[field]) {
            fieldDispositions[dispKey] = "pending_review";
          }
        }
      }

      const stressDisp = explicitForChar.stressLevel;
      if (stressDisp === "clear" || stressDisp === "unknown") {
        fold.row = { ...fold.row, stressLevel: null };
        fieldDispositions[`character:${state.characterId}:stressLevel`] = stressDisp;
      } else if (stressDisp !== "pending_review" && typeof state.stressLevel === "number") {
        fold.row = { ...fold.row, stressLevel: state.stressLevel };
        fieldDispositions[`character:${state.characterId}:stressLevel`] = "set";
      }

      applyFactEntries(
        fold.knownFacts,
        fold.clearedKnownFacts,
        parseFactListJson(state.knownFactsJson),
        fieldDispositions,
        `character:${state.characterId}:knownFact`,
      );
      applyFactEntries(
        fold.misbeliefs,
        fold.clearedMisbeliefs,
        parseFactListJson(state.misbeliefsJson),
        fieldDispositions,
        `character:${state.characterId}:misbelief`,
      );
    }

    // Fold RelationState rows.
    for (const rel of snapshot.relationStates ?? []) {
      const pairKey = `${rel.sourceCharacterId}:${rel.targetCharacterId}`;
      const summaryCheck = classifyNullableStringField(rel.summary);
      if (summaryCheck.disposition === "clear" || summaryCheck.disposition === "unknown") {
        relationFolds.delete(pairKey);
        fieldDispositions[`relation:${pairKey}`] = summaryCheck.disposition;
        continue;
      }
      if (summaryCheck.disposition === "pending_review") {
        continue;
      }
      const existing = relationFolds.get(pairKey);
      relationFolds.set(pairKey, {
        ...(existing ?? rel),
        trustScore: rel.trustScore ?? existing?.trustScore ?? null,
        intimacyScore: rel.intimacyScore ?? existing?.intimacyScore ?? null,
        conflictScore: rel.conflictScore ?? existing?.conflictScore ?? null,
        dependencyScore: rel.dependencyScore ?? existing?.dependencyScore ?? null,
        summary: summaryCheck.disposition === "set" ? summaryCheck.value : (existing?.summary ?? null),
      });
      fieldDispositions[`relation:${pairKey}`] = "set";
    }

    // Fold InformationState rows with explicit tombstone / reveal / pending_review semantics.
    for (const info of snapshot.informationStates ?? []) {
      const fact = compactText(info.fact);
      const normalizedFact = normalizeKey(fact);
      if (!normalizedFact) continue;
      const holderType = normalizeKey(info.holderType) || "reader";
      const holderRefId = info.holderRefId?.trim() || null;
      const status = normalizeKey(info.status) || "known";
      const infoKey = `${holderType}:${holderRefId ?? ""}:${normalizedFact}`;

      if (INFO_PENDING_STATUSES.has(status)) {
        pendingInformationStates.push({
          holderType,
          holderRefId,
          fact,
          status: "pending_review",
          sourceChapterOrder: chapterOrder,
        });
        if (!activeInfoByKey.has(infoKey)) {
          fieldDispositions[`info:${infoKey}`] = "pending_review";
        }
        continue;
      }

      if (INFO_CLEAR_STATUSES.has(status) || INFO_UNKNOWN_STATUSES.has(status)) {
        const disposition: HistoricalFieldDisposition = INFO_CLEAR_STATUSES.has(status) ? "clear" : "unknown";
        activeInfoByKey.delete(infoKey);
        clearedFacts.add(fact);
        fieldDispositions[`info:${infoKey}`] = disposition;
        // If a reader/global tombstone clears a fact, remove matching unattributed entries and character knownFacts.
        if (holderType === "reader" || holderType === "global" || (holderType === "character" && !holderRefId)) {
          for (const [existingKey, existingRow] of activeInfoByKey.entries()) {
            if (
              normalizeKey(existingRow.fact) === normalizedFact
              && (holderType === "global" || existingRow.holderType === holderType)
            ) {
              activeInfoByKey.delete(existingKey);
            }
          }
          for (const fold of characterFolds.values()) {
            fold.knownFacts.delete(normalizedFact);
            fold.clearedKnownFacts.add(normalizedFact);
          }
        } else if (holderType === "character" && holderRefId) {
          const fold = characterFolds.get(holderRefId);
          if (fold) {
            fold.knownFacts.delete(normalizedFact);
            fold.clearedKnownFacts.add(normalizedFact);
          }
        }
        continue;
      }

      if ((holderType === "reader" || holderType === "public") && INFO_PUBLIC_REVEAL_STATUSES.has(status)) {
        // Public disclosure promotes a secret to reader knowledge and removes hidden-only entries for that fact.
        for (const [existingKey, existingRow] of activeInfoByKey.entries()) {
          if (existingRow.holderType === "character" && normalizeKey(existingRow.fact) === normalizedFact) {
            activeInfoByKey.delete(existingKey);
          }
        }
        const readerKey = `reader::${normalizedFact}`;
        activeInfoByKey.set(readerKey, {
          ...info,
          holderType: "reader",
          holderRefId: null,
          fact,
          status: "revealed",
          sourceChapterOrder: chapterOrder,
        });
        fieldDispositions[`info:${readerKey}`] = "set";
        continue;
      }

      activeInfoByKey.set(infoKey, {
        ...info,
        holderType,
        holderRefId,
        fact,
        status,
        sourceChapterOrder: chapterOrder,
      });
      fieldDispositions[`info:${infoKey}`] = "set";
    }

    // Fold ForeshadowState rows with terminal tombstone protection.
    for (const foreshadow of snapshot.foreshadowStates ?? []) {
      const title = compactText(foreshadow.title);
      const key = normalizeKey(title);
      if (!key) continue;
      const status = normalizeKey(foreshadow.status) || "setup";

      if (FORESHADOW_PENDING_STATUSES.has(status)) {
        if (!activeForeshadowByKey.has(key)) {
          fieldDispositions[`foreshadow:${key}`] = "pending_review";
        }
        continue;
      }
      if (FORESHADOW_CLEAR_STATUSES.has(status) || FORESHADOW_UNKNOWN_STATUSES.has(status)) {
        activeForeshadowByKey.delete(key);
        resolvedForeshadowTitles.add(title);
        fieldDispositions[`foreshadow:${key}`] = FORESHADOW_CLEAR_STATUSES.has(status) ? "clear" : "unknown";
        continue;
      }

      const existing = activeForeshadowByKey.get(key);
      resolvedForeshadowTitles.delete(title);
      activeForeshadowByKey.set(key, {
        ...(existing ?? foreshadow),
        title,
        summary: compactText(foreshadow.summary) || existing?.summary || null,
        status,
        setupChapterId: foreshadow.setupChapterId ?? existing?.setupChapterId ?? null,
        payoffChapterId: foreshadow.payoffChapterId ?? existing?.payoffChapterId ?? null,
      });
      fieldDispositions[`foreshadow:${key}`] = "set";
    }
  }

  const foldedCharacterStates = Array.from(characterFolds.values()).map((fold) => ({
    ...fold.row,
    knownFactsJson: fold.knownFacts.size > 0 ? JSON.stringify(Array.from(fold.knownFacts.values())) : null,
    misbeliefsJson: fold.misbeliefs.size > 0 ? JSON.stringify(Array.from(fold.misbeliefs.values())) : null,
  }));

  const foldedInformationStates = Array.from(activeInfoByKey.values()).map(({ sourceChapterOrder: _order, ...row }) => row);
  const characterScopedSecrets: FoldedScopedSecretItem[] = Array.from(activeInfoByKey.values())
    .filter((row) => row.holderType === "character")
    .map((row) => ({
      holderCharacterId: row.holderRefId ?? null,
      fact: row.fact,
      status: row.status,
      sourceChapterOrder: row.sourceChapterOrder,
    }));
  const confirmedPublicFacts = Array.from(activeInfoByKey.values())
    .filter((row) => row.holderType === "reader" || row.holderType === "public")
    .map((row) => row.fact);

  return {
    ...latest,
    characterStates: foldedCharacterStates,
    relationStates: Array.from(relationFolds.values()),
    informationStates: foldedInformationStates,
    foreshadowStates: Array.from(activeForeshadowByKey.values()),
    foldedSnapshotIds: ordered.map((item) => item.id),
    foldedChapterOrders: ordered
      .map((item) => item.sourceChapter?.order)
      .filter((order): order is number => typeof order === "number"),
    latestTrustedChapterOrder: latest.sourceChapter?.order ?? null,
    fieldDispositions,
    clearedFacts: Array.from(clearedFacts),
    resolvedForeshadowTitles: Array.from(resolvedForeshadowTitles),
    pendingInformationStates,
    characterScopedSecrets,
    confirmedPublicFacts,
  };
}
