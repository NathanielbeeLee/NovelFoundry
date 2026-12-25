function normalizeLexicalText(source: string): string {
  return source
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "")
    .trim();
}

export type LexicalTermTier = "quoted" | "exact" | "clause" | "trigram" | "bigram";

export interface LexicalQueryTerm {
  text: string;
  tier: LexicalTermTier;
  weight: number;
}

export interface ExtractedLexicalQuery {
  dbTerms: LexicalQueryTerm[];
  scoringTerms: LexicalQueryTerm[];
}

export interface LexicalCandidateInput {
  id: string;
  title?: string | null;
  contextPrefix?: string | null;
  chunkText: string;
  chunkOrder: number;
}

const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const CJK_RUN_RE = /[\u3400-\u9FFF\uF900-\uFAFF]{2,}/g;
const ASCII_TOKEN_RE = /[a-zA-Z0-9][a-zA-Z0-9_-]{1,23}/g;
const QUOTED_PHRASE_RE = /[《「『“"‘']([^《》「」『』“”"'‘’\n]{2,14})[》」』”"’']/g;
const SEGMENT_SPLIT_RE = /[\s,，。！？!?;；、：:（）()【】\[\]《》<>「」『』“”"'‘’·—\-/\\|\n]+/;

const STOP_WORDS = new Set([
  "什么", "哪些", "哪个", "怎么", "怎样", "为什么", "为何", "是否", "如何",
  "存在", "已经", "正在", "曾经", "即将", "目前", "当前", "现在", "之前",
  "以前", "之后", "以后", "最近", "这个", "那个", "这些", "那些", "这里",
  "那里", "可能", "需要", "应该", "可以", "不能", "没有", "一个", "一些",
  "有关", "相关", "关于", "以及", "但是", "然而", "因为", "所以", "如果",
  "虽然", "尽管", "而且", "并且", "或者", "为了", "通过", "对于", "进行",
  "这里", "那里", "他们", "她们", "它们", "我们", "你们", "自己", "其中",
  "主要", "具体", "如何", "怎样", "时候", "地方", "方面", "内容", "问题",
]);

const CLAUSE_SPLIT_RE = /(?:为什么|有没有|是怎么|是什么|有哪些|是否|如何|怎么|怎样|哪些|什么|已经|正在|曾经|即将|目前|当前|现在|之前|以前|之后|以后|最近|这个|那个|这些|那些|可能|需要|应该|可以|有关|相关|关于|以及|但是|然而|因为|所以|如果|虽然|尽管|而且|并且|或者|存在|[的了着过吗呢吧啊呀哦嘛是在与和及或把被将向从对于给为有无不没谁])+/g;

const DEFAULT_MAX_DB_TERMS = 16;
const DEFAULT_MAX_SCORING_TERMS = 48;

function isStopTerm(term: string): boolean {
  const lowered = term.trim().toLowerCase();
  if (!lowered || lowered.length < 2) {
    return true;
  }
  return STOP_WORDS.has(lowered);
}

function isPureCjk(text: string): boolean {
  for (const ch of text) {
    if (!CJK_CHAR_RE.test(ch)) {
      return false;
    }
  }
  return text.length > 0;
}

function pushUniqueTerm(
  bucket: LexicalQueryTerm[],
  seen: Set<string>,
  text: string,
  tier: LexicalTermTier,
  weight: number,
): void {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length < 2 || isStopTerm(trimmed)) {
    return;
  }
  const key = trimmed.toLowerCase();
  if (seen.has(key)) {
    return;
  }
  seen.add(key);
  bucket.push({ text: trimmed, tier, weight });
}

function generateNgrams(run: string, n: number): string[] {
  if (run.length < n) {
    return [];
  }
  const grams: string[] = [];
  for (let i = 0; i <= run.length - n; i += 1) {
    const gram = run.slice(i, i + n);
    if (!isStopTerm(gram)) {
      grams.push(gram);
    }
  }
  return grams;
}

function roundRobinInterleave(groups: string[][]): string[] {
  const result: string[] = [];
  let index = 0;
  while (true) {
    let emitted = false;
    for (const group of groups) {
      if (index < group.length) {
        result.push(group[index]);
        emitted = true;
      }
    }
    if (!emitted) {
      break;
    }
    index += 1;
  }
  return result;
}

