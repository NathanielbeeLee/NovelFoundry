import { z } from "zod";

export const CHAPTER_PATCH_REPAIR_STRATEGIES = [
  "patch_first",
  "full_rewrite",
] as const;

export type ChapterPatchRepairStrategy = typeof CHAPTER_PATCH_REPAIR_STRATEGIES[number];

export const chapterPatchOperationSchema = z.object({
  id: z.string().trim().min(1),
  targetExcerpt: z.string().trim().min(6),
  replacement: z.string().trim(),
  reason: z.string().trim().min(1),
  issueIds: z.array(z.string().trim().min(1)).max(8).default([]),
});

export const chapterSpanEditOperationSchema = z.object({
  id: z.string().trim().min(1).optional(),
  op: z.enum(["replace", "delete", "insert_after"]),
  para: z.number().int().min(1),
  text: z.string().trim().optional(),
  reason: z.string().trim().min(1).optional(),
  issueIds: z.array(z.string().trim().min(1)).max(8).default([]),
});

export const chapterPatchRepairPlanSchema = z.object({
  strategy: z.enum(CHAPTER_PATCH_REPAIR_STRATEGIES).default("patch_first"),
  summary: z.string().trim().min(1),
  patches: z.array(chapterPatchOperationSchema).max(8).default([]),
  spanEdits: z.array(chapterSpanEditOperationSchema).max(16).default([]),
  requiresFullRewrite: z.boolean().default(false),
  escalationReason: z.string().trim().nullable().optional(),
});

export type ChapterPatchOperation = z.infer<typeof chapterPatchOperationSchema>;
export type ChapterSpanEditOperation = z.infer<typeof chapterSpanEditOperationSchema>;
export type ChapterPatchRepairPlan = z.infer<typeof chapterPatchRepairPlanSchema>;

export type ChapterPatchApplyFailureType =
  | "requires_full_rewrite"
  | "missing_target"
  | "ambiguous_target"
  | "no_effect"
  | "invalid_span";

export type ChapterPatchMatchStrategy = "exact" | "normalized_whitespace" | "paragraph_span";

export interface ChapterPatchApplyFailure {
  patchId: string;
  reason: string;
  failureType: ChapterPatchApplyFailureType;
  matchedBy?: ChapterPatchMatchStrategy;
  occurrenceCount?: number;
}

export interface ChapterPatchAppliedPatch {
  patchId: string;
  matchedBy: ChapterPatchMatchStrategy;
}

export interface ChapterPatchApplyResult {
  success: boolean;
  content: string;
  appliedPatchIds: string[];
  appliedPatches: ChapterPatchAppliedPatch[];
  failures: ChapterPatchApplyFailure[];
}

export interface IndexedParagraphLine {
  para: number;
  lineIndex: number;
  text: string;
}

const SPAN_MARKER_PATTERN = /^\s*⟦P\d+⟧\s*/gmu;

export function stripSpanEditMarkers(text: string): string {
  return text.replace(SPAN_MARKER_PATTERN, "").trim();
}

export function scanParagraphLines(content: string): {
  lines: string[];
  paragraphs: IndexedParagraphLine[];
} {
  const lines = content.split(/\r?\n/u);
  const paragraphs: IndexedParagraphLine[] = [];
  let para = 0;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const raw = lines[lineIndex] ?? "";
    if (!raw.trim()) {
      continue;
    }
    para += 1;
    paragraphs.push({
      para,
      lineIndex,
      text: raw,
    });
  }
  return { lines, paragraphs };
}

/**
 * Transiently annotates non-empty paragraphs with `⟦P01⟧`..`⟦Pnn⟧` markers
 * strictly for prompt rendering (markers are never persisted to storage).
 */
export function annotateParagraphsForSpanEdit(content: string): {
  annotatedContent: string;
  paragraphs: IndexedParagraphLine[];
} {
  const { lines, paragraphs } = scanParagraphLines(content);
  const padWidth = Math.max(2, String(paragraphs.length).length);
  const paraByLine = new Map(paragraphs.map((item) => [item.lineIndex, item.para]));
  const annotatedLines = lines.map((line, lineIndex) => {
    const para = paraByLine.get(lineIndex);
    if (para === undefined) {
      return line;
    }
    const label = String(para).padStart(padWidth, "0");
    return `⟦P${label}⟧ ${line}`;
  });
  return {
    annotatedContent: annotatedLines.join("\n"),
    paragraphs,
  };
}

function countOccurrences(content: string, target: string): number {
  if (target.length === 0) {
    return 0;
  }
  let count = 0;
  let cursor = 0;
  while (cursor < content.length) {
    const index = content.indexOf(target, cursor);
    if (index < 0) {
      break;
    }
    count += 1;
    cursor = index + target.length;
  }
  return count;
}

