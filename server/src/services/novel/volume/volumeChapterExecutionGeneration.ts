import type { VolumePlanDocument } from "@novelfoundry/shared/types/novel";
import { runStructuredPrompt } from "../../../prompting/core/promptRunner";
import {
  volumeChapterBoundaryPrompt,
  volumeChapterPurposePrompt,
} from "../../../prompting/prompts/novel/volume/chapterDetail.prompts";
import {
  buildVolumeChapterDetailContextBlocks,
  buildVolumeRebalanceContextBlocks,
} from "../../../prompting/prompts/novel/volume/contextBlocks";
import { volumeRebalancePrompt } from "../../../prompting/prompts/novel/volume/rebalance.prompts";
import { buildVolumeCarryoverContext } from "./carryover/VolumeCarryoverService";
import { formatChapterDetailModeLabel } from "./chapterDetailModeLabel";
import { generateBeatChunkedChapterList } from "./volumeChapterListGeneration";
import {
  generateChapterTaskSheetDetail,
  getBeatSheet,
  getTargetChapter,
  getTargetVolume,
  mergeChapterDetail,
  mergeRebalance,
} from "./volumeGenerationHelpers";
import type { VolumeScopeGenerationParams } from "./volumeStrategyGeneration";

export async function generateRebalance(params: VolumeScopeGenerationParams): Promise<VolumePlanDocument> {
  const { document, novel, workspace, storyMacroPlan, options, notifyVolumeGenerationPhase } = params;
  const anchorVolume = getTargetVolume(document, options.targetVolumeId);
  const anchorIndex = document.volumes.findIndex((volume) => volume.id === anchorVolume.id);
  const previousVolume = anchorIndex > 0 ? document.volumes[anchorIndex - 1] : undefined;
  const nextVolume = anchorIndex >= 0 && anchorIndex < document.volumes.length - 1 ? document.volumes[anchorIndex + 1] : undefined;
  await notifyVolumeGenerationPhase({
    novelId: document.novelId,
    scope: "rebalance",
    phase: "prompt",
    label: `正在校准第 ${anchorVolume.sortOrder} 卷与相邻卷衔接`,
    options,
  });
  const carryover = await buildVolumeCarryoverContext({
    novelId: document.novelId,
    volumes: document.volumes,
    targetVolumeId: anchorVolume.id,
  }).catch(() => null);
  const generated = await runStructuredPrompt({
    asset: volumeRebalancePrompt,
    promptInput: {
      novel,
      workspace,
      storyMacroPlan,
      strategyPlan: document.strategyPlan,
      anchorVolume,
      previousVolume,
      nextVolume,
      guidance: options.guidance,
    },
    contextBlocks: [
      ...buildVolumeRebalanceContextBlocks({
        novel,
        workspace,
        storyMacroPlan,
        strategyPlan: document.strategyPlan,
        anchorVolume,
        previousVolume,
        nextVolume,
        guidance: options.guidance,
      }),
      ...(carryover?.payoffCarryoverBlock ? [carryover.payoffCarryoverBlock] : []),
      ...(carryover?.previousCanonBlock ? [carryover.previousCanonBlock] : []),
    ],
    options: {
      provider: options.provider,
      model: options.model,
      temperature: options.temperature ?? 0.25,
      novelId: document.novelId,
      volumeId: anchorVolume.id,
      taskId: options.taskId,
      stage: "structured_outline",
      itemKey: "chapter_list",
      scope: "rebalance",
      entrypoint: options.entrypoint,
      signal: options.signal,
    },
  });
  return mergeRebalance(document, anchorVolume.id, generated.output.decisions);
}