export function extractLexicalQueryTerms(
  query: string,
  options?: { maxDbTerms?: number; maxScoringTerms?: number },
): ExtractedLexicalQuery {
  const normalized = normalizeLexicalText(query);
  if (!normalized) {
    return { dbTerms: [], scoringTerms: [] };
  }

  const maxDbTerms = Math.max(1, options?.maxDbTerms ?? DEFAULT_MAX_DB_TERMS);
  const maxScoringTerms = Math.max(maxDbTerms, options?.maxScoringTerms ?? DEFAULT_MAX_SCORING_TERMS);

  const quoted: LexicalQueryTerm[] = [];
  const exact: LexicalQueryTerm[] = [];
  const clauses: LexicalQueryTerm[] = [];
  const trigrams: LexicalQueryTerm[] = [];
  const bigrams: LexicalQueryTerm[] = [];
  const seen = new Set<string>();

  for (const match of normalized.matchAll(QUOTED_PHRASE_RE)) {
    const inner = match[1]?.trim();
    if (inner) {
      pushUniqueTerm(quoted, seen, inner, "quoted", 2.8);
    }
  }

  const rawSegments = normalized
    .split(SEGMENT_SPLIT_RE)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2);

  const cjkRunsForNgrams: string[] = [];

  for (const segment of rawSegments) {
    const isAscii = !CJK_CHAR_RE.test(segment);
    if ((isAscii && segment.length <= 24) || (!isAscii && segment.length <= 8)) {
      const weight = segment.length >= 4 ? 2.5 : 2.1;
      pushUniqueTerm(exact, seen, segment, "exact", weight);
    }

    for (const asciiMatch of segment.matchAll(ASCII_TOKEN_RE)) {
      pushUniqueTerm(exact, seen, asciiMatch[0], "exact", 2.0);
    }

    const subClauses = segment
      .split(CLAUSE_SPLIT_RE)
      .map((item) => item.trim())
      .filter((item) => item.length >= 2);

    for (const clause of subClauses) {
      if (clause.length <= 10) {
        const weight = clause.length >= 4 ? 1.95 : 1.7;
        pushUniqueTerm(clauses, seen, clause, "clause", weight);
      }
      for (const runMatch of clause.matchAll(CJK_RUN_RE)) {
        const run = runMatch[0];
        if (run.length >= 3) {
          cjkRunsForNgrams.push(run);
        }
      }
    }

    // Also inspect direct CJK runs in short exact segments >= 4 chars (e.g. "星纹铜钥匙" -> "铜钥匙").
    if (segment.length >= 4 && segment.length <= 10 && isPureCjk(segment)) {
      cjkRunsForNgrams.push(segment);
    }
  }

  const trigramGroups = cjkRunsForNgrams.map((run) => generateNgrams(run, 3));
  const bigramGroups = cjkRunsForNgrams.map((run) => generateNgrams(run, 2));

  for (const gram of roundRobinInterleave(trigramGroups)) {
    pushUniqueTerm(trigrams, seen, gram, "trigram", 1.15);
  }
  for (const gram of roundRobinInterleave(bigramGroups)) {
    pushUniqueTerm(bigrams, seen, gram, "bigram", 0.65);
  }

  // Fallback if stop-word filtering stripped everything in a short valid query.
  if (quoted.length + exact.length + clauses.length + trigrams.length + bigrams.length === 0) {
    for (const segment of rawSegments.slice(0, maxDbTerms)) {
      const key = segment.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        exact.push({ text: segment, tier: "exact", weight: 1.5 });
      }
    }
  }

  // Build balanced DB query terms: preserve quoted/exact/clause phrases without letting a long cast
  // starve discriminative trigrams/bigrams from later clauses.
  const dbTerms: LexicalQueryTerm[] = [];
  const dbSeen = new Set<string>();
  const addToDb = (items: LexicalQueryTerm[], limit: number) => {
    let added = 0;
    for (const item of items) {
      if (dbTerms.length >= maxDbTerms || added >= limit) {
        break;
      }
      const key = item.text.toLowerCase();
      if (dbSeen.has(key)) {
        continue;
      }
      dbSeen.add(key);
      dbTerms.push(item);
      added += 1;
    }
  };

  addToDb(quoted, 4);
  addToDb(exact, Math.min(8, maxDbTerms));
  addToDb(clauses, Math.min(6, maxDbTerms));
  addToDb(trigrams, maxDbTerms);
  addToDb(bigrams, maxDbTerms);
  // Top up with any remaining exact/clause terms if slots remain.
  addToDb(exact, maxDbTerms);
  addToDb(clauses, maxDbTerms);

  const scoringTerms = [
    ...quoted,
    ...exact,
    ...clauses,
    ...trigrams,
    ...bigrams,
  ].slice(0, maxScoringTerms);

  return { dbTerms, scoringTerms };
}