interface PatchMatch {
  start: number;
  end: number;
  matchedBy: ChapterPatchMatchStrategy;
}

function buildWhitespaceNormalizedIndex(value: string): {
  text: string;
  originalIndices: number[];
} {
  const chars: string[] = [];
  const originalIndices: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (/\s/u.test(char)) {
      continue;
    }
    chars.push(char);
    originalIndices.push(index);
  }
  return {
    text: chars.join(""),
    originalIndices,
  };
}

function findWhitespaceNormalizedMatches(content: string, target: string): PatchMatch[] {
  const normalizedContent = buildWhitespaceNormalizedIndex(content);
  const normalizedTarget = buildWhitespaceNormalizedIndex(target);
  if (!normalizedTarget.text) {
    return [];
  }

  const matches: PatchMatch[] = [];
  let cursor = 0;
  while (cursor < normalizedContent.text.length) {
    const normalizedIndex = normalizedContent.text.indexOf(normalizedTarget.text, cursor);
    if (normalizedIndex < 0) {
      break;
    }
    const lastNormalizedIndex = normalizedIndex + normalizedTarget.text.length - 1;
    const start = normalizedContent.originalIndices[normalizedIndex];
    const endSourceIndex = normalizedContent.originalIndices[lastNormalizedIndex];
    if (typeof start === "number" && typeof endSourceIndex === "number") {
      matches.push({
        start,
        end: endSourceIndex + 1,
        matchedBy: "normalized_whitespace",
      });
    }
    cursor = normalizedIndex + normalizedTarget.text.length;
  }
  return matches;
}

function findSafePatchMatch(content: string, target: string): {
  match: PatchMatch | null;
  occurrenceCount: number;
  matchedBy?: ChapterPatchMatchStrategy;
} {
  const exactCount = countOccurrences(content, target);
  if (exactCount === 1) {
    const start = content.indexOf(target);
    return {
      match: {
        start,
        end: start + target.length,
        matchedBy: "exact",
      },
      occurrenceCount: exactCount,
      matchedBy: "exact",
    };
  }
  if (exactCount > 1) {
    return {
      match: null,
      occurrenceCount: exactCount,
      matchedBy: "exact",
    };
  }

  const normalizedMatches = findWhitespaceNormalizedMatches(content, target);
  if (normalizedMatches.length === 1) {
    return {
      match: normalizedMatches[0]!,
      occurrenceCount: normalizedMatches.length,
      matchedBy: "normalized_whitespace",
    };
  }
  return {
    match: null,
    occurrenceCount: normalizedMatches.length,
    matchedBy: normalizedMatches.length > 0 ? "normalized_whitespace" : undefined,
  };
}

function applySpanEditsToContent(
  content: string,
  spanEdits: ChapterSpanEditOperation[],
): {
  content: string;
  appliedPatchIds: string[];
  appliedPatches: ChapterPatchAppliedPatch[];
  failures: ChapterPatchApplyFailure[];
} {
  const { lines, paragraphs } = scanParagraphLines(content);
  const paraMap = new Map(paragraphs.map((item) => [item.para, item]));
  const appliedPatchIds: string[] = [];
  const appliedPatches: ChapterPatchAppliedPatch[] = [];
  const failures: ChapterPatchApplyFailure[] = [];

  const mutatedParas = new Set<number>();
  const validated: Array<{
    patchId: string;
    op: ChapterSpanEditOperation["op"];
    para: number;
    lineIndex: number;
    cleanedText: string;
  }> = [];

  spanEdits.forEach((edit, idx) => {
    const patchId = edit.id?.trim() || `span-${idx + 1}`;
    const target = paraMap.get(edit.para);
    if (!target) {
      failures.push({
        patchId,
        reason: `段落编号 P${edit.para} 超出当前正文范围（共 ${paragraphs.length} 段）。`,
        failureType: "invalid_span",
        matchedBy: "paragraph_span",
      });
      return;
    }
    if ((edit.op === "replace" || edit.op === "delete") && mutatedParas.has(edit.para)) {
      failures.push({
        patchId,
        reason: `段落编号 P${edit.para} 存在重复的替换/删除冲突。`,
        failureType: "ambiguous_target",
        matchedBy: "paragraph_span",
      });
      return;
    }
    const cleanedText = typeof edit.text === "string" ? stripSpanEditMarkers(edit.text) : "";
    if ((edit.op === "replace" || edit.op === "insert_after") && !cleanedText) {
      failures.push({
        patchId,
        reason: `段落操作 ${edit.op}（P${edit.para}）缺少有效替换文本。`,
        failureType: "invalid_span",
        matchedBy: "paragraph_span",
      });
      return;
    }
    if (edit.op === "replace" && cleanedText === target.text.trim()) {
      failures.push({
        patchId,
        reason: `段落 P${edit.para} 替换内容与原文相同，未产生变化。`,
        failureType: "no_effect",
        matchedBy: "paragraph_span",
      });
      return;
    }
    if (edit.op === "replace" || edit.op === "delete") {
      mutatedParas.add(edit.para);
    }
    validated.push({
      patchId,
      op: edit.op,
      para: edit.para,
      lineIndex: target.lineIndex,
      cleanedText,
    });
  });

  if (failures.length > 0 || validated.length === 0) {
    return { content, appliedPatchIds, appliedPatches, failures };
  }

  // Apply in descending lineIndex order (insert_after before replace/delete at the same lineIndex)
  // so earlier line indices never shift.
  const opPriority: Record<ChapterSpanEditOperation["op"], number> = {
    insert_after: 2,
    replace: 1,
    delete: 0,
  };
  const ordered = [...validated].sort((a, b) =>
    b.lineIndex - a.lineIndex || opPriority[b.op] - opPriority[a.op],
  );
  const nextLines = [...lines];
  for (const item of ordered) {
    if (item.op === "insert_after") {
      nextLines.splice(item.lineIndex + 1, 0, "", item.cleanedText);
    } else if (item.op === "replace") {
      nextLines[item.lineIndex] = item.cleanedText;
    } else if (item.op === "delete") {
      nextLines.splice(item.lineIndex, 1);
      if (nextLines[item.lineIndex] === "" && nextLines[item.lineIndex - 1] === "") {
        nextLines.splice(item.lineIndex, 1);
      }
    }
    appliedPatchIds.push(item.patchId);
    appliedPatches.push({ patchId: item.patchId, matchedBy: "paragraph_span" });
  }

  const nextContent = nextLines.join("\n").replace(/\n{3,}/gu, "\n\n").trim();
  return {
    content: nextContent,
    appliedPatchIds,
    appliedPatches,
    failures,
  };
}

