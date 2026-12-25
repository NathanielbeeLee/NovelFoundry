import type { Chapter } from "@novelfoundry/shared/types/novel";

export interface ChapterEditorReadGuard {
  blocked: boolean;
  reason: string | null;
}

/**
 * Hard-isolates chapter load/parse failures from a legitimate empty draft (`""` or `null`).
 * When `blocked` is true, the editor must lock text input, save shortcuts, and AI apply actions
 * so an unreadable state can never silently overwrite persisted prose with empty text.
 */
export function resolveChapterEditorReadGuard(input: {
  chapter: Pick<Chapter, "id" | "content"> | undefined | null;
  chapterLoadError?: string | null;
}): ChapterEditorReadGuard {
  const explicitError = input.chapterLoadError?.trim();
  if (explicitError) {
    return {
      blocked: true,
      reason: explicitError,
    };
  }
  if (!input.chapter) {
    return {
      blocked: false,
      reason: null,
    };
  }
  const rawContent = input.chapter.content as unknown;
  if (rawContent !== null && rawContent !== undefined && typeof rawContent !== "string") {
    return {
      blocked: true,
      reason: "章节正文数据异常，为保护原稿已禁用编辑与保存，请点击“重新读取”核对。",
    };
  }
  return {
    blocked: false,
    reason: null,
  };
}