function countOccurrences(haystack: string, needle: string): number {
  if (!haystack || !needle) {
    return 0;
  }
  let count = 0;
  let pos = 0;
  while (true) {
    const next = haystack.indexOf(needle, pos);
    if (next === -1) {
      break;
    }
    count += 1;
    pos = next + needle.length;
    if (count >= 12) {
      break;
    }
  }
  return count;
}

export function scoreLexicalCandidates<T extends LexicalCandidateInput>(
  candidates: T[],
  scoringTerms: LexicalQueryTerm[],
  termFetchCounts: ReadonlyMap<string, number>,
  perTermLimit: number,
): Array<T & { lexicalScore: number }> {
  if (candidates.length === 0 || scoringTerms.length === 0) {
    return [];
  }

  const normalizedDocs = candidates.map((candidate) => {
    const body = candidate.chunkText.toLowerCase();
    const header = [candidate.title ?? "", candidate.contextPrefix ?? ""].filter(Boolean).join(" ").toLowerCase();
    return {
      candidate,
      body,
      header,
      docLen: Math.max(1, body.length + header.length),
    };
  });

  const poolSize = normalizedDocs.length;
  const avgDocLen = normalizedDocs.reduce((sum, doc) => sum + doc.docLen, 0) / poolSize;
  const k1 = 1.2;
  const b = 0.4;

  const termMeta = scoringTerms.map((term) => {
    const lowered = term.text.toLowerCase();
    let observedDf = 0;
    for (const doc of normalizedDocs) {
      if (doc.body.includes(lowered) || doc.header.includes(lowered)) {
        observedDf += 1;
      }
    }
    const fetched = termFetchCounts.get(term.text) ?? 0;
    const isSaturated = perTermLimit > 0 && fetched >= perTermLimit;
    const effectiveDf = isSaturated
      ? Math.max(observedDf, Math.ceil(poolSize * 0.85))
      : observedDf;
    const idf = Math.log(1 + (poolSize + 2) / (effectiveDf + 0.5));
    return {
      term,
      lowered,
      isSaturated,
      idf: isSaturated ? idf * 0.55 : idf,
    };
  }).filter((item) => item.idf > 0);

  const scored: Array<T & { lexicalScore: number }> = [];

  for (const doc of normalizedDocs) {
    let rawScore = 0;
    let phraseMatches = 0;
    let subMatches = 0;
    let rareDistinctMatches = 0;
    let hasLongPhraseMatch = false;

    const lengthNorm = k1 * (1 - b + b * (doc.docLen / Math.max(1, avgDocLen)));

    for (const meta of termMeta) {
      const bodyTf = countOccurrences(doc.body, meta.lowered);
      const headerTf = doc.header ? countOccurrences(doc.header, meta.lowered) : 0;
      const weightedTf = bodyTf + headerTf * 1.6;
      if (weightedTf <= 0) {
        continue;
      }
      const tfSat = (weightedTf * (k1 + 1)) / (weightedTf + lengthNorm);
      rawScore += tfSat * meta.term.weight * meta.idf;

      if (meta.term.tier === "quoted" || meta.term.tier === "exact" || meta.term.tier === "clause") {
        phraseMatches += 1;
        if (meta.term.text.length >= 4 && !meta.isSaturated) {
          hasLongPhraseMatch = true;
        }
      } else {
        subMatches += 1;
      }
      if (!meta.isSaturated) {
        rareDistinctMatches += 1;
      }
    }

    if (rawScore <= 0) {
      continue;
    }

    const coverageBoost = (1 + 0.3 * Math.min(phraseMatches, 4) + 0.08 * Math.min(subMatches, 6))
      * (hasLongPhraseMatch || rareDistinctMatches >= 2 ? 1.2 : 1);

    scored.push({
      ...doc.candidate,
      lexicalScore: rawScore * coverageBoost,
    });
  }

  return scored.sort((a, b) => b.lexicalScore - a.lexicalScore || a.chunkOrder - b.chunkOrder);
}
