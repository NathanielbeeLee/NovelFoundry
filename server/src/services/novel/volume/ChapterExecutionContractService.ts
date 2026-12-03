import type { Prisma } from "@prisma/client";
import { parseChapterScenePlan, serializeChapterScenePlan } from "@novelfoundry/shared/types/chapterLengthControl";
import {
  assessChapterExecutionContractShape,
  formatChapterTaskSheetQualityFailure,
} from "@novelfoundry/shared/types/chapterTaskSheetQuality";
import type { VolumeChapterPlan, VolumePlanDocument } from "@novelfoundry/shared/types/novel";
import { prisma } from "../../../db/prisma";
import { AppError } from "../../../middleware/errorHandler";
import type { StyleBindingService } from "../../styleEngine/StyleBindingService";
import { buildWriterStyleContractText } from "../../styleEngine/styleContractText";
import { resolveStyleGenerationProfile } from "../../styleEngine/styleGenerationSanitizer";
import type { StoryMacroPlanService } from "../storyMacro/StoryMacroPlanService";
import type { VolumeGenerateOptions } from "./volumeModels";
import { generateVolumePlanDocument } from "./volumeGenerationOrchestrator";
import {
  getActiveVersionRow,
  persistActiveVolumeWorkspace,
  runVolumeWorkspaceTransaction,
} from "./volumeWorkspacePersistence";
import {
  normalizeVolumeWorkspaceDocument,
  serializeVolumeWorkspaceDocument,
} from "./volumeWorkspaceDocument";
import { completePageContractSync } from "./pageContract";

export interface ChapterExecutionContractServiceDeps {
  storyMacroPlanService: Pick<StoryMacroPlanService, "getPlan">;
  styleBindingService: Pick<StyleBindingService, "resolveForGeneration">;
  ensureVolumeWorkspace: (novelId: string) => Promise<VolumePlanDocument>;
  findVolumeChapterMatch: (
    workspace: VolumePlanDocument,
    chapter: { order: number; title: string },
  ) => { volumeId: string; volumeChapterId: string };
  ensureActiveVersionRecord: (
    tx: Prisma.TransactionClient,
    novelId: string,
    document: VolumePlanDocument,
    diffSummary?: string,
  ) => Promise<{ versionId: string; version: number }>;
  emitVolumeUpdated: (novelId: string, reason: "chapter_execution_contract_refined") => void;
}

type EnsureChapterExecutionContractOptions = Pick<
  VolumeGenerateOptions,
  "provider" | "model" | "temperature" | "guidance" | "chapterTaskSheetQualityMode" | "entrypoint" | "taskId" | "signal"
> & {
  taskStyleProfileId?: string;
};

const chapterExecutionContractFlights = new Map<string, Promise<unknown>>();

export function runChapterExecutionContractSingleflight<T>(
  novelId: string,
  chapterId: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = `${novelId}:${chapterId}`;
  const active = chapterExecutionContractFlights.get(key);
  if (active) {
    return active as Promise<T>;
  }
  const pending = work().finally(() => {
    if (chapterExecutionContractFlights.get(key) === pending) {
      chapterExecutionContractFlights.delete(key);
    }
  });
  chapterExecutionContractFlights.set(key, pending);
  return pending;
}

function buildTargetChapterContractFingerprint(chapter: VolumeChapterPlan | undefined): string {
  if (!chapter) {
    return "";
  }
  return JSON.stringify([
    chapter.title,
    chapter.summary ?? "",
    chapter.purpose ?? "",
    chapter.exclusiveEvent ?? "",
    chapter.endingState ?? "",
    chapter.nextChapterEntryState ?? "",
    chapter.targetWordCount ?? null,
    chapter.conflictLevel ?? null,
    chapter.revealLevel ?? null,
    chapter.mustAvoid ?? null,
    chapter.taskSheet ?? null,
    chapter.sceneCards ?? null,
  ]);
}

