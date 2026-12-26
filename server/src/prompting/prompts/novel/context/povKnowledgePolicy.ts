import type { ChapterWriteContext } from "@novelfoundry/shared/types/chapterRuntime";
import { buildLedgerItemLine, compactText, takeUnique } from "../chapterLayeredContextShared";

export interface WriterPovScope {
  mode: "limited" | "ensemble" | "omniscient";
  povCharacterId: string | null;
  povCharacterName: string | null;
}

export interface PovScopedSecretEntry {
  holderCharacterId?: string | null;
  holderCharacterName?: string | null;
  fact: string;
  status?: string;
}

const UNKNOWN_BOUNDARY_SUFFIX_PATTERN = /\s*【信息边界】[^\n]*?(?:未知\/不应超前知情：[^\n]*)?/g;

function normalizeMatch(value: string | null | undefined): string {
  return compactText(value).toLowerCase();
}

export function resolveWriterPovScope(
  writeContext: Pick<
    ChapterWriteContext,
    "bookContract" | "participants" | "plannedCast" | "povCharacterId"
  >,
): WriterPovScope {
  const rawPov = normalizeMatch(writeContext.bookContract?.narrativePov);
  if (rawPov === "omniscient" || rawPov === "third_omniscient") {
    return { mode: "omniscient", povCharacterId: null, povCharacterName: null };
  }

  const allCharacters = new Map<string, { id: string; name: string; role?: string; importanceTier?: string }>();
  for (const participant of writeContext.participants ?? []) {
    allCharacters.set(participant.id, participant);
  }
  for (const planned of writeContext.plannedCast?.characters ?? []) {
    if (!allCharacters.has(planned.id)) {
      allCharacters.set(planned.id, { id: planned.id, name: planned.name });
    }
  }

  if (writeContext.povCharacterId?.trim()) {
    const matched = allCharacters.get(writeContext.povCharacterId.trim());
    return {
      mode: "limited",
      povCharacterId: writeContext.povCharacterId.trim(),
      povCharacterName: matched?.name ?? null,
    };
  }

  const plannedChars = writeContext.plannedCast?.characters ?? [];
  if (plannedChars.length === 1) {
    return {
      mode: "limited",
      povCharacterId: plannedChars[0].id,
      povCharacterName: plannedChars[0].name,
    };
  }
  if (rawPov === "first_person" || rawPov === "first" || rawPov === "third_limited") {
    const pool = plannedChars.length > 0 ? plannedChars : (writeContext.participants ?? []);
    if (pool.length > 0) {
      const lead = pool.find((item) => {
        const meta = allCharacters.get(item.id);
        return meta?.role === "主角" || meta?.importanceTier === "lead";
      }) ?? pool[0];
      return {
        mode: "limited",
        povCharacterId: lead.id,
        povCharacterName: lead.name,
      };
    }
  }

  if (plannedChars.length > 1) {
    // Multi-character ensemble chapters without an explicit single POV keep each planned
    // participant's attributed knowledge while still enforcing withheld-secret guards.
    return { mode: "ensemble", povCharacterId: null, povCharacterName: null };
  }

  const participants = writeContext.participants ?? [];
  if (participants.length === 1) {
    return {
      mode: "limited",
      povCharacterId: participants[0].id,
      povCharacterName: participants[0].name,
    };
  }

  return { mode: "ensemble", povCharacterId: null, povCharacterName: null };
}

