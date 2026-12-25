import type { PrismaClient } from "@prisma/client";
import { trimThenDelimitUntrustedText } from "../../../../prompting/core/contextBudget";

const MAX_PARAGRAPHS_FOR_DIFF = 400;
const MAX_EDIT_ENTRIES = 6;
const MAX_AUTHOR_EDITS_CHARS = 1800;

export interface AuthorManualEditEntry {
  kind: "modified" | "added" | "deleted";
  paragraphIndex: number;
  before?: string;
  after?: string;
}

export interface AuthorManualEditsSummary {
  chapterOrder: number;
  chapterTitle: string;
  entries: AuthorManualEditEntry[];
  truncated: boolean;
  renderedBlock: string;
}

function splitNonEmptyParagraphs(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

function normalizeForComparison(text: string): string {
  return text.replace(/\s+/gu, "");
}

function clipExcerpt(text: string, maxChars = 110): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Computes a bounded paragraph-level summary of author manual edits between the
 * last AI-generated baseline and the author's saved chapter content.
 * Zero DB schema required; wrapped via TRIM-THEN-DELIMIT `<author_edits>`.
 */
export function computeAuthorManualEdits(input: {
  aiBaselineContent: string;
  currentContent: string;
  chapterOrder: number;
  chapterTitle?: string | null;
  maxEntries?: number;
  maxChars?: number;
}): AuthorManualEditsSummary | null {
  const baseline = input.aiBaselineContent.trim();
  const current = input.currentContent.trim();
  if (!baseline || !current) {
    return null;
  }
  if (normalizeForComparison(baseline) === normalizeForComparison(current)) {
    return null;
  }

  const baseParas = splitNonEmptyParagraphs(baseline);
  const currParas = splitNonEmptyParagraphs(current);
  const maxEntries = input.maxEntries ?? MAX_EDIT_ENTRIES;
  const maxChars = input.maxChars ?? MAX_AUTHOR_EDITS_CHARS;
  const title = input.chapterTitle?.trim() || `第${input.chapterOrder}章`;

  if (baseParas.length > MAX_PARAGRAPHS_FOR_DIFF || currParas.length > MAX_PARAGRAPHS_FOR_DIFF) {
    const renderedBlock = trimThenDelimitUntrustedText({
      text: `第 ${input.chapterOrder} 章《${title}》存在作者手动修改（段落过多未逐段展开），续写时必须以当前已保存正文为准，不得回退到旧设定或旧台词。`,
      maxChars,
      tagName: "author_edits",
      attributes: { chapter: String(input.chapterOrder), incomplete: "true" },
    });
    return { chapterOrder: input.chapterOrder, chapterTitle: title, entries: [], truncated: true, renderedBlock };
  }

  const baseSet = new Set(baseParas.map(normalizeForComparison));
  const currSet = new Set(currParas.map(normalizeForComparison));
  const entries: AuthorManualEditEntry[] = [];
  let truncated = false;
  const maxLen = Math.max(baseParas.length, currParas.length);

  for (let i = 0; i < maxLen; i += 1) {
    const before = baseParas[i];
    const after = currParas[i];
    const normBefore = before ? normalizeForComparison(before) : "";
    const normAfter = after ? normalizeForComparison(after) : "";
    if (normBefore === normAfter) {
      continue;
    }
    if (before && after && !currSet.has(normBefore) && !baseSet.has(normAfter)) {
      if (entries.length >= maxEntries) {
        truncated = true;
        break;
      }
      entries.push({
        kind: "modified",
        paragraphIndex: i + 1,
        before: clipExcerpt(before),
        after: clipExcerpt(after),
      });
    } else if (after && !baseSet.has(normAfter)) {
      if (entries.length >= maxEntries) {
        truncated = true;
        break;
      }
      entries.push({
        kind: "added",
        paragraphIndex: i + 1,
        after: clipExcerpt(after),
      });
    } else if (before && !currSet.has(normBefore)) {
      if (entries.length >= maxEntries) {
        truncated = true;
        break;
      }
      entries.push({
        kind: "deleted",
        paragraphIndex: i + 1,
        before: clipExcerpt(before),
      });
    }
  }

  if (entries.length === 0) {
    return null;
  }

  const lines = [
    `作者近期手动修改了第 ${input.chapterOrder} 章《${title}》（续写必须尊重并沿用作者手改后的事实、人名与台词，不得回退）：`,
    ...entries.map((entry) => {
      if (entry.kind === "modified") {
        return `- 第${entry.paragraphIndex}段手改：「${entry.before}」→「${entry.after}」`;
      }
      if (entry.kind === "added") {
        return `- 第${entry.paragraphIndex}段作者新增：「${entry.after}」`;
      }
      return `- 第${entry.paragraphIndex}段作者删除：「${entry.before}」`;
    }),
    ...(truncated ? ["- （其余手改项已省略，请始终以当前最新正文为准）"] : []),
  ];

  const renderedBlock = trimThenDelimitUntrustedText({
    text: lines.join("\n"),
    maxChars,
    tagName: "author_edits",
    attributes: { chapter: String(input.chapterOrder) },
  });

  return {
    chapterOrder: input.chapterOrder,
    chapterTitle: title,
    entries,
    truncated,
    renderedBlock,
  };
}

function extractChapterContentFromSnapshotData(
  snapshotData: string,
  chapterId: string,
): string | null {
  try {
    const parsed = JSON.parse(snapshotData) as {
      chapters?: Array<{ id?: string; content?: string | null }>;
    };
    if (!Array.isArray(parsed?.chapters)) {
      return null;
    }
    const matched = parsed.chapters.find((item) => item?.id === chapterId);
    return typeof matched?.content === "string" && matched.content.trim()
      ? matched.content
      : null;
  } catch {
    return null;
  }
}

/**
 * Loads the most recent pre-edit AI baseline for the preceding chapter from
 * existing `NovelSnapshot` rows (zero new tables) and returns a bounded
 * `<author_edits>` block when the author manually edited that chapter.
 */
export async function loadRecentChapterAuthorEdits(
  db: Pick<PrismaClient, "novelSnapshot">,
  input: {
    novelId: string;
    recentChapters: Array<{ id?: string; order: number; title?: string | null; content: string | null }>;
  },
): Promise<string | null> {
  const latestChapter = input.recentChapters[0];
  if (!latestChapter?.id || !latestChapter.content?.trim()) {
    return null;
  }
  if (typeof db?.novelSnapshot?.findMany !== "function") {
    return null;
  }
  const snapshots = await db.novelSnapshot.findMany({
    where: {
      novelId: input.novelId,
      triggerType: { in: ["auto_milestone", "before_pipeline", "manual"] },
    },
    orderBy: { createdAt: "desc" },
    take: 5,
    select: { snapshotData: true },
  }).catch(() => []);

  for (const snapshot of snapshots) {
    const baseline = extractChapterContentFromSnapshotData(snapshot.snapshotData, latestChapter.id);
    if (!baseline) {
      continue;
    }
    const summary = computeAuthorManualEdits({
      aiBaselineContent: baseline,
      currentContent: latestChapter.content,
      chapterOrder: latestChapter.order,
      chapterTitle: latestChapter.title,
    });
    if (summary) {
      return summary.renderedBlock;
    }
  }
  return null;
}
