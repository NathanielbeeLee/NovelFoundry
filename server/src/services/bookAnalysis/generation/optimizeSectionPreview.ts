import type { BookAnalysisSectionKey } from "@novelfoundry/shared/types/bookAnalysis";
import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import type { LlmTokenUsageSnapshot } from "../../../llm/usageTracking";
import { prisma } from "../../../db/prisma";
import { AppError } from "../../../middleware/errorHandler";
import {
  BookAnalysisBudgetGuard,
  estimateBookAnalysisCallTokens,
} from "../caching/bookAnalysis.budget";
import type { BookAnalysisSourceCacheService } from "../caching/bookAnalysis.cache";
import type { BookAnalysisSectionWriter } from "../writing/bookAnalysis.sectionWriter";
import {
  normalizeMaxTokens,
  normalizeTemperature,
} from "../shared/bookAnalysis.utils";
import { buildBookAnalysisSourceScope } from "./sourceScope";

export async function optimizeSectionPreview(
  deps: {
    sourceCacheService: BookAnalysisSourceCacheService;
    sectionWriter: BookAnalysisSectionWriter;
  },
  input: {
    analysisId: string;
    sectionKey: BookAnalysisSectionKey;
    currentDraft: string;
    instruction: string;
  },
): Promise<string> {
  const section = await prisma.bookAnalysisSection.findFirst({
    where: {
      analysisId: input.analysisId,
      sectionKey: input.sectionKey,
    },
    include: {
      analysis: {
        include: {
          documentVersion: true,
        },
      },
    },
  });
  if (!section) {
    throw new AppError("Book analysis section not found.", 404);
  }
  if (section.analysis.status === "archived") {
    throw new AppError("Archived book analysis cannot be optimized.", 400);
  }
  if (section.frozen) {
    throw new AppError("Frozen sections cannot be optimized until unfrozen.", 400);
  }
  const provider = (section.analysis.provider as LLMProvider | null) ?? "deepseek";
  const model = section.analysis.model ?? undefined;
  const temperature = normalizeTemperature(section.analysis.temperature);
  const maxTokens = normalizeMaxTokens(section.analysis.maxTokens);
  const sourceScope = buildBookAnalysisSourceScope(section.analysis);
  const budgetGuard = new BookAnalysisBudgetGuard(input.analysisId);
  const notes = await deps.sourceCacheService.getOrBuildSourceNotes({
    analysisId: input.analysisId,
    documentVersionId: section.analysis.documentVersionId,
    content: sourceScope.content,
    provider,
    model,
    temperature,
    sectionMaxTokens: maxTokens,
    sourceScopeKey: sourceScope.sourceScopeKey,
    startChapterIndex: sourceScope.startChapterIndex,
    endChapterIndex: sourceScope.endChapterIndex,
    budgetGuard,
  });
  const baseDraft =
    input.currentDraft.trim() || section.editedContent?.trim() || section.aiContent?.trim() || "";
  const estimatedTokens = estimateBookAnalysisCallTokens(
    baseDraft.length + input.instruction.length + 2_000,
    maxTokens,
  );
  const reservedTokens = await budgetGuard.reserveBeforeSection(estimatedTokens);
  let capturedUsage: LlmTokenUsageSnapshot | null = null;
  try {
    const optimized = await deps.sectionWriter.generateOptimizedDraft({
      sectionKey: input.sectionKey,
      currentDraft: baseDraft,
      instruction: input.instruction,
      notes: notes.notes,
      openingNotes: notes.openingNotes,
      leafNotes: notes.leafNotes,
      coversOpeningChapters: notes.coversOpeningChapters,
      provider,
      model,
      temperature,
      maxTokens,
      onUsage: (usage) => {
        capturedUsage = usage;
      },
    });
    await budgetGuard.onSectionFinished(capturedUsage, reservedTokens, estimatedTokens);
    return optimized.trim() || baseDraft;
  } catch (error) {
    budgetGuard.releaseReservation(reservedTokens);
    throw error;
  }
}