export function collectWithheldSecretsForPov(input: {
  povScope: WriterPovScope;
  protectedSecrets?: string[];
  scopedSecrets?: PovScopedSecretEntry[];
}): {
  withheldSecrets: string[];
  povKnownSecrets: string[];
} {
  const povId = input.povScope.povCharacterId;
  const scoped = input.scopedSecrets ?? [];
  const povKnownSet = new Set<string>();
  const povKnownSecrets: string[] = [];

  if (povId) {
    for (const entry of scoped) {
      const fact = compactText(entry.fact);
      if (!fact) continue;
      if (entry.holderCharacterId === povId) {
        const key = normalizeMatch(fact);
        if (!povKnownSet.has(key)) {
          povKnownSet.add(key);
          povKnownSecrets.push(fact);
        }
      }
    }
  }

  const withheld: string[] = [];
  for (const entry of scoped) {
    const fact = compactText(entry.fact);
    if (!fact) continue;
    const key = normalizeMatch(fact);
    if (povId && povKnownSet.has(key)) {
      continue;
    }
    if (!povId || entry.holderCharacterId !== povId) {
      withheld.push(fact);
    }
  }

  for (const secret of input.protectedSecrets ?? []) {
    const fact = compactText(secret);
    if (!fact) continue;
    const key = normalizeMatch(fact);
    // In limited POV, if the active POV explicitly holds this secret, they know it privately
    // (still never broadcast it to other characters, and never inject raw text into negative constraints).
    if (povId && povKnownSet.has(key)) {
      continue;
    }
    withheld.push(fact);
  }

  return {
    withheldSecrets: takeUnique(withheld, Math.max(withheld.length, 24)),
    povKnownSecrets: takeUnique(povKnownSecrets, Math.max(povKnownSecrets.length, 12)),
  };
}

export function containsWithheldSecret(text: string | null | undefined, withheldSecrets: string[]): boolean {
  const haystack = normalizeMatch(text);
  if (!haystack || withheldSecrets.length === 0) {
    return false;
  }
  return withheldSecrets.some((secret) => {
    const needle = normalizeMatch(secret);
    return needle.length >= 2 && haystack.includes(needle);
  });
}

export function stripUnknownBoundarySuffix(text: string | null | undefined): string {
  if (!text) {
    return "";
  }
  // Remove embedded "【信息边界】...未知/不应超前知情：..." fragments so writer prompts
  // never receive raw secret text disguised as a negative reminder.
  const withoutUnknown = text.replace(/；?未知\/不应超前知情：[^\n]*/g, "");
  return withoutUnknown.replace(UNKNOWN_BOUNDARY_SUFFIX_PATTERN, (segment) => (
    segment.includes("未知/不应超前知情") ? "" : segment
  )).trim();
}

export function sanitizeTextForWriterPov(
  text: string | null | undefined,
  withheldSecrets: string[],
): string {
  const cleaned = stripUnknownBoundarySuffix(text);
  if (!cleaned || withheldSecrets.length === 0) {
    return cleaned;
  }
  const lines = cleaned.split(/\r?\n/);
  const keptLines: string[] = [];
  for (const line of lines) {
    if (!containsWithheldSecret(line, withheldSecrets)) {
      keptLines.push(line);
      continue;
    }
    // Split inline segments separated by "|" or "；" and drop only secret-bearing segments.
    const parts = line.split(/\s*\|\s*/);
    const safeParts = parts.filter((part) => !containsWithheldSecret(part, withheldSecrets));
    if (safeParts.length > 0) {
      keptLines.push(safeParts.join(" | "));
    }
  }
  return keptLines.join("\n").trim();
}

export function buildAbstractSecretGuardText(povScope: WriterPovScope): string {
  if (povScope.mode === "limited" && povScope.povCharacterName) {
    return `信息隔离约束：当前视角角色（${povScope.povCharacterName}）尚未掌握未公开隐情，本章须严格停留在视角角色已知信息范围内，不得凭空知晓、影射或提前揭晓未授权线索。`;
  }
  return "信息隔离约束：本章存在未公开隐情，须严格遵守角色认知边界，不得让未知情角色凭空知晓或提前揭晓未授权线索。";
}

