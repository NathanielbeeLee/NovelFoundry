import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import { prisma } from "../../../../db/prisma";
import { runStructuredPrompt } from "../../../../prompting/core/promptRunner";
import { novelThemeWorldGenerationPrompt } from "../../../../prompting/prompts/world/world.prompts";
import {
  applyStructuredWorldToLegacyFields,
  buildWorldBindingSupport,
  normalizeWorldStructuredData,
  WORLD_STRUCTURE_SCHEMA_VERSION,
} from "../../../world/worldStructure";
import { parseCommercialTags } from "../novelWorldProjection";
import type { NovelWorldInstanceRepository } from "../infrastructure/NovelWorldInstanceRepository";

export interface GenerateNovelWorldFromThemeInput {
  novelId: string;
  /**
   * Kept for request compatibility. A world generated inside a novel is
   * always created in the world library and bound back to the novel.
   */
  saveToLibrary?: boolean;
  provider?: LLMProvider;
  model?: string;
  temperature?: number;
  storyMacroContext?: string;
  bookContractContext?: string;
  openingOnly?: boolean;
}

export async function generateNovelWorldFromTheme(
  repository: NovelWorldInstanceRepository,
  input: GenerateNovelWorldFromThemeInput,
): Promise<void> {
  const novel = await prisma.novel.findUnique({
    where: { id: input.novelId },
    select: {
      id: true,
      title: true,
      description: true,
      targetAudience: true,
      bookSellingPoint: true,
      first30ChapterPromise: true,
      commercialTagsJson: true,
      genre: { select: { name: true } },
      primaryStoryMode: { select: { name: true } },
      secondaryStoryMode: { select: { name: true } },
    },
  });
  if (!novel) {
    throw new Error("小说不存在。");
  }

  const result = await runStructuredPrompt({
    asset: novelThemeWorldGenerationPrompt,
    promptInput: {
      novelTitle: novel.title,
      description: novel.description ?? "",
      targetAudience: novel.targetAudience ?? "",
      bookSellingPoint: novel.bookSellingPoint ?? "",
      first30ChapterPromise: novel.first30ChapterPromise ?? "",
      commercialTags: parseCommercialTags(novel.commercialTagsJson),
      genreName: novel.genre?.name ?? "",
      primaryStoryModeName: novel.primaryStoryMode?.name ?? "",
      secondaryStoryModeName: novel.secondaryStoryMode?.name ?? "",
      storyMacroContext: input.storyMacroContext,
      bookContractContext: input.bookContractContext,
      openingOnly: input.openingOnly,
    },
    options: {
      novelId: input.novelId,
      provider: input.provider ?? "deepseek",
      model: input.model,
      temperature: input.temperature ?? 0.5,
      entrypoint: "novel-world-generate",
    },
  });

  const structuredData = normalizeWorldStructuredData(result.output.structuredData);
  structuredData.metadata = {
    ...structuredData.metadata,
    schemaVersion: WORLD_STRUCTURE_SCHEMA_VERSION,
    seededFrom: "novel-theme",
    lastGeneratedAt: new Date().toISOString(),
  };
  const bindingSupport = buildWorldBindingSupport(structuredData);
  const title = result.output.title.trim() || `${novel.title}世界`;
  const coverSummary = result.output.coverSummary.trim() || structuredData.profile.summary || null;
  const worldType = result.output.worldType.trim() || structuredData.profile.identity || "custom";
  const structuredFields = applyStructuredWorldToLegacyFields(structuredData, {
    id: "",
    name: title,
    worldType,
    description: coverSummary,
    overviewSummary: coverSummary,
    axioms: null,
    background: null,
    geography: null,
    cultures: null,
    magicSystem: null,
    politics: null,
    races: null,
    religions: null,
    technology: null,
    conflicts: null,
    history: null,
    economy: null,
    factions: null,
    selectedElements: null,
    structureJson: null,
    bindingSupportJson: null,
    structureSchemaVersion: WORLD_STRUCTURE_SCHEMA_VERSION,
  }, bindingSupport);
  const structuredDataJson = structuredFields.structureJson as string;
  const bindingContractJson = structuredFields.bindingSupportJson as string;
  const generationPolicyJson = JSON.stringify({
    promptId: result.meta.invocation.promptId,
    promptVersion: result.meta.invocation.promptVersion,
    provider: result.meta.provider ?? input.provider ?? "deepseek",
    model: result.meta.model ?? input.model ?? null,
    temperature: input.temperature ?? 0.5,
    saveToLibrary: true,
    generationScope: input.openingOnly ? "opening_slice" : "book_world",
  });
  const generatedFromThemeJson = JSON.stringify({
    novelTitle: novel.title,
    description: novel.description ?? null,
    targetAudience: novel.targetAudience ?? null,
    bookSellingPoint: novel.bookSellingPoint ?? null,
    first30ChapterPromise: novel.first30ChapterPromise ?? null,
    commercialTags: parseCommercialTags(novel.commercialTagsJson),
    genreName: novel.genre?.name ?? null,
    primaryStoryModeName: novel.primaryStoryMode?.name ?? null,
    secondaryStoryModeName: novel.secondaryStoryMode?.name ?? null,
    storyMacroContext: input.storyMacroContext ?? null,
    bookContractContext: input.bookContractContext ?? null,
  });
  const openingStoryInput = [
    novel.description ?? "",
    input.storyMacroContext ?? "",
    input.bookContractContext ?? "",
  ].filter(Boolean).join("\n");

  await repository.persistGeneratedWorld({
    novelId: input.novelId,
    title,
    coverSummary,
    worldType,
    structuredData,
    bindingSupport,
    structuredFields,
    structuredDataJson,
    bindingContractJson,
    generationPolicyJson,
    generatedFromThemeJson,
    openingStoryInput,
  });
}
