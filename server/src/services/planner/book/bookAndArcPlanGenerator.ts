import { prisma } from "../../../db/prisma";
import { buildArcPlanContextBlocks, buildBookPlanContextBlocks } from "../plannerContextBlocks";
import { buildPlannerStoryModeBlock } from "../plannerContextHelpers";
import { invokePlannerLLM, type PlannerLlmOptions } from "../plannerLlm";
import { persistStoryPlan } from "../plannerPersistence";
import { buildDefaultPlanMetadata, normalizePlanMetadata } from "../plannerPlanMetadata";

export interface PlannerOptions extends PlannerLlmOptions {
  taskStyleProfileId?: string;
}

export const plannerStoryModeSelect = {
  id: true,
  name: true,
  description: true,
  template: true,
  parentId: true,
  profileJson: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type ResolvePlannerStyleEngineSummary = (
  novelId: string,
  chapterId?: string,
  taskStyleProfileId?: string,
) => Promise<string>;

export async function generateBookPlanDocument(
  novelId: string,
  options: PlannerOptions,
  resolveStyleEngineSummary: ResolvePlannerStyleEngineSummary,
) {
  const novel = await prisma.novel.findUnique({
    where: { id: novelId },
    select: {
      title: true,
      description: true,
      targetAudience: true,
      bookSellingPoint: true,
      competingFeel: true,
      first30ChapterPromise: true,
      narrativePov: true,
      pacePreference: true,
      emotionIntensity: true,
      styleTone: true,
      bible: { select: { rawContent: true } },
      genre: { select: { name: true } },
      chapters: { orderBy: { order: "asc" }, select: { title: true, order: true, expectation: true } },
      plotBeats: { orderBy: { chapterOrder: "asc" }, take: 8 },
      primaryStoryMode: { select: plannerStoryModeSelect },
      secondaryStoryMode: { select: plannerStoryModeSelect },
    },
  });
  if (!novel) {
    throw new Error("小说不存在。");
  }
  const storyModeBlock = buildPlannerStoryModeBlock(novel);
  const styleEngine = await resolveStyleEngineSummary(novelId, undefined, options.taskStyleProfileId);
  const contextBlocks = buildBookPlanContextBlocks({
    novelTitle: novel.title,
    description: novel.description,
    genreName: novel.genre?.name ?? null,
    targetAudience: novel.targetAudience,
    bookSellingPoint: novel.bookSellingPoint,
    competingFeel: novel.competingFeel,
    first30ChapterPromise: novel.first30ChapterPromise,
    narrativePov: novel.narrativePov,
    pacePreference: novel.pacePreference,
    emotionIntensity: novel.emotionIntensity,
    styleTone: novel.styleTone,
    bible: novel.bible?.rawContent ?? "无",
    chapterDrafts: novel.chapters.map((item) => `${item.order}.${item.title} ${item.expectation ?? ""}`).join("\n") || "无",
    plotBeats: novel.plotBeats.map((item) => `${item.chapterOrder ?? "-"} ${item.title} ${item.content}`).join("\n") || "无",
    storyModeBlock,
    styleEngine,
  });
  const output = await invokePlannerLLM({
    options,
    scopeLabel: `全书规划：${novel.title}`,
    planLevel: "book",
    contextBlocks,
  });
  const metadata = normalizePlanMetadata("book", output, buildDefaultPlanMetadata("book"));
  return persistStoryPlan({
    novelId,
    level: "book",
    title: output.title || `${novel.title} 全书规划`,
    objective: output.objective || "建立全书目标与主线推进。",
    participants: output.participants ?? [],
    reveals: output.reveals ?? [],
    riskNotes: output.riskNotes ?? [],
    hookTarget: output.hookTarget || null,
    scenes: [],
    planRole: metadata.planRole,
    phaseLabel: metadata.phaseLabel,
    mustAdvance: metadata.mustAdvance,
    mustPreserve: metadata.mustPreserve,
    sourceIssueIds: metadata.sourceIssueIds,
    replannedFromPlanId: metadata.replannedFromPlanId,
  });
}

export async function generateArcPlanDocument(
  novelId: string,
  arcId: string,
  options: PlannerOptions,
  resolveStyleEngineSummary: ResolvePlannerStyleEngineSummary,
) {
  const novel = await prisma.novel.findUnique({
    where: { id: novelId },
    select: {
      title: true,
      description: true,
      targetAudience: true,
      bookSellingPoint: true,
      competingFeel: true,
      first30ChapterPromise: true,
      narrativePov: true,
      pacePreference: true,
      emotionIntensity: true,
      styleTone: true,
      bible: { select: { rawContent: true } },
      genre: { select: { name: true } },
      chapters: { orderBy: { order: "asc" }, select: { title: true, order: true, expectation: true } },
      primaryStoryMode: { select: plannerStoryModeSelect },
      secondaryStoryMode: { select: plannerStoryModeSelect },
    },
  });
  if (!novel) {
    throw new Error("小说不存在。");
  }
  const storyModeBlock = buildPlannerStoryModeBlock(novel);
  const styleEngine = await resolveStyleEngineSummary(novelId, undefined, options.taskStyleProfileId);
  const contextBlocks = buildArcPlanContextBlocks({
    novelTitle: novel.title,
    description: novel.description,
    genreName: novel.genre?.name ?? null,
    targetAudience: novel.targetAudience,
    bookSellingPoint: novel.bookSellingPoint,
    competingFeel: novel.competingFeel,
    first30ChapterPromise: novel.first30ChapterPromise,
    narrativePov: novel.narrativePov,
    pacePreference: novel.pacePreference,
    emotionIntensity: novel.emotionIntensity,
    styleTone: novel.styleTone,
    bible: novel.bible?.rawContent ?? "无",
    chapters: novel.chapters.map((item) => `${item.order}.${item.title} ${item.expectation ?? ""}`).join("\n") || "无",
    storyModeBlock,
    styleEngine,
  });
  const output = await invokePlannerLLM({
    options,
    scopeLabel: `分段规划：${arcId}`,
    planLevel: "arc",
    contextBlocks,
  });
  const metadata = normalizePlanMetadata("arc", output, buildDefaultPlanMetadata("arc"));
  return persistStoryPlan({
    novelId,
    level: "arc",
    externalRef: arcId,
    title: output.title || `Arc ${arcId}`,
    objective: output.objective || `围绕 ${arcId} 推进主线`,
    participants: output.participants ?? [],
    reveals: output.reveals ?? [],
    riskNotes: output.riskNotes ?? [],
    hookTarget: output.hookTarget || null,
    scenes: [],
    planRole: metadata.planRole,
    phaseLabel: metadata.phaseLabel,
    mustAdvance: metadata.mustAdvance,
    mustPreserve: metadata.mustPreserve,
    sourceIssueIds: metadata.sourceIssueIds,
    replannedFromPlanId: metadata.replannedFromPlanId,
  });
}
