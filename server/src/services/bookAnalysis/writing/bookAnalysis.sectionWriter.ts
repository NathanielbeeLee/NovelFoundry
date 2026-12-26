import type { BookAnalysisSectionKey } from "@novelfoundry/shared/types/bookAnalysis";
import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import { runStructuredPrompt } from "../../../prompting/core/promptRunner";
import {
  bookAnalysisOptimizedDraftPrompt,
  bookAnalysisSectionPrompt,
} from "../../../prompting/prompts/bookAnalysis/bookAnalysis.prompts";
import type { LlmTokenUsageSnapshot } from "../../../llm/usageTracking";
import { SECTION_PROMPTS } from "../shared/bookAnalysis.constants";
import type { BookAnalysisOverviewContext, SectionGenerationResult, SourceNote } from "../shared/bookAnalysis.types";
import {
  getSectionTitle,
  normalizeBookAnalysisEvidence,
  normalizeBookAnalysisStructuredDataWithWarnings,
  normalizeMaxTokens,
  normalizeTemperature,
  renderNotesForPrompt,
} from "../shared/bookAnalysis.utils";
import { selectSectionNotesWithTreeEvidence } from "../tree/recursiveNoteRollup";

export interface GenerateBookAnalysisSectionOptions {
  overviewContext?: BookAnalysisOverviewContext | null;
  userFocusInstruction?: string | null;
  sectionFocusInstruction?: string | null;
  openingNotes?: SourceNote[];
  leafNotes?: SourceNote[];
  coversOpeningChapters?: boolean;
  onLlmReturned?: (usage: LlmTokenUsageSnapshot | null) => Promise<void> | void;
}

export function estimateBookAnalysisSectionPromptChars(
  sectionKey: BookAnalysisSectionKey,
  notes: SourceNote[],
  provider: LLMProvider,
  model?: string,
  options: GenerateBookAnalysisSectionOptions = {},
): number {
  const prompt = SECTION_PROMPTS[sectionKey] ?? "";
  let notesChars = 0;
  try {
    const selectedNotes = selectSectionNotesWithTreeEvidence({
      sectionKey,
      topNotes: notes,
      openingNotes: options.openingNotes,
      leafNotes: options.leafNotes,
      coversOpeningChapters: options.coversOpeningChapters,
      provider,
      model,
    });
    notesChars = renderNotesForPrompt(selectedNotes, sectionKey).length;
  } catch {
    notesChars = notes.reduce((sum, item) => sum + JSON.stringify(item ?? "").length, 0);
  }
  const overviewContextText = sectionKey === "overview" || !options.overviewContext
    ? ""
    : renderOverviewContextForPrompt(options.overviewContext);
  return (
    prompt.length
    + notesChars
    + overviewContextText.length
    + (options.userFocusInstruction?.length ?? 0)
    + (options.sectionFocusInstruction?.length ?? 0)
    + 1_200
  );
}

export class BookAnalysisSectionWriter {
  async generateSection(
    sectionKey: BookAnalysisSectionKey,
    notes: SourceNote[],
    provider: LLMProvider,
    model?: string,
    temperature?: number,
    maxTokens?: number,
    options: GenerateBookAnalysisSectionOptions = {},
  ): Promise<SectionGenerationResult> {
    const prompt = SECTION_PROMPTS[sectionKey];
    const selectedNotes = selectSectionNotesWithTreeEvidence({
      sectionKey,
      topNotes: notes,
      openingNotes: options.openingNotes,
      leafNotes: options.leafNotes,
      coversOpeningChapters: options.coversOpeningChapters,
      provider,
      model,
    });
    const notesText = renderNotesForPrompt(selectedNotes, sectionKey);
    const overviewContextText = sectionKey === "overview" || !options.overviewContext
      ? ""
      : renderOverviewContextForPrompt(options.overviewContext);

    const result = await runStructuredPrompt({
      asset: bookAnalysisSectionPrompt,
      promptInput: {
        sectionKey,
        sectionTitle: getSectionTitle(sectionKey),
        promptFocus: prompt,
        overviewContextText,
        userFocusInstructionText: normalizeInstructionForPrompt(options.userFocusInstruction),
        sectionFocusInstructionText: normalizeInstructionForPrompt(options.sectionFocusInstruction),
        notesText,
      },
      options: {
        provider,
        model,
        temperature: normalizeTemperature(temperature),
        maxTokens: normalizeMaxTokens(maxTokens),
      },
    });

    // Report raw provider usage immediately once the LLM call returns (BEFORE
    // output validation) so empty/invalid outputs are still billed conservatively.
    const rawUsage = result.meta?.tokenUsage && result.meta.tokenUsage.totalTokens > 0
      ? result.meta.tokenUsage
      : null;
    await options.onLlmReturned?.(rawUsage);

    const parsed = result.output as Record<string, unknown>;
    const markdown = typeof parsed?.markdown === "string" ? parsed.markdown.trim() : "";
    if (!markdown) {
      throw new Error(`Book analysis section "${sectionKey}" returned empty markdown.`);
    }

    const normalizedStructuredData =
      parsed.structuredData && typeof parsed.structuredData === "object"
        ? normalizeBookAnalysisStructuredDataWithWarnings(sectionKey, parsed.structuredData as Record<string, unknown>)
        : normalizeBookAnalysisStructuredDataWithWarnings(sectionKey, null);
    const evidence = normalizeBookAnalysisEvidence(
      sectionKey,
      parsed.evidence,
      normalizedStructuredData.structuredData,
    );
    return {
      markdown,
      structuredData: normalizedStructuredData.structuredData,
      normalizationWarnings: normalizedStructuredData.normalizationWarnings,
      evidence,
      tokenUsage: rawUsage,
    };
  }