export async function generateChapterList(params: VolumeScopeGenerationParams): Promise<VolumePlanDocument> {
  const { document, novel, workspace, storyMacroPlan, options, notifyVolumeGenerationPhase } = params;
  const targetVolume = getTargetVolume(document, options.targetVolumeId);
  const { mergedDocument, mergedWorkspace } = await generateBeatChunkedChapterList({
    document,
    novel,
    workspace,
    storyMacroPlan,
    options,
    notifyPhase: async (label) => notifyVolumeGenerationPhase({
      novelId: document.novelId,
      scope: "chapter_list",
      phase: "prompt",
      label,
      options,
    }),
    notifyIntermediateDocument: options.persistIntermediateDocuments === true && options.onIntermediateDocument
      ? async (event) => {
        if (event.isFinal === false) {
          await options.onIntermediateDocument?.(event);
        }
      }
      : undefined,
  });
  if ((options.generationMode ?? "full_volume") === "single_beat") {
    await options.onIntermediateDocument?.({
      scope: "chapter_list",
      document: mergedDocument,
      isFinal: true,
      targetVolumeId: targetVolume.id,
      targetBeatKey: options.targetBeatKey,
      generationMode: options.generationMode,
    });
    return mergedDocument;
  }
  const rebalancedDocument = await generateRebalance({
    document: mergedDocument,
    novel,
    workspace: mergedWorkspace,
    storyMacroPlan,
    options: {
      ...options,
      scope: "rebalance",
      targetVolumeId: targetVolume.id,
    },
    notifyVolumeGenerationPhase,
  });
  await options.onIntermediateDocument?.({
    scope: "chapter_list",
    document: rebalancedDocument,
    isFinal: true,
    targetVolumeId: targetVolume.id,
    targetBeatKey: options.targetBeatKey,
    generationMode: options.generationMode,
  });
  return rebalancedDocument;
}

export async function generateChapterDetail(params: VolumeScopeGenerationParams): Promise<VolumePlanDocument> {
  const { document, novel, workspace, storyMacroPlan, options, notifyVolumeGenerationPhase } = params;
  const targetVolume = getTargetVolume(document, options.targetVolumeId);
  const targetChapter = getTargetChapter(targetVolume, options.targetChapterId);
  const detailMode = options.detailMode;
  if (!detailMode) {
    throw new Error("生成章节细化时必须指定 detailMode。");
  }

  const promptInput = {
    novel,
    workspace,
    storyMacroPlan,
    strategyPlan: document.strategyPlan,
    targetVolume,
    targetBeatSheet: getBeatSheet(document, targetVolume.id),
    targetChapter,
    guidance: options.guidance,
    detailMode,
  };
  await notifyVolumeGenerationPhase({
    novelId: document.novelId,
    scope: "chapter_detail",
    phase: "prompt",
    label: `正在细化第 ${targetVolume.sortOrder} 卷第 ${targetChapter.chapterOrder} 章 ${formatChapterDetailModeLabel(detailMode)}`,
    options,
  });
  const carryover = await buildVolumeCarryoverContext({
    novelId: document.novelId,
    volumes: document.volumes,
    targetVolumeId: targetVolume.id,
  }).catch(() => null);
  const detailContextBlocks = [
    ...buildVolumeChapterDetailContextBlocks(promptInput),
    ...(carryover?.payoffCarryoverBlock ? [carryover.payoffCarryoverBlock] : []),
    ...(carryover?.previousCanonBlock ? [carryover.previousCanonBlock] : []),
  ];
  const generated = detailMode === "purpose"
    ? await runStructuredPrompt({
      asset: volumeChapterPurposePrompt,
      promptInput,
      contextBlocks: detailContextBlocks,
      options: {
        provider: options.provider,
        model: options.model,
        temperature: options.temperature ?? 0.35,
        taskId: options.taskId,
        entrypoint: options.entrypoint,
        novelId: document.novelId,
        volumeId: targetVolume.id,
        chapterId: targetChapter.id,
        stage: "chapter_detail_purpose",
        itemKey: "chapter_detail_bundle",
        scope: "chapter_detail",
        triggerReason: "chapter_detail_generation",
        signal: options.signal,
      },
    })
    : detailMode === "boundary"
      ? await runStructuredPrompt({
        asset: volumeChapterBoundaryPrompt,
        promptInput,
        contextBlocks: detailContextBlocks,
        options: {
          provider: options.provider,
          model: options.model,
          temperature: options.temperature ?? 0.35,
          taskId: options.taskId,
          entrypoint: options.entrypoint,
          novelId: document.novelId,
          volumeId: targetVolume.id,
          chapterId: targetChapter.id,
          stage: "chapter_detail_boundary",
          itemKey: "chapter_detail_bundle",
          scope: "chapter_detail",
          triggerReason: "chapter_detail_generation",
          signal: options.signal,
        },
      })
      : {
        output: await generateChapterTaskSheetDetail({
          promptInput: {
            ...promptInput,
            detailMode: "task_sheet",
          },
          options,
        }),
      };

  return mergeChapterDetail({
    document,
    targetVolumeId: targetVolume.id,
    targetChapterId: targetChapter.id,
    detailMode,
    generatedDetail: generated.output as Record<string, unknown>,
  });
}
