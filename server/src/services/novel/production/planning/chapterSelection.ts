import type { Prisma } from "@prisma/client";

const TERMINAL_CONTINUE_QUALITY_LOOP_RISK_FLAG_FRAGMENT = '"terminalAction":"defer_and_continue"';
const REPLAN_REQUIRED_QUALITY_LOOP_RISK_FLAG_FRAGMENT = '"rootCauseCode":"replan_required"';
const REPLAN_ACTION_QUALITY_LOOP_RISK_FLAG_FRAGMENT = '"recommendedAction":"replan"';

export function isChapterCompletedForSkip(chapter: {
  content?: string | null;
  generationState?: string | null;
  chapterStatus?: string | null;
  riskFlags?: string | null;
  proseLocked?: boolean | null;
}): boolean {
  if (chapter.proseLocked) {
    return false;
  }
  if (!chapter.content) {
    return false;
  }
  if (chapter.generationState === "approved" || chapter.generationState === "published") {
    return true;
  }
  if (chapter.chapterStatus === "completed") {
    return true;
  }
  if (
    chapter.riskFlags
    && chapter.riskFlags.includes(TERMINAL_CONTINUE_QUALITY_LOOP_RISK_FLAG_FRAGMENT)
    && !chapter.riskFlags.includes(REPLAN_REQUIRED_QUALITY_LOOP_RISK_FLAG_FRAGMENT)
    && !chapter.riskFlags.includes(REPLAN_ACTION_QUALITY_LOOP_RISK_FLAG_FRAGMENT)
  ) {
    return true;
  }
  return false;
}

export function buildSkipCompletedChapterWhere(): Prisma.ChapterWhereInput {
  return {
    NOT: {
      AND: [
        { content: { not: null } },
        { content: { not: "" } },
        {
          OR: [
            { generationState: { in: ["approved", "published"] } },
            { chapterStatus: "completed" },
            {
              AND: [
                { riskFlags: { not: null } },
                { riskFlags: { contains: TERMINAL_CONTINUE_QUALITY_LOOP_RISK_FLAG_FRAGMENT } },
                { riskFlags: { not: { contains: REPLAN_REQUIRED_QUALITY_LOOP_RISK_FLAG_FRAGMENT } } },
                { riskFlags: { not: { contains: REPLAN_ACTION_QUALITY_LOOP_RISK_FLAG_FRAGMENT } } },
              ],
            },
          ],
        },
        { proseLocked: false },
      ],
    },
  };
}
