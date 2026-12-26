import type { BookAnalysisSectionKey } from "@novelfoundry/shared/types/bookAnalysis";
import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import {
  BookAnalysisBudgetGuard,
  estimateBookAnalysisCallTokens,
} from "../caching/bookAnalysis.budget";
import {
  BookAnalysisSectionWriter,
  estimateBookAnalysisSectionPromptChars,
} from "../writing/bookAnalysis.sectionWriter";
import type {
  BookAnalysisOverviewContext,
  SectionGenerationResult,
  SourceNote,
} from "../shared/bookAnalysis.types";
import { ensureNotCancelled } from "./lifecycle";

export interface GuardedSectionExecutionInput {
  analysisId: string;
  sectionKey: BookAnalysisSectionKey;
  notes: SourceNote[];
  provider: LLMProvider;
  model?: string;
  temperature: number;
  maxTokens?: number;
  overviewContext?: BookAnalysisOverviewContext | null;
  userFocusInstruction?: string | null;
  sectionFocusInstruction?: string | null;
  openingNotes?: SourceNote[];
  leafNotes?: SourceNote[];
  coversOpeningChapters?: boolean;
  budgetGuard: BookAnalysisBudgetGuard;
  sectionWriter: BookAnalysisSectionWriter;
}

export async function executeGuardedBookAnalysisSection(
  input: GuardedSectionExecutionInput,
): Promise<SectionGenerationResult> {
  const writerOptions = {
    overviewContext: input.overviewContext,
    userFocusInstruction: input.userFocusInstruction,
    sectionFocusInstruction: input.sectionFocusInstruction,
    openingNotes: input.openingNotes,
    leafNotes: input.leafNotes,
    coversOpeningChapters: input.coversOpeningChapters,
  };
  const estimatedTokens = estimateBookAnalysisCallTokens(
    estimateBookAnalysisSectionPromptChars(
      input.sectionKey,
      input.notes,
      input.provider,
      input.model,
      writerOptions,
    ),
    input.maxTokens,
  );
  let reservedTokens = await input.budgetGuard.reserveBeforeSection(estimatedTokens);
  let settled = false;

  const settleUsage = async (usage: SectionGenerationResult["tokenUsage"]) => {
    if (settled) {
      return;
    }
    settled = true;
    const toSettle = reservedTokens;
    reservedTokens = 0;
    await input.budgetGuard.onSectionFinished(usage, toSettle, estimatedTokens);
  };

  try {
    const generated = await input.sectionWriter.generateSection(
      input.sectionKey,
      input.notes,
      input.provider,
      input.model,
      input.temperature,
      input.maxTokens,
      {
        ...writerOptions,
        onLlmReturned: settleUsage,
      },
    );
    await settleUsage(generated.tokenUsage);
    if (!generated.markdown || !generated.markdown.trim()) {
      throw new Error(`Section "${input.sectionKey}" generated empty markdown.`);
    }
    await ensureNotCancelled(input.analysisId);
    return generated;
  } catch (error) {
    if (!settled && reservedTokens > 0) {
      const toRelease = reservedTokens;
      reservedTokens = 0;
      await input.budgetGuard.releaseReservation(toRelease);
    }
    throw error;
  }
}
