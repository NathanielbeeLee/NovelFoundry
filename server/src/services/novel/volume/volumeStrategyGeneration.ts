import type {
  VolumeCountGuidance,
  VolumeGenerationScope,
  VolumePlanDocument,
} from "@novelfoundry/shared/types/novel";
import {
  MAX_VOLUME_COUNT,
  buildVolumeCountGuidance,
} from "@novelfoundry/shared/types/volumePlanning";
import { runStructuredPrompt } from "../../../prompting/core/promptRunner";
import { resolveVolumeStrategyOutputBudget } from "../../../prompting/prompts/novel/promptBudgetProfiles";
import {
  buildVolumeSkeletonContextBlocks,
  buildVolumeStrategyContextBlocks,
  buildVolumeStrategyCritiqueContextBlocks,
} from "../../../prompting/prompts/novel/volume/contextBlocks";
import { createVolumeSkeletonPrompt } from "../../../prompting/prompts/novel/volume/skeleton.prompts";
import {
  createVolumeStrategyPrompt,
  volumeStrategyCritiquePrompt,
} from "../../../prompting/prompts/novel/volume/strategy.prompts";
import type { StoryMacroPlanService } from "../storyMacro/StoryMacroPlanService";
import {
  deriveChapterBudget,
  mergeCritiqueReport,
  mergeSkeleton,
  mergeStrategyPlan,
} from "./volumeGenerationHelpers";
import type {
  VolumeGenerateOptions,
  VolumeGenerationNovel,
  VolumeGenerationPhase,
  VolumeWorkspace,
} from "./volumeModels";

export type VolumeStoryMacroPlanResult = Awaited<ReturnType<StoryMacroPlanService["getPlan"]>> | null;

export type NotifyVolumeGenerationPhase = (input: {
  novelId: string;
  scope: VolumeGenerationScope;
  phase: VolumeGenerationPhase;
  label: string;
  options: VolumeGenerateOptions;
}) => Promise<void>;

export interface VolumeScopeGenerationParams {
  document: VolumePlanDocument;
  novel: VolumeGenerationNovel;
  workspace: VolumeWorkspace;
  storyMacroPlan: VolumeStoryMacroPlanResult;
  options: VolumeGenerateOptions;
  notifyVolumeGenerationPhase: NotifyVolumeGenerationPhase;
}

export function resolveFixedRecommendedVolumeCount(
  guidance: Pick<VolumeCountGuidance, "userPreferredVolumeCount" | "respectedExistingVolumeCount">,
): number | null {
  return guidance.userPreferredVolumeCount
    ?? guidance.respectedExistingVolumeCount
    ?? null;
}

export async function generateStrategy(params: VolumeScopeGenerationParams): Promise<VolumePlanDocument> {
  const { document, novel, workspace, storyMacroPlan, options, notifyVolumeGenerationPhase } = params;
  const chapterBudget = deriveChapterBudget({ novel, workspace, options });
  const volumeCountGuidance = buildVolumeCountGuidance({
    chapterBudget,
    existingVolumeCount: workspace.volumes.length,
    respectExistingVolumeCount: options.respectExistingVolumeCount,
    userPreferredVolumeCount: options.userPreferredVolumeCount,
    maxVolumeCount: MAX_VOLUME_COUNT,
  });
  const fixedRecommendedVolumeCount = resolveFixedRecommendedVolumeCount(volumeCountGuidance);
  const expectedVolumeCount = fixedRecommendedVolumeCount ?? volumeCountGuidance.decisionVolumeCountRange.max;
  await notifyVolumeGenerationPhase({
    novelId: document.novelId,
    scope: "strategy",
    phase: "prompt",
    label: "正在生成卷战略",
    options,
  });
  const generated = await runStructuredPrompt({
    asset: createVolumeStrategyPrompt({
      maxVolumeCount: MAX_VOLUME_COUNT,
      allowedVolumeCountRange: volumeCountGuidance.allowedVolumeCountRange,
      decisionVolumeCountRange: volumeCountGuidance.decisionVolumeCountRange,
      fixedRecommendedVolumeCount,
      hardPlannedVolumeRange: volumeCountGuidance.hardPlannedVolumeRange,
    }),
    promptInput: {
      novel,
      workspace,
      storyMacroPlan,
      guidance: options.guidance,
      volumeCountGuidance,
    },
    contextBlocks: buildVolumeStrategyContextBlocks({
      novel,
      workspace,
      storyMacroPlan,
      guidance: options.guidance,
      volumeCountGuidance,
    }),
    options: {
      provider: options.provider,
      model: options.model,
      temperature: options.temperature ?? 0.3,
      maxTokens: resolveVolumeStrategyOutputBudget(expectedVolumeCount),
      novelId: document.novelId,
      taskId: options.taskId,
      stage: "volume_strategy",
      itemKey: "volume_strategy",
      scope: "strategy",
      entrypoint: options.entrypoint,
      signal: options.signal,
    },
  });
  return mergeStrategyPlan(document, generated.output);
}

