import { buildDirectorCompletionProfile } from "@novelfoundry/shared/types/directorCompletion";
import type {
  VolumeGenerationScope,
  VolumePlanDocument,
} from "@novelfoundry/shared/types/novel";
import { prisma } from "../../../db/prisma";
import { buildStoryModePromptBlock, normalizeStoryModeOutput } from "../../storyMode/storyModeProfile";
import type { StoryMacroPlanService } from "../storyMacro/StoryMacroPlanService";
import {
  generateBeatSheet,
  resolveBeatSheetTargetChapterCount,
} from "./volumeBeatSheetGeneration";
import {
  generateChapterDetail,
  generateChapterList,
  generateRebalance,
} from "./volumeChapterExecutionGeneration";
import { normalizeVolumeDraftContextInput } from "./volumeDraftContext";
import {
  assertScopeReadiness,
  normalizeScope,
} from "./volumeGenerationHelpers";
import type {
  VolumeGenerateOptions,
  VolumeGenerationNovel,
  VolumeGenerationPhase,
  VolumeWorkspace,
} from "./volumeModels";
import {
  generateSkeleton,
  generateStrategy,
  generateStrategyCritique,
  resolveFixedRecommendedVolumeCount,
  type VolumeStoryMacroPlanResult,
} from "./volumeStrategyGeneration";
import { buildVolumeWorkspaceDocument } from "./volumeWorkspaceDocument";

export { resolveBeatSheetTargetChapterCount, resolveFixedRecommendedVolumeCount };

async function notifyVolumeGenerationPhase(input: {
  novelId: string;
  scope: VolumeGenerationScope;
  phase: VolumeGenerationPhase;
  label: string;
  options: VolumeGenerateOptions;
}): Promise<void> {
  console.info(
    `[volume.generate] event=phase_start novelId=${input.novelId} scope=${input.scope} phase=${input.phase} label=${JSON.stringify(input.label)}`,
  );
  await input.options.onPhaseStart?.({
    scope: input.scope,
    phase: input.phase,
    label: input.label,
  });
}

async function loadGenerationContext(params: {
  novelId: string;
  workspace: VolumeWorkspace;
  storyMacroPlanService: Pick<StoryMacroPlanService, "getPlan">;
}): Promise<{
  novel: VolumeGenerationNovel;
  storyMacroPlan: VolumeStoryMacroPlanResult;
}> {
  const { novelId, storyMacroPlanService } = params;
  const [rawNovel, storyMacroPlan] = await Promise.all([
    prisma.novel.findUnique({
      where: { id: novelId },
      select: {
        title: true,
        description: true,
        targetAudience: true,
        bookSellingPoint: true,
        competingFeel: true,
        first30ChapterPromise: true,
        commercialTagsJson: true,
        estimatedChapterCount: true,
        narrativePov: true,
        pacePreference: true,
        emotionIntensity: true,
        primaryStoryMode: {
          select: {
            id: true,
            name: true,
            description: true,
            template: true,
            parentId: true,
            profileJson: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        secondaryStoryMode: {
          select: {
            id: true,
            name: true,
            description: true,
            template: true,
            parentId: true,
            profileJson: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        genre: {
          select: { name: true },
        },
        characters: {
          orderBy: { createdAt: "asc" },
          select: {
            name: true,
            role: true,
            currentGoal: true,
            currentState: true,
          },
        },
      },
    }),
    storyMacroPlanService.getPlan(novelId).catch(() => null),
  ]);

  if (!rawNovel) {
    throw new Error("小说不存在。");
  }

  const novel: VolumeGenerationNovel = {
    ...rawNovel,
    completionProfile: buildDirectorCompletionProfile(rawNovel.estimatedChapterCount ?? 80),
    storyModePromptBlock: buildStoryModePromptBlock({
      primary: rawNovel.primaryStoryMode ? normalizeStoryModeOutput(rawNovel.primaryStoryMode) : null,
      secondary: rawNovel.secondaryStoryMode ? normalizeStoryModeOutput(rawNovel.secondaryStoryMode) : null,
    }),
  };

  return {
    novel,
    storyMacroPlan,
  };
}

function getLoadContextPhaseLabel(scope: VolumeGenerationScope): string {
  switch (scope) {
    case "chapter_list":
      return "正在整理拆章上下文";
    case "beat_sheet":
      return "正在整理节奏板上下文";
    case "skeleton":
      return "正在整理卷骨架上下文";
    case "strategy":
      return "正在整理卷战略上下文";
    case "rebalance":
      return "正在整理相邻卷衔接上下文";
    default:
      return "正在整理卷规划上下文";
  }
}

export async function generateVolumePlanDocument(params: {
  novelId: string;
  workspace: VolumeWorkspace;
  options?: VolumeGenerateOptions;
  storyMacroPlanService: Pick<StoryMacroPlanService, "getPlan">;
}): Promise<VolumePlanDocument> {
  const { novelId, workspace, options = {}, storyMacroPlanService } = params;
  const scope = normalizeScope(options.scope);
  const baseDocument = buildVolumeWorkspaceDocument({
    novelId,
    volumes: options.draftVolumes
      ? normalizeVolumeDraftContextInput(novelId, options.draftVolumes)
      : workspace.volumes,
    strategyPlan: workspace.strategyPlan,
    critiqueReport: workspace.critiqueReport,
    beatSheets: workspace.beatSheets,
    rebalanceDecisions: workspace.rebalanceDecisions,
    source: workspace.source,
    activeVersionId: workspace.activeVersionId,
  });
  assertScopeReadiness(baseDocument, scope, options.targetVolumeId);
  await notifyVolumeGenerationPhase({
    novelId,
    scope,
    phase: "load_context",
    label: getLoadContextPhaseLabel(scope),
    options,
  });
  const { novel, storyMacroPlan } = await loadGenerationContext({
    novelId,
    workspace,
    storyMacroPlanService,
  });
  const scopeParams = {
    document: baseDocument,
    novel,
    workspace: {
      ...workspace,
      ...baseDocument,
    },
    storyMacroPlan,
    options,
    notifyVolumeGenerationPhase,
  };

  if (scope === "strategy") return generateStrategy(scopeParams);
  if (scope === "strategy_critique") return generateStrategyCritique(scopeParams);
  if (scope === "skeleton") return generateSkeleton(scopeParams);
  if (scope === "beat_sheet") return generateBeatSheet(scopeParams);
  if (scope === "chapter_list") return generateChapterList(scopeParams);
  if (scope === "rebalance") return generateRebalance(scopeParams);
  return generateChapterDetail(scopeParams);
}