export function applyChapterPatchRepairPlan(
  content: string,
  plan: ChapterPatchRepairPlan,
): ChapterPatchApplyResult {
  const normalizedPlan = chapterPatchRepairPlanSchema.parse(plan);
  let nextContent = content;
  const appliedPatchIds: string[] = [];
  const appliedPatches: ChapterPatchAppliedPatch[] = [];
  const failures: ChapterPatchApplyFailure[] = [];

  if (normalizedPlan.strategy !== "patch_first" || normalizedPlan.requiresFullRewrite) {
    return {
      success: false,
      content,
      appliedPatchIds,
      appliedPatches,
      failures: [{
        patchId: "plan",
        reason: normalizedPlan.escalationReason?.trim() || "补丁计划要求整章重写。",
        failureType: "requires_full_rewrite",
      }],
    };
  }

  if (normalizedPlan.spanEdits.length > 0) {
    const spanResult = applySpanEditsToContent(nextContent, normalizedPlan.spanEdits);
    nextContent = spanResult.content;
    appliedPatchIds.push(...spanResult.appliedPatchIds);
    appliedPatches.push(...spanResult.appliedPatches);
    failures.push(...spanResult.failures);
  }

  for (const patch of normalizedPlan.patches) {
    const target = patch.targetExcerpt.trim();
    const replacement = stripSpanEditMarkers(patch.replacement.trim());
    const matchResult = findSafePatchMatch(nextContent, target);
    if (!matchResult.match) {
      failures.push({
        patchId: patch.id,
        reason: matchResult.occurrenceCount === 0
          ? "目标片段不存在，不能安全应用局部补丁。"
          : "目标片段出现多次，不能确定局部补丁位置。",
        failureType: matchResult.occurrenceCount === 0 ? "missing_target" : "ambiguous_target",
        matchedBy: matchResult.matchedBy,
        occurrenceCount: matchResult.occurrenceCount,
      });
      continue;
    }

    const beforePatch = nextContent;
    nextContent = [
      nextContent.slice(0, matchResult.match.start),
      replacement,
      nextContent.slice(matchResult.match.end),
    ].join("");
    if (nextContent === beforePatch) {
      failures.push({
        patchId: patch.id,
        reason: "局部补丁没有产生有效正文变化。",
        failureType: "no_effect",
        matchedBy: matchResult.match.matchedBy,
        occurrenceCount: matchResult.occurrenceCount,
      });
      continue;
    }
    appliedPatchIds.push(patch.id);
    appliedPatches.push({
      patchId: patch.id,
      matchedBy: matchResult.match.matchedBy,
    });
  }

  const changed = nextContent.trim() !== content.trim();
  return {
    success: failures.length === 0 && appliedPatchIds.length > 0 && changed,
    content: nextContent,
    appliedPatchIds,
    appliedPatches,
    failures,
  };
}
