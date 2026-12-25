import type { Chapter, PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "../../../../db/prisma";
import { logPipelineInfo, type PipelinePayload } from "../../novelCoreShared";
import type { ChapterPlanJITService } from "../../planning/ChapterPlanJITService";
import type { ChapterRouteWindowService } from "../../planning/ChapterRouteWindowService";
import { isChapterCompletedForSkip } from "../planning";

type BoundaryDb = Pick<PrismaClient, "novel" | "chapter" | "novelWorkflowTask" | "$transaction">;

export function buildEmptyChapterDetail(chapter: { order: number; title: string }): string {
  return `第${chapter.order}章「${chapter.title}」正文生成失败：模型连续未返回可保存正文，已暂停继续。`;
}

export async function consumeProfessionalHandoffAtChapterBoundary(
  workflowTaskId: string | null | undefined,
  novelId: string,
  db: BoundaryDb = defaultPrisma,
): Promise<boolean> {
  if (!workflowTaskId) return false;
  const task = await db.novelWorkflowTask.findUnique({
    where: { id: workflowTaskId },
    select: { seedPayloadJson: true },
  });
  if (!task?.seedPayloadJson) return false;
  let seed: Record<string, unknown>;
  try {
    seed = JSON.parse(task.seedPayloadJson) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (seed.pendingProductionExperience !== "professional") return false;
  const directorInput = seed.directorInput && typeof seed.directorInput === "object"
    ? { ...(seed.directorInput as Record<string, unknown>), runMode: "auto_to_ready", autoExecutionPlan: undefined }
    : seed.directorInput;
  const nextSeed = {
    ...seed,
    productionExperience: "professional",
    pendingProductionExperience: undefined,
    runMode: "auto_to_ready",
    autoExecutionPlan: undefined,
    directorInput,
  };
  await db.$transaction([
    db.novel.update({
      where: { id: novelId },
      data: { creationExperience: "professional" },
    }),
    db.novelWorkflowTask.update({
      where: { id: workflowTaskId },
      data: {
        seedPayloadJson: JSON.stringify(nextSeed),
        status: "succeeded",
        progress: 1,
        currentStage: "chapter_execution",
        currentItemKey: "professional_production_handoff",
        currentItemLabel: "已暂停并交接精细创作",
        checkpointType: "workflow_completed",
        checkpointSummary: "当前章节已安全保存，后续自动章节已停止。",
        pendingManualRecovery: false,
        finishedAt: new Date(),
      },
    }),
  ]);
  return true;
}

export async function ensureAutopilotNextChapterQueued(input: {
  novelId: string;
  currentChapterOrder: number;
  autopilotTargetEndOrder: number;
  chaptersToProcess: Chapter[];
  chapterIndex: number;
  completionProfile: Parameters<ChapterRouteWindowService["ensureRouteWindow"]>[2] extends infer Opts
    ? Opts extends { completionProfile?: infer P }
      ? P
      : never
    : never;
  runtimePayload: PipelinePayload;
  prefetchRouteWindowService: ChapterRouteWindowService;
  db?: Pick<PrismaClient, "chapter">;
}): Promise<void> {
  const {
    novelId,
    currentChapterOrder,
    autopilotTargetEndOrder,
    chaptersToProcess,
    chapterIndex,
    completionProfile,
    runtimePayload,
    prefetchRouteWindowService,
    db = defaultPrisma,
  } = input;

  await prefetchRouteWindowService.ensureRouteWindow(novelId, currentChapterOrder + 1, {
    min: 3,
    target: 5,
    completionProfile,
    taskId: runtimePayload.workflowTaskId,
    provider: runtimePayload.provider,
    model: runtimePayload.model,
    temperature: runtimePayload.temperature,
  });

  if (chaptersToProcess[chapterIndex + 1]) {
    return;
  }

  let candidateOrder = currentChapterOrder + 1;
  while (candidateOrder <= autopilotTargetEndOrder) {
    if (candidateOrder > currentChapterOrder + 1) {
      await prefetchRouteWindowService.ensureRouteWindow(novelId, candidateOrder, {
        min: 3,
        target: 5,
        completionProfile,
        taskId: runtimePayload.workflowTaskId,
        provider: runtimePayload.provider,
        model: runtimePayload.model,
        temperature: runtimePayload.temperature,
      });
    }
    const persistedNextChapter = await db.chapter.findFirst({
      where: {
        novelId,
        order: candidateOrder,
      },
      orderBy: { order: "asc" },
    });
    if (!persistedNextChapter) {
      throw new Error(`滚动规划未能准备第 ${candidateOrder} 章，当前正文已安全保存，可从本章后恢复。`);
    }
    if (runtimePayload.skipCompleted && isChapterCompletedForSkip(persistedNextChapter)) {
      candidateOrder += 1;
      continue;
    }
    chaptersToProcess.push(persistedNextChapter);
    break;
  }
}

export function triggerNextChapterJitPrefetch(input: {
  jobId: string;
  novelId: string;
  nextChapter: Chapter | undefined;
  isAutopilotMode: boolean;
  completionProfile: Parameters<ChapterPlanJITService["ensureExecutionReady"]>[2] extends infer Opts
    ? Opts extends { completionProfile?: infer P }
      ? P
      : never
    : never;
  runtimePayload: PipelinePayload;
  prefetchJITService: ChapterPlanJITService;
}): void {
  const { nextChapter, isAutopilotMode } = input;
  if (!nextChapter || nextChapter.proseLocked || !isAutopilotMode) {
    return;
  }
  void input.prefetchJITService.ensureExecutionReady(input.novelId, nextChapter.id, {
    min: 3,
    target: 5,
    completionProfile: input.completionProfile,
    taskId: input.runtimePayload.workflowTaskId,
    provider: input.runtimePayload.provider,
    model: input.runtimePayload.model,
    temperature: input.runtimePayload.temperature,
  }).catch((error) => {
    logPipelineInfo("N+1 JIT 预取失败（非阻断，下一章将在组装时重试）", {
      jobId: input.jobId,
      nextChapterId: nextChapter.id,
      nextChapterOrder: nextChapter.order,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}