export async function generateStrategyCritique(params: VolumeScopeGenerationParams): Promise<VolumePlanDocument> {
  const { document, novel, workspace, storyMacroPlan, options, notifyVolumeGenerationPhase } = params;
  if (!document.strategyPlan) {
    throw new Error("请先生成卷战略建议。");
  }
  await notifyVolumeGenerationPhase({
    novelId: document.novelId,
    scope: "strategy_critique",
    phase: "prompt",
    label: "正在评估卷战略",
    options,
  });
  const generated = await runStructuredPrompt({
    asset: volumeStrategyCritiquePrompt,
    promptInput: {
      novel,
      workspace,
      storyMacroPlan,
      strategyPlan: document.strategyPlan,
      guidance: options.guidance,
    },
    contextBlocks: buildVolumeStrategyCritiqueContextBlocks({
      novel,
      workspace,
      storyMacroPlan,
      strategyPlan: document.strategyPlan,
      guidance: options.guidance,
    }),
    options: {
      provider: options.provider,
      model: options.model,
      temperature: options.temperature ?? 0.2,
      novelId: document.novelId,
      taskId: options.taskId,
      stage: "volume_strategy",
      itemKey: "volume_strategy",
      scope: "strategy_critique",
      entrypoint: options.entrypoint,
      signal: options.signal,
    },
  });
  return mergeCritiqueReport(document, generated.output);
}

export async function generateSkeleton(params: VolumeScopeGenerationParams): Promise<VolumePlanDocument> {
  const { document, novel, workspace, storyMacroPlan, options, notifyVolumeGenerationPhase } = params;
  if (!document.strategyPlan) {
    throw new Error("请先生成卷战略建议。");
  }
  if (document.critiqueReport?.overallRisk === "high") {
    throw new Error("当前卷战略审查为高风险，请先重新生成或修订卷战略，再生成卷骨架。");
  }
  const chapterBudget = deriveChapterBudget({ novel, workspace, options });
  const volumeCountGuidance = buildVolumeCountGuidance({
    chapterBudget,
    existingVolumeCount: workspace.volumes.length,
    respectExistingVolumeCount: options.respectExistingVolumeCount,
    userPreferredVolumeCount: options.userPreferredVolumeCount,
    maxVolumeCount: MAX_VOLUME_COUNT,
  });
  const targetVolumeCount = Math.max(1, Math.round(
    options.skeletonVolumeCount ?? document.strategyPlan.recommendedVolumeCount,
  ));
  await notifyVolumeGenerationPhase({
    novelId: document.novelId,
    scope: "skeleton",
    phase: "prompt",
    label: "正在生成卷骨架",
    options,
  });
  const generated = await runStructuredPrompt({
    asset: createVolumeSkeletonPrompt(targetVolumeCount),
    promptInput: {
      novel,
      workspace,
      storyMacroPlan,
      strategyPlan: document.strategyPlan,
      guidance: options.guidance,
      volumeCountGuidance,
      chapterBudget,
    },
    contextBlocks: buildVolumeSkeletonContextBlocks({
      novel,
      workspace,
      storyMacroPlan,
      strategyPlan: document.strategyPlan,
      guidance: options.guidance,
      volumeCountGuidance,
      chapterBudget,
    }),
    options: {
      provider: options.provider,
      model: options.model,
      temperature: options.temperature ?? 0.35,
      maxTokens: Math.min(6_000, 800 + targetVolumeCount * 520),
      novelId: document.novelId,
      taskId: options.taskId,
      stage: "volume_strategy",
      itemKey: "volume_skeleton",
      scope: "skeleton",
      entrypoint: options.entrypoint,
      signal: options.signal,
    },
  });
  return mergeSkeleton(document, generated.output.volumes);
}