function mergeTargetChapterExecutionContract(
  baseDocument: VolumePlanDocument,
  matched: { volumeId: string; volumeChapterId: string },
  patch: {
    targetWordCount: number | null;
    conflictLevel: number | null;
    revealLevel: number | null;
    mustAvoid: string | null;
    taskSheet: string;
    sceneCards: string;
    styleContract: VolumeChapterPlan["styleContract"];
  },
  expectedFingerprint: string,
): VolumePlanDocument {
  let updated = false;
  const volumes = baseDocument.volumes.map((volume) => {
    if (volume.id !== matched.volumeId) {
      return volume;
    }
    const chapters = volume.chapters.map((item) => {
      if (item.id !== matched.volumeChapterId) {
        return item;
      }
      if (expectedFingerprint && buildTargetChapterContractFingerprint(item) !== expectedFingerprint) {
        throw new AppError("当前章节规划在生成执行合同期间已被修改，请重新生成当前章节的执行合同。", 409);
      }
      updated = true;
      return {
        ...item,
        targetWordCount: patch.targetWordCount,
        conflictLevel: patch.conflictLevel,
        revealLevel: patch.revealLevel,
        mustAvoid: patch.mustAvoid,
        taskSheet: patch.taskSheet,
        sceneCards: patch.sceneCards,
        styleContract: patch.styleContract,
      };
    });
    return { ...volume, chapters };
  });
  if (!updated) {
    throw new AppError("当前章节规划在生成执行合同期间已变化，请刷新卷规划后重试。", 409);
  }
  return {
    ...baseDocument,
    volumes,
  };
}

export class ChapterExecutionContractService {
  constructor(private readonly deps: ChapterExecutionContractServiceDeps) {}

  async ensureChapterExecutionContract(
    novelId: string,
    chapterId: string,
    options: EnsureChapterExecutionContractOptions = {},
  ) {
    return runChapterExecutionContractSingleflight(novelId, chapterId, () => (
      this.ensureChapterExecutionContractUnlocked(novelId, chapterId, options)
    ));
  }

