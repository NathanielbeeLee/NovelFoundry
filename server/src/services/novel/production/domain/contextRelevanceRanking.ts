export interface RelevanceRankableCharacter {
  characterId?: string | null;
  name?: string | null;
  summary?: string | null;
  currentGoal?: string | null;
}

export interface RelevanceRankableForeshadow {
  ledgerKey?: string | null;
  title: string;
  status?: string | null;
  currentStatus?: string | null;
  targetEndChapterOrder?: number | null;
  lastTouchedChapterOrder?: number | null;
}

export interface RelevanceRankableConflict {
  title: string;
  summary?: string | null;
  severity?: string | null;
  affectedCharacterIds?: string[];
  lastSeenChapterOrder?: number | null;
}

export interface ChapterContextRelevanceHint {
  participantIds?: string[];
  participantNames?: string[];
  authorizedLedgerKeys?: string[];
  currentChapterOrder?: number | null;
}

function normalizeToken(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

export function rankCharactersByRelevance<T extends RelevanceRankableCharacter>(
  items: T[],
  hint: ChapterContextRelevanceHint = {},
  limit = 6,
): T[] {
  const idSet = new Set((hint.participantIds ?? []).map(normalizeToken).filter(Boolean));
  const nameSet = new Set((hint.participantNames ?? []).map(normalizeToken).filter(Boolean));
  if (idSet.size === 0 && nameSet.size === 0) {
    return items.slice(0, Math.max(0, limit));
  }
  return items
    .map((item, index) => {
      let score = 0;
      if (item.characterId && idSet.has(normalizeToken(item.characterId))) score += 100;
      if (item.name && nameSet.has(normalizeToken(item.name))) score += 90;
      if (item.summary?.trim()) score += 10;
      return { item, score, index };
    })
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, Math.max(0, limit))
    .map((entry) => entry.item);
}

export function rankForeshadowsByRelevance<T extends RelevanceRankableForeshadow>(
  items: T[],
  hint: ChapterContextRelevanceHint = {},
  limit = 6,
): T[] {
  const authSet = new Set((hint.authorizedLedgerKeys ?? []).map(normalizeToken).filter(Boolean));
  const chapterOrder = typeof hint.currentChapterOrder === "number" ? hint.currentChapterOrder : null;
  return items
    .map((item, index) => {
      let score = 0;
      const key = normalizeToken(item.ledgerKey);
      const status = normalizeToken(item.currentStatus ?? item.status);
      if (key && authSet.has(key)) score += 300;
      if (status === "overdue") score += 200;
      else if (status === "pending_payoff") score += 140;
      else if (status === "hinted") score += 80;
      else if (status === "setup") score += 60;
      if (chapterOrder !== null && typeof item.targetEndChapterOrder === "number") {
        if (item.targetEndChapterOrder <= chapterOrder) score += 90;
        else if (item.targetEndChapterOrder <= chapterOrder + 5) score += 60;
      }
      if (chapterOrder !== null && typeof item.lastTouchedChapterOrder === "number") {
        const gap = Math.max(0, chapterOrder - item.lastTouchedChapterOrder);
        if (gap >= 15) score += 45;
      }
      return { item, score, index };
    })
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, Math.max(0, limit))
    .map((entry) => entry.item);
}

export function rankConflictsByRelevance<T extends RelevanceRankableConflict>(
  items: T[],
  hint: ChapterContextRelevanceHint = {},
  limit = 4,
): T[] {
  const idSet = new Set((hint.participantIds ?? []).map(normalizeToken).filter(Boolean));
  const nameList = (hint.participantNames ?? []).map(normalizeToken).filter(Boolean);
  return items
    .map((item, index) => {
      let score = 0;
      const severity = normalizeToken(item.severity);
      if (severity === "critical") score += 120;
      else if (severity === "high") score += 90;
      else if (severity === "medium") score += 50;
      if ((item.affectedCharacterIds ?? []).some((id) => idSet.has(normalizeToken(id)))) {
        score += 100;
      }
      const haystack = normalizeToken(`${item.title} ${item.summary ?? ""}`);
      if (nameList.some((name) => name.length > 0 && haystack.includes(name))) {
        score += 70;
      }
      if (typeof item.lastSeenChapterOrder === "number") {
        score += Math.min(30, Math.max(0, item.lastSeenChapterOrder));
      }
      return { item, score, index };
    })
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, Math.max(0, limit))
    .map((entry) => entry.item);
}