export function filterListForWriterPov(
  items: string[],
  withheldSecrets: string[],
  fallbackGuard?: string | null,
): string[] {
  let dropped = false;
  const kept: string[] = [];
  for (const item of items) {
    const cleaned = stripUnknownBoundarySuffix(item);
    if (!cleaned) continue;
    if (containsWithheldSecret(cleaned, withheldSecrets)) {
      dropped = true;
      continue;
    }
    kept.push(cleaned);
  }
  if (dropped && fallbackGuard) {
    kept.push(fallbackGuard);
  }
  return takeUnique(kept, Math.max(items.length, kept.length));
}

export function filterPlannedCastKnowledgeForWriterPov(
  knowledge: NonNullable<ChapterWriteContext["plannedCast"]>["knowledge"],
  povScope: WriterPovScope,
  withheldSecrets: string[],
): NonNullable<ChapterWriteContext["plannedCast"]>["knowledge"] {
  const filterStrings = (items: string[]) => items.filter((item) => !containsWithheldSecret(item, withheldSecrets));
  return knowledge
    .filter((item) => {
      if (povScope.mode === "limited" && povScope.povCharacterId && item.characterId !== povScope.povCharacterId) {
        return false;
      }
      return true;
    })
    .map((item) => ({
      ...item,
      currentInterpretation: containsWithheldSecret(item.currentInterpretation, withheldSecrets)
        ? ""
        : item.currentInterpretation,
      privateIntent: containsWithheldSecret(item.privateIntent, withheldSecrets) ? "" : item.privateIntent,
      activePlan: containsWithheldSecret(item.activePlan, withheldSecrets) ? "" : item.activePlan,
      emotionalStance: containsWithheldSecret(item.emotionalStance, withheldSecrets) ? "" : item.emotionalStance,
      actionTendency: containsWithheldSecret(item.actionTendency, withheldSecrets) ? "" : item.actionTendency,
      decisionTrigger: containsWithheldSecret(item.decisionTrigger, withheldSecrets) ? "" : item.decisionTrigger,
      beliefs: filterStrings(item.beliefs),
      misbeliefs: filterStrings(item.misbeliefs),
      evidence: filterStrings(item.evidence),
    }));
}

export function buildPovScopedWriterLocalState(input: {
  localStateSummary: string;
  enforcePovIsolation: boolean;
  povScope: WriterPovScope;
  withheldSecrets: string[];
  povKnownSecrets: string[];
  abstractSecretGuard: string;
}): string {
  const base = input.enforcePovIsolation
    ? sanitizeTextForWriterPov(input.localStateSummary, input.withheldSecrets)
    : input.localStateSummary;
  return [
    `写作前当前局面：\n${base || "暂无上一轮权威状态快照。"}`,
    input.enforcePovIsolation && input.povScope.mode === "limited" && input.povKnownSecrets.length > 0
      ? `当前视角角色（${input.povScope.povCharacterName ?? input.povScope.povCharacterId}）私下掌握的已知隐情（仅视角角色自身知晓，不得让未知情角色凭空获知）：\n- ${input.povKnownSecrets.join("\n- ")}`
      : "",
    input.enforcePovIsolation && input.withheldSecrets.length > 0
      ? input.abstractSecretGuard
      : "",
  ].filter(Boolean).join("\n\n");
}

export interface ProtectedPayoffRedaction {
  protectedLedgerKeys: Set<string>;
  handleByLedgerKey: Map<string, string>;
  handleByTitle: Map<string, string>;
  protectedTerms: string[];
}

function allocateOpaqueHandle(usedHandles: Set<string>, preferred?: string | null): string {
  const clean = preferred?.trim();
  if (clean && !usedHandles.has(clean)) {
    usedHandles.add(clean);
    return clean;
  }
  let idx = 1;
  while (usedHandles.has(`P${String(idx).padStart(2, "0")}`)) {
    idx += 1;
  }
  const handle = `P${String(idx).padStart(2, "0")}`;
  usedHandles.add(handle);
  return handle;
}

