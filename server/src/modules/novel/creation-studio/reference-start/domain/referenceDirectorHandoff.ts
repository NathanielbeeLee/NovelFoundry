import type {
  CreationDirection,
  ReferenceCraftBlueprint,
} from "@novelfoundry/shared/types/creationStudio";
import { formatSanitizedCraftBlueprintGuidance } from "./referenceCraftGuard";

/** Explicit allowlist: never copy a reference request, source or task envelope into production. */
export function buildOriginalDirectorContext(
  idea: string,
  direction: CreationDirection,
  craftBlueprint?: ReferenceCraftBlueprint | null,
) {
  const guidance = formatSanitizedCraftBlueprintGuidance(craftBlueprint);
  const descriptionParts = direction.referenceDesign
    ? [direction.premise, `原创世界：${direction.referenceDesign.worldPremise}`, `开篇：${direction.referenceDesign.openingHook}`]
    : [direction.premise];
  if (guidance.rhythmGuidance) {
    descriptionParts.push(`参考节奏技法：${guidance.rhythmGuidance}`);
  }
  const first30Parts = [
    direction.referenceDesign?.firstStagePromise,
    guidance.openingGuidance ? `开篇节奏基准：${guidance.openingGuidance}` : undefined,
  ].filter(Boolean);

  return {
    idea,
    title: direction.title,
    description: descriptionParts.join("\n"),
    first30ChapterPromise: first30Parts.length > 0 ? first30Parts.join("\n") : undefined,
    bookSellingPoint: direction.coreExperience,
    styleTone: direction.styleKeywords.join("、"),
  };
}