  private async ensureChapterExecutionContractUnlocked(
    novelId: string,
    chapterId: string,
    options: EnsureChapterExecutionContractOptions,
  ) {
    const chapter = await prisma.chapter.findFirst({
      where: { id: chapterId, novelId },
      select: {
        id: true,
        novelId: true,
        title: true,
        order: true,
        targetWordCount: true,
        conflictLevel: true,
        revealLevel: true,
        mustAvoid: true,
        taskSheet: true,
        sceneCards: true,
        content: true,
        expectation: true,
        chapterStatus: true,
        generationState: true,
        repairHistory: true,
        qualityScore: true,
        continuityScore: true,
        characterScore: true,
        pacingScore: true,
        riskFlags: true,
        hook: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!chapter) {
      throw new Error("章节不存在。");
    }

    const existingScenePlan = parseChapterScenePlan(chapter.sceneCards, {
      targetWordCount: chapter.targetWordCount ?? undefined,
    });
    if (
      typeof chapter.conflictLevel === "number"
      && typeof chapter.revealLevel === "number"
      && typeof chapter.targetWordCount === "number"
      && chapter.mustAvoid?.trim()
      && chapter.taskSheet?.trim()
      && existingScenePlan
    ) {
      const styleContract = await this.resolveStyleContract(novelId, chapterId, options.taskStyleProfileId);
      return {
        ...chapter,
        styleContract,
      };
    }

    const workspace = await this.deps.ensureVolumeWorkspace(novelId);
    const matched = this.deps.findVolumeChapterMatch(workspace, {
      order: chapter.order,
      title: chapter.title,
    });
    const expectedActiveVersionId = workspace.activeVersionId ?? null;
    const expectedTargetChapter = workspace.volumes
      .find((volume) => volume.id === matched.volumeId)
      ?.chapters.find((item) => item.id === matched.volumeChapterId);
    const expectedTargetFingerprint = buildTargetChapterContractFingerprint(expectedTargetChapter);
    const generatedDocument = await generateVolumePlanDocument({
      novelId,
      workspace,
      options: {
        ...options,
        scope: "chapter_detail",
        detailMode: "task_sheet",
        targetVolumeId: matched.volumeId,
        targetChapterId: matched.volumeChapterId,
        chapterTaskSheetQualityMode: options.chapterTaskSheetQualityMode
          ?? (options.entrypoint === "auto_director" ? "full_book_autopilot" : "ai_copilot"),
      },
      storyMacroPlanService: this.deps.storyMacroPlanService,
    });

    const targetVolume = generatedDocument.volumes.find((volume) => volume.id === matched.volumeId);
    const targetChapter = targetVolume?.chapters.find((item) => item.id === matched.volumeChapterId);
    if (!targetChapter?.taskSheet?.trim() || !targetChapter.sceneCards?.trim()) {
      throw new Error("AI 未返回完整的章节执行合同。");
    }
    const taskSheet = targetChapter.taskSheet.trim();
    const scenePlan = parseChapterScenePlan(targetChapter.sceneCards, {
      targetWordCount: targetChapter.targetWordCount ?? chapter.targetWordCount ?? undefined,
    });
    if (!scenePlan) {
      throw new Error("章节执行合同中的场景预算无效。");
    }
    const finalQuality = assessChapterExecutionContractShape({
      novelId,
      volumeId: matched.volumeId,
      chapterId,
      chapterOrder: chapter.order,
      title: chapter.title,
      summary: targetChapter.summary,
      purpose: targetChapter.purpose,
      exclusiveEvent: targetChapter.exclusiveEvent,
      endingState: targetChapter.endingState,
      nextChapterEntryState: targetChapter.nextChapterEntryState,
      conflictLevel: targetChapter.conflictLevel,
      revealLevel: targetChapter.revealLevel,
      targetWordCount: targetChapter.targetWordCount,
      mustAvoid: targetChapter.mustAvoid,
      payoffRefs: targetChapter.payoffRefs,
      taskSheet,
      sceneCards: serializeChapterScenePlan(scenePlan),
    });
    if (!finalQuality.canEnterExecution) {
      throw new Error(formatChapterTaskSheetQualityFailure(finalQuality));
    }

    const styleContract = await this.resolveStyleContract(novelId, chapterId, options.taskStyleProfileId);
    const serializedSceneCards = serializeChapterScenePlan(scenePlan);
    const mergedTargetPatch = {
      targetWordCount: targetChapter.targetWordCount ?? chapter.targetWordCount ?? null,
      conflictLevel: targetChapter.conflictLevel ?? chapter.conflictLevel ?? null,
      revealLevel: targetChapter.revealLevel ?? chapter.revealLevel ?? null,
      mustAvoid: targetChapter.mustAvoid ?? chapter.mustAvoid ?? null,
      taskSheet,
      sceneCards: serializedSceneCards,
      styleContract,
    };

    const persistedChapter = await runVolumeWorkspaceTransaction(async (tx) => {
      const currentActiveVersion = await getActiveVersionRow(novelId, tx);
      if (
        expectedActiveVersionId
        && currentActiveVersion
        && currentActiveVersion.id !== expectedActiveVersionId
      ) {
        throw new AppError("卷规划活动版本在生成执行合同期间已切换，请重新生成当前章节的执行合同。", 409);
      }

      const freshBaseDocument = currentActiveVersion
        ? normalizeVolumeWorkspaceDocument(novelId, currentActiveVersion.contentJson, {
            source: "volume",
            activeVersionId: currentActiveVersion.id,
          })
        : generatedDocument;
      const mergedDocument = currentActiveVersion
        ? mergeTargetChapterExecutionContract(
            freshBaseDocument,
            matched,
            mergedTargetPatch,
            expectedTargetFingerprint,
          )
        : {
            ...generatedDocument,
            volumes: generatedDocument.volumes.map((volume) => (
              volume.id !== matched.volumeId
                ? volume
                : {
                    ...volume,
                    chapters: volume.chapters.map((item) => (
                      item.id === matched.volumeChapterId
                        ? { ...item, ...mergedTargetPatch }
                        : item
                    )),
                  }
            )),
          };

      const { versionId } = await this.deps.ensureActiveVersionRecord(
        tx,
        novelId,
        mergedDocument,
        `刷新第${chapter.order}章执行合同。`,
      );
      const persistedDocument = {
        ...mergedDocument,
        activeVersionId: versionId,
        source: "volume" as const,
      };
      await persistActiveVolumeWorkspace(tx, novelId, persistedDocument, versionId);
      const updatedChapter = await tx.chapter.update({
        where: { id: chapterId },
        data: {
          targetWordCount: mergedTargetPatch.targetWordCount,
          conflictLevel: mergedTargetPatch.conflictLevel,
          revealLevel: mergedTargetPatch.revealLevel,
          mustAvoid: mergedTargetPatch.mustAvoid,
          taskSheet,
          sceneCards: serializedSceneCards,
        },
      });
      const persistedPlan = persistedDocument.volumes
        .find((volume) => volume.id === matched.volumeId)
        ?.chapters.find((item) => item.id === matched.volumeChapterId);
      if (persistedPlan) {
        await completePageContractSync(
          tx,
          novelId,
          { ...persistedPlan, chapterId },
          { preparedFromCurrentContract: true },
        );
      }
      return {
        ...updatedChapter,
        styleContract,
      };
    });

    this.deps.emitVolumeUpdated(novelId, "chapter_execution_contract_refined");
    return persistedChapter;
  }

  private async resolveStyleContract(
    novelId: string,
    chapterId: string,
    taskStyleProfileId?: string,
  ): Promise<string | null> {
    const resolvedStyleContext = await this.deps.styleBindingService.resolveForGeneration({
      novelId,
      chapterId,
      taskStyleProfileId,
    }).catch(() => null);
    return buildWriterStyleContractText(
      resolvedStyleContext?.compiledBlocks?.contract ?? null,
      resolveStyleGenerationProfile(resolvedStyleContext)?.writingGuidance,
    ) || null;
  }
}