export function buildProtectedPayoffRedaction(
  writeContext: Pick<
    ChapterWriteContext,
    "payoffDirectives" | "ledgerOverdueItems" | "ledgerUrgentItems" | "ledgerPendingItems"
  >,
  withheldSecrets: string[],
): ProtectedPayoffRedaction {
  const protectedLedgerKeys = new Set<string>();
  const handleByLedgerKey = new Map<string, string>();
  const handleByTitle = new Map<string, string>();
  const usedHandles = new Set<string>();
  const protectedTermsSet = new Set<string>();

  const registerProtected = (input: {
    ledgerKey?: string | null;
    title?: string | null;
    preferredHandle?: string | null;
  }): string => {
    const keyLower = normalizeMatch(input.ledgerKey);
    const titleLower = normalizeMatch(input.title);
    const existing = (keyLower && handleByLedgerKey.get(keyLower))
      || (titleLower && handleByTitle.get(titleLower));
    const handle = existing || allocateOpaqueHandle(usedHandles, input.preferredHandle);
    if (keyLower) {
      protectedLedgerKeys.add(keyLower);
      handleByLedgerKey.set(keyLower, handle);
      if (input.ledgerKey?.trim()) {
        protectedTermsSet.add(input.ledgerKey.trim());
      }
    }
    if (titleLower) {
      handleByTitle.set(titleLower, handle);
      if (input.title?.trim()) {
        protectedTermsSet.add(input.title.trim());
      }
    }
    return handle;
  };

  for (const directive of writeContext.payoffDirectives ?? []) {
    const isProtected = directive.operation === "forbid"
      || Boolean(directive.forbiddenReveal)
      || Boolean(directive.opaqueHandle)
      || containsWithheldSecret(directive.title, withheldSecrets)
      || containsWithheldSecret(directive.reason, withheldSecrets)
      || containsWithheldSecret(directive.ledgerKey ?? "", withheldSecrets)
      || containsWithheldSecret(directive.setupAnchorExcerpt ?? "", withheldSecrets);
    if (isProtected) {
      registerProtected({
        ledgerKey: directive.ledgerKey,
        title: directive.title,
        preferredHandle: directive.opaqueHandle,
      });
    }
  }

  for (const ledgerItem of [
    ...(writeContext.ledgerOverdueItems ?? []),
    ...(writeContext.ledgerUrgentItems ?? []),
    ...(writeContext.ledgerPendingItems ?? []),
  ]) {
    const keyLower = normalizeMatch(ledgerItem.ledgerKey);
    const titleLower = normalizeMatch(ledgerItem.title);
    const isProtected = (keyLower && protectedLedgerKeys.has(keyLower))
      || (titleLower && handleByTitle.has(titleLower))
      || containsWithheldSecret(ledgerItem.title, withheldSecrets)
      || containsWithheldSecret(ledgerItem.summary, withheldSecrets)
      || containsWithheldSecret(ledgerItem.statusReason ?? "", withheldSecrets)
      || containsWithheldSecret(ledgerItem.ledgerKey, withheldSecrets);
    if (isProtected) {
      registerProtected({
        ledgerKey: ledgerItem.ledgerKey,
        title: ledgerItem.title,
      });
    }
  }

  return {
    protectedLedgerKeys,
    handleByLedgerKey,
    handleByTitle,
    protectedTerms: Array.from(protectedTermsSet),
  };
}

export function resolveProtectedPayoffHandle(
  input: { ledgerKey?: string | null; title?: string | null; opaqueHandle?: string | null },
  redaction?: ProtectedPayoffRedaction | null,
): string | null {
  if (!redaction) {
    return input.opaqueHandle?.trim() || null;
  }
  const keyLower = normalizeMatch(input.ledgerKey);
  if (keyLower && redaction.handleByLedgerKey.has(keyLower)) {
    return redaction.handleByLedgerKey.get(keyLower)!;
  }
  const titleLower = normalizeMatch(input.title);
  if (titleLower && redaction.handleByTitle.has(titleLower)) {
    return redaction.handleByTitle.get(titleLower)!;
  }
  return input.opaqueHandle?.trim() || null;
}

