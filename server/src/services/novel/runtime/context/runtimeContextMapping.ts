import type { CanonicalStateSnapshot } from "@novelfoundry/shared/types/canonicalState";
import type { GenerationContextPackage } from "@novelfoundry/shared/types/chapterRuntime";
import { buildSyntheticPayoffIssues } from "../../../payoff/payoffLedgerShared";
import { buildStoryModePromptBlock, normalizeStoryModeOutput } from "../../../storyMode/storyModeProfile";
import { parseCharacterProhibitionsJson } from "../../characters/characterHardFacts";
import { characterImportanceRank } from "../../characters/characterImportance";
import { buildSyntheticCharacterResourceIssues } from "./syntheticCharacterResourceIssues";

export function buildProductionFoundationPrompt(novel: {
  genre?: { name?: string | null; description?: string | null; template?: string | null } | null;
  primaryStoryMode?: any;
  secondaryStoryMode?: any;
}): string {
  return [
    novel.genre?.name ? `题材基底：${novel.genre.name}` : "",
    novel.genre?.description ? `题材定位：${novel.genre.description}` : "",
    novel.genre?.template ? `题材使用倾向：${novel.genre.template}` : "",
    buildStoryModePromptBlock({
      primary: novel.primaryStoryMode ? normalizeStoryModeOutput(novel.primaryStoryMode) : null,
      secondary: novel.secondaryStoryMode ? normalizeStoryModeOutput(novel.secondaryStoryMode) : null,
    }),
  ].filter(Boolean).join("\n\n");
}

export function mapRuntimeCharacterRoster(input: {
  novelCharacters: Array<any>;
  canonicalState: CanonicalStateSnapshot;
  hasLaterWrittenChapters: boolean;
}): GenerationContextPackage["characterRoster"] {
  const canonicalCharacterMap = new Map(
    input.canonicalState.characters.map((item) => [item.characterId, item]),
  );
  return input.novelCharacters.map((item) => {
    const canonicalCharacter = canonicalCharacterMap.get(item.id);
    return {
      id: item.id,
      name: item.name,
      role: item.role,
      importanceTier: item.importanceTier as "lead" | "major" | "named" | "extra",
      personality: item.personality ?? null,
      background: item.background ?? null,
      development: item.development ?? null,
      identityLabel: item.identityLabel ?? null,
      factionLabel: item.factionLabel ?? null,
      stanceLabel: item.stanceLabel ?? null,
      powerLevel: item.powerLevel ?? null,
      realm: item.realm ?? null,
      currentLocation: item.currentLocation ?? null,
      availability: item.availability ?? null,
      prohibitions: parseCharacterProhibitionsJson(item.prohibitionsJson),
      currentState: canonicalCharacter?.currentState
        ?? (!input.hasLaterWrittenChapters ? item.currentState : null)
        ?? null,
      currentGoal: canonicalCharacter?.currentGoal
        ?? (!input.hasLaterWrittenChapters ? item.currentGoal : null)
        ?? null,
      appearance: item.appearance ?? null,
      physique: item.physique ?? null,
      attireStyle: item.attireStyle ?? null,
      signatureDetail: item.signatureDetail ?? null,
      voiceTexture: item.voiceTexture ?? null,
      presenceImpression: item.presenceImpression ?? null,
    };
  }).sort((left, right) => characterImportanceRank(left.importanceTier) - characterImportanceRank(right.importanceTier));
}

function parseMindItems(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((item) => String(item).trim()).filter(Boolean).slice(0, 4) : [];
  } catch {
    return [];
  }
}

export function mapRuntimeCharacterMindStates(rows: Array<any>): GenerationContextPackage["characterMindStates"] {
  return rows.map((item) => ({
    characterId: item.characterId,
    currentInterpretation: item.currentInterpretation,
    privateIntent: item.privateIntent,
    activePlan: item.activePlan,
    emotionalStance: item.emotionalStance,
    actionTendency: item.actionTendency,
    decisionTrigger: item.decisionTrigger,
    beliefs: parseMindItems(item.beliefsJson),
    misbeliefs: parseMindItems(item.misbeliefsJson),
    evidence: parseMindItems(item.evidenceJson),
    confidence: item.confidence,
    sourceChapterId: item.sourceChapterId,
    sourceChapterOrder: item.sourceChapter?.order ?? null,
  }));
}

export function mapRuntimeOpenAuditIssues(input: {
  openAuditIssues: Array<any>;
  payoffLedgerItems: Array<any>;
  characterResourceContext: GenerationContextPackage["characterResourceContext"];
  novelId: string;
  chapterId: string;
  chapterOrder: number;
}): GenerationContextPackage["openAuditIssues"] {
  return input.openAuditIssues.map((item) => ({
    id: item.id,
    reportId: item.reportId,
    auditType: item.auditType as GenerationContextPackage["openAuditIssues"][number]["auditType"],
    severity: item.severity as GenerationContextPackage["openAuditIssues"][number]["severity"],
    code: item.code,
    description: item.description,
    evidence: item.evidence,
    fixSuggestion: item.fixSuggestion,
    status: item.status as GenerationContextPackage["openAuditIssues"][number]["status"],
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
  })).concat(
    buildSyntheticPayoffIssues(input.payoffLedgerItems, input.chapterOrder).map((issue) => ({
      id: `payoff-ledger:${issue.ledgerKey}:${issue.code}`,
      reportId: `payoff-ledger:${input.novelId}:${input.chapterId}`,
      auditType: "plot" as const,
      severity: issue.severity,
      code: issue.code,
      description: issue.description,
      evidence: issue.evidence,
      fixSuggestion: issue.fixSuggestion,
      status: "open" as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })),
    buildSyntheticCharacterResourceIssues(input.characterResourceContext, {
      novelId: input.novelId,
      chapterId: input.chapterId,
    }),
  );
}
