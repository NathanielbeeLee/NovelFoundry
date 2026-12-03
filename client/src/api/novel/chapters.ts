import type { ApiResponse } from "@novelfoundry/shared/types/api";
import type {
  TimelineCheckReport,
  TimelineContextForChapter,
} from "@novelfoundry/shared/types/timeline";
import type {
  ChapterEditorAiRevisionRequest,
  ChapterEditorAiRevisionResponse,
  Chapter,
  ChapterEditorWorkspaceResponse,
  ChapterEditorRewritePreviewRequest,
  ChapterEditorRewritePreviewResponse,
  ChapterStatus,
  ChapterContentWritePrecondition,
  ChapterSaveConflict,
  ChapterEditorConsequenceRequest,
  ChapterEditorConsequenceReport,
  ChapterEditorConsequenceAdoptRequest,
  ChapterSyncDiagnosticsResponse,
} from "@novelfoundry/shared/types/novel";
import { apiClient } from "../client";

export async function getChapterSyncDiagnostics(novelId: string, chapterId: string, signal?: AbortSignal) {
  const { data } = await apiClient.get<ApiResponse<ChapterSyncDiagnosticsResponse>>(
    `/novels/${novelId}/chapters/${chapterId}/sync-diagnostics`,
    { signal },
  );
  if (!data.success || !data.data) throw new Error("章节同步情况暂时无法读取。");
  return data.data;
}

export async function previewChapterConsequences(novelId: string, chapterId: string, payload: ChapterEditorConsequenceRequest) {
  const { data } = await apiClient.post<ApiResponse<ChapterEditorConsequenceReport>>(`/novels/${novelId}/chapters/${chapterId}/editor/consequences`, payload, { silentErrorStatuses: [409] });
  return data;
}

export async function adoptChapterConsequenceCandidate(novelId: string, chapterId: string, payload: ChapterEditorConsequenceAdoptRequest) {
  const { data } = await apiClient.post<ApiResponse<Chapter>>(`/novels/${novelId}/chapters/${chapterId}/editor/consequences/adopt`, payload, { silentErrorStatuses: [409] });
  return data;
}

export async function getNovelChapters(id: string) {
  const { data } = await apiClient.get<ApiResponse<Chapter[]>>(`/novels/${id}/chapters`);
  return data;
}

export async function createNovelChapter(
  id: string,
  payload: {
    title: string;
    order: number;
    content?: string;
    expectation?: string;
    chapterStatus?: ChapterStatus;
    targetWordCount?: number;
    conflictLevel?: number;
    revealLevel?: number;
    mustAvoid?: string;
    taskSheet?: string;
    sceneCards?: string;
    repairHistory?: string;
    qualityScore?: number;
    continuityScore?: number;
    characterScore?: number;
    pacingScore?: number;
    riskFlags?: string;
  },
) {
  const { data } = await apiClient.post<ApiResponse<Chapter>>(`/novels/${id}/chapters`, payload);
  return data;
}

export async function updateNovelChapter(
  id: string,
  chapterId: string,
  payload: ({ content: string } & ChapterContentWritePrecondition | { content?: never; expectedContent?: never }) & Partial<{
    title: string;
    order: number;
    content: string;
    expectation: string;
    chapterStatus: ChapterStatus;
    targetWordCount: number;
    conflictLevel: number;
    revealLevel: number;
    mustAvoid: string;
    taskSheet: string;
    sceneCards: string;
    repairHistory: string;
    qualityScore: number;
    continuityScore: number;
    characterScore: number;
    pacingScore: number;
    riskFlags: string;
  }>,
) {
  const { data } = await apiClient.put<ApiResponse<Chapter>>(`/novels/${id}/chapters/${chapterId}`, payload, { silentErrorStatuses: [409] });
  return data;
}

export async function deleteNovelChapter(id: string, chapterId: string) {
  const { data } = await apiClient.delete<ApiResponse<null>>(`/novels/${id}/chapters/${chapterId}`);
  return data;
}

export async function setChapterProseLock(
  id: string,
  chapterId: string,
  payload: { proseLocked: boolean; expectedContent: string | null },
) {
  const { data } = await apiClient.put<ApiResponse<Chapter>>(
    `/novels/${id}/chapters/${chapterId}/prose-lock`,
    payload,
    { silentErrorStatuses: [409] },
  );
  return data;
}

export async function getChapterTraces(novelId: string, chapterId: string) {
  const { data } = await apiClient.get<ApiResponse<import("@novelfoundry/shared/types/agent").AgentRun[]>>(
    `/novels/${novelId}/chapters/${chapterId}/traces`,
  );
  return data;
}

export async function getChapterTimeline(novelId: string, chapterId: string) {
  const { data } = await apiClient.get<ApiResponse<{
    context: TimelineContextForChapter;
    latestReport: TimelineCheckReport | null;
  }>>(`/novels/${novelId}/chapters/${chapterId}/timeline`);
  return data;
}

export async function previewChapterRewrite(
  novelId: string,
  chapterId: string,
  payload: ChapterEditorRewritePreviewRequest,
) {
  const { data } = await apiClient.post<ApiResponse<ChapterEditorRewritePreviewResponse>>(
    `/novels/${novelId}/chapters/${chapterId}/editor/rewrite-preview`,
    payload,
  );
  return data;
}

export async function getChapterEditorWorkspace(novelId: string, chapterId: string) {
  const { data } = await apiClient.get<ApiResponse<ChapterEditorWorkspaceResponse>>(
    `/novels/${novelId}/chapters/${chapterId}/editor/workspace`,
  );
  return data;
}

export async function previewChapterAiRevision(
  novelId: string,
  chapterId: string,
  payload: ChapterEditorAiRevisionRequest,
) {
  const { data } = await apiClient.post<ApiResponse<ChapterEditorAiRevisionResponse>>(
    `/novels/${novelId}/chapters/${chapterId}/editor/ai-revision-preview`,
    payload,
  );
  return data;
}

export async function generateChapterExecutionContract(
  novelId: string,
  chapterId: string,
  payload: Partial<{
    provider: import("@novelfoundry/shared/types/llm").LLMProvider;
    model: string;
    temperature: number;
  }> = {},
) {
  const { data } = await apiClient.post<ApiResponse<Chapter>>(
    `/novels/${novelId}/chapters/${chapterId}/execution-contract`,
    payload,
  );
  return data;
}

export function getChapterSaveConflict(error: unknown): ChapterSaveConflict | null {
  const failure = error as { status?: number; details?: { data?: ChapterSaveConflict } } | null;
  const conflict = failure?.details?.data;
  return failure?.status === 409 && conflict?.code === "CHAPTER_CONTENT_CONFLICT"
    && typeof conflict.chapterId === "string"
    && (typeof conflict.currentContent === "string" || conflict.currentContent === null)
    && typeof conflict.updatedAt === "string" ? conflict : null;
}

export function isChapterProseLockedError(error: unknown): boolean {
  const failure = error as { status?: number; details?: { data?: { code?: unknown } } } | null;
  return failure?.status === 409 && failure?.details?.data?.code === "CHAPTER_PROSE_LOCKED";
}