export function redactProtectedPayoffText(
  text: string | null | undefined,
  withheldSecrets: string[],
  redaction?: ProtectedPayoffRedaction | null,
): string {
  const combinedSecrets = redaction && redaction.protectedTerms.length > 0
    ? [...withheldSecrets, ...redaction.protectedTerms]
    : withheldSecrets;
  return sanitizeTextForWriterPov(text, combinedSecrets);
}

export function redactProtectedPayoffList(
  items: string[],
  withheldSecrets: string[],
  redaction?: ProtectedPayoffRedaction | null,
  fallbackGuard?: string | null,
): string[] {
  const combinedSecrets = redaction && redaction.protectedTerms.length > 0
    ? [...withheldSecrets, ...redaction.protectedTerms]
    : withheldSecrets;
  return filterListForWriterPov(items, combinedSecrets, fallbackGuard);
}

export function formatPayoffDirectiveForPrompt(
  item: ChapterWriteContext["payoffDirectives"][number],
  options: {
    enforcePovIsolation: boolean;
    withheldSecrets: string[];
    redaction?: ProtectedPayoffRedaction | null;
  },
): string {
  const resolvedHandle = resolveProtectedPayoffHandle(item, options.redaction);
  const leaksSecret = options.enforcePovIsolation && (
    item.operation === "forbid"
    || Boolean(item.forbiddenReveal)
    || Boolean(resolvedHandle)
    || containsWithheldSecret(item.title, options.withheldSecrets)
    || containsWithheldSecret(item.reason, options.withheldSecrets)
    || containsWithheldSecret(item.ledgerKey ?? "", options.withheldSecrets)
    || containsWithheldSecret(item.setupAnchorExcerpt ?? "", options.withheldSecrets)
  );
  if (leaksSecret) {
    const handle = resolvedHandle || item.opaqueHandle?.trim() || "P01";
    return `- [${handle}] 受保护悬念线索 [forbid] | constraint=受保密边界约束，仅维持悬念压力，不得提前揭示答案`;
  }
  const revealNote = item.forbiddenReveal
    ? `forbiddenReveal=${item.forbiddenReveal}`
    : "";
  const anchorNote = item.setupAnchorExcerpt
    ? `setupChapter=第${item.setupChapterOrder ?? "?"}章 | ${item.setupAnchorExcerpt}`
    : "";
  return [
    `- ${item.title} [${item.operation}]`,
    item.ledgerKey ? `ledger=${item.ledgerKey}` : "",
    item.reason ? `reason=${item.reason}` : "",
    anchorNote,
    revealNote,
  ].filter(Boolean).join(" | ");
}

export function formatLedgerItemForPrompt(
  item: ChapterWriteContext["ledgerPendingItems"][number],
  bucket: string,
  options: {
    enforcePovIsolation: boolean;
    withheldSecrets: string[];
    redaction?: ProtectedPayoffRedaction | null;
  },
): string {
  const resolvedHandle = resolveProtectedPayoffHandle(item, options.redaction);
  const isProtected = options.enforcePovIsolation && (
    Boolean(resolvedHandle)
    || containsWithheldSecret(item.title, options.withheldSecrets)
    || containsWithheldSecret(item.summary, options.withheldSecrets)
    || containsWithheldSecret(item.statusReason ?? "", options.withheldSecrets)
    || containsWithheldSecret(item.ledgerKey, options.withheldSecrets)
  );
  if (isProtected) {
    const handle = resolvedHandle || "P01";
    return `[${handle}] 受保护悬念线索 [${bucket}] | 维持悬念边界，不得提前揭晓`;
  }
  return buildLedgerItemLine(item, bucket);
}