  async generateOptimizedDraft(input: {
    sectionKey: BookAnalysisSectionKey;
    currentDraft: string;
    instruction: string;
    notes: SourceNote[];
    openingNotes?: SourceNote[];
    leafNotes?: SourceNote[];
    coversOpeningChapters?: boolean;
    provider: LLMProvider;
    model?: string;
    temperature?: number;
    maxTokens?: number;
    onUsage?: (usage: LlmTokenUsageSnapshot | null) => Promise<void> | void;
  }): Promise<string> {
    const selectedNotes = selectSectionNotesWithTreeEvidence({
      sectionKey: input.sectionKey,
      topNotes: input.notes,
      openingNotes: input.openingNotes,
      leafNotes: input.leafNotes,
      coversOpeningChapters: input.coversOpeningChapters,
      provider: input.provider,
      model: input.model,
    });
    const notesText = renderNotesForPrompt(selectedNotes, input.sectionKey);
    const result = await runStructuredPrompt({
      asset: bookAnalysisOptimizedDraftPrompt,
      promptInput: {
        sectionKey: input.sectionKey,
        sectionTitle: getSectionTitle(input.sectionKey),
        instruction: input.instruction,
        currentDraft: input.currentDraft,
        notesText,
      },
      options: {
        provider: input.provider,
        model: input.model,
        temperature: normalizeTemperature(input.temperature),
        maxTokens: normalizeMaxTokens(input.maxTokens),
      },
    });
    const rawUsage = result.meta?.tokenUsage && result.meta.tokenUsage.totalTokens > 0
      ? result.meta.tokenUsage
      : null;
    await input.onUsage?.(rawUsage);

    const parsed = result.output as Record<string, unknown>;
    const optimizedDraft = typeof parsed?.optimizedDraft === "string" ? parsed.optimizedDraft.trim() : "";
    if (!optimizedDraft) {
      throw new Error(`Section "${input.sectionKey}" optimization returned empty draft.`);
    }
    return optimizedDraft;
  }
}

function normalizeInstructionForPrompt(value: string | null | undefined): string {
  return value?.trim() || "";
}

function renderOverviewContextForPrompt(context: BookAnalysisOverviewContext): string {
  const lines = [
    context.markdownSummary ? `总览摘要：${context.markdownSummary}` : "",
    context.oneLinePositioning ? `一句话定位：${context.oneLinePositioning}` : "",
    context.genreTags.length > 0 ? `题材标签：${context.genreTags.join("、")}` : "",
    context.sellingPointTags.length > 0 ? `卖点标签：${context.sellingPointTags.join("、")}` : "",
    context.targetReaders.length > 0 ? `目标读者：${context.targetReaders.join("、")}` : "",
    context.strengths.length > 0 ? `整体优势：${context.strengths.join("、")}` : "",
    context.weaknesses.length > 0 ? `整体短板：${context.weaknesses.join("、")}` : "",
  ].filter(Boolean);

  return lines.length > 0
    ? ["## 整本定位（来自总览小节）", ...lines].join("\n")
    : "";
}
