import type { ChapterRuntimePackage } from "@novelfoundry/shared/types/chapterRuntime";
import type { ContentProvenance } from "@novelfoundry/shared/types/canonicalState";
import type { ReviewIssue } from "@novelfoundry/shared/types/novel";
import { resolveQualityScoreState } from "@novelfoundry/shared/types/chapterRuntime/qualitySchemas";
import { createLlmRequestBudget, withLlmRequestBudget } from "../../../llm/requestBudget";
import {
  buildQualityDebtAttribution,
  detectStyleReferenceLeakageIssues,
  extractIssueCodes,
  isQualityPass,
  toAcceptanceDirectiveIssues,
  toReviewIssues,
} from "./pipeline/domain/chapterPipelineAssessment";
import type {
  FinalizedRuntimeResult,
  PipelineRecoverableRepairFailure,
  PipelineRuntimeHooks,
  PipelineRuntimeInput,
  PipelineRuntimeResult,
  QualityDebtAttribution,
  RunPipelineChapterDeps,
} from "./pipeline/domain/chapterPipelineTypes";
import {
  generateNonEmptyDraftFromWriter,
  repairDraftContent,
  syncFinalRetainedChapterArtifacts,
} from "./pipeline/application/chapterPipelineSteps";

export type {
  AssembledRuntimeChapter,
  FinalizedRuntimeResult,
  PipelineEmptyContentEvent,
  PipelineRecoverableRepairFailure,
  PipelineRuntimeHooks,
  PipelineRuntimeInput,
  PipelineRuntimeResult,
  QualityDebtAttribution,
  RunPipelineChapterDeps,
} from "./pipeline/domain/chapterPipelineTypes";

export async function runPipelineChapterWithRuntime(
  deps: RunPipelineChapterDeps,
  novelId: string,
  chapterId: string,
  options: PipelineRuntimeInput = {},
  hooks: PipelineRuntimeHooks = {},
): Promise<PipelineRuntimeResult> {
  const {
    maxRetries = 1,
    autoReview = true,
    autoRepair = true,
    qualityThreshold = 75,
    repairMode = "light_repair",
    batchPolishInstruction = "",
    artifactSyncMode = "adaptive",
    ...requestInput
  } = options;
  const effectiveMaxRetries = Math.max(0, Math.min(maxRetries, 1));
  const repairAttemptsAllowed = autoRepair && repairMode !== "detect_only" ? effectiveMaxRetries : 0;
  const request = deps.validateRequest(requestInput);
  // The object survives the local repair/recheck, while only acceptance and
  // repair calls enter its scope. Writer, timeline and artifacts keep theirs.
  const qualityRequestBudget = createLlmRequestBudget({ label: "chapter.quality", maxRequests: 8 });
  await deps.ensureNovelCharacters(novelId, "run chapter pipeline");

  const assembled = await deps.assemble(novelId, chapterId, request);
  let content = assembled.chapter.content?.trim() ? assembled.chapter.content : "";
  let expectedSavedContent: string | null | undefined = assembled.chapter.content;
  let retryCountUsed = 0;
  let latestResult: FinalizedRuntimeResult | null = null;
  let latestIssues: ReviewIssue[] = [];
  let pass = false;
  let latestLengthControl: ChapterRuntimePackage["lengthControl"] | undefined;
  let recoverableRepairFailure: PipelineRecoverableRepairFailure | null = null;
  const normalizedBatchPolishInstruction = batchPolishInstruction.trim().slice(0, 1000);
  let batchPolishInstructionPending = normalizedBatchPolishInstruction.length > 0;

  let firstFailureIssueCodes: string[] = [];
  let firstFailureClassificationCode: string | null = null;
  let firstMissingObligationKinds: string[] = [];
  let secondFailureIssueCodes: string[] = [];

  for (let attempt = 0; attempt <= effectiveMaxRetries; attempt += 1) {
    await hooks.onCheckCancelled?.();
    if (!content.trim()) {
      const generatedDraft = await generateNonEmptyDraftFromWriter({
        deps,
        novelId,
        chapterId,
        request,
        assembled,
        hooks,
      });
      content = generatedDraft.content;
      latestLengthControl = generatedDraft.lengthControl;
      if (!generatedDraft.artifactsAlreadySynced) {
        await deps.saveDraftAndArtifacts(novelId, chapterId, content, "drafted", {
          scheduleBackgroundSync: false,
          artifactSyncMode,
          syncArtifacts: false,
          ...(expectedSavedContent !== undefined ? { expectedContent: expectedSavedContent } : {}),
        });
      }
      expectedSavedContent = content;
    }

    if (!autoReview) {
      if (content.trim()) {
        await deps.finalizeChapterTimeline?.({
          novelId,
          chapterId,
          request,
          contextPackage: assembled.contextPackage,
          content,
        });
      }
      await syncFinalRetainedChapterArtifacts(deps, novelId, chapterId, content, artifactSyncMode, "confirmed");
      await deps.markChapterGenerationState(chapterId, "approved", {
        novelId,
        expectedContent: content,
      });
      return {
        reviewExecuted: false,
        pass: true,
        score: null,
        scoreAvailability: "not_requested",
        scoreReason: "本次未启用章节审校。",
        issues: [],
        runtimePackage: null,
        retryCountUsed,
        finalContent: content,
        recoverableRepairFailure: null,
      };
    }

    await hooks.onStageChange?.("reviewing");
    latestResult = await deps.finalizeChapterContent({
      novelId,
      chapterId,
      request,
      contextPackage: assembled.contextPackage,
      content,
      lengthControl: latestLengthControl,
      runId: null,
      startMs: null,
      qualityRequestBudget,
    });
    latestResult.runtimePackage.audit = {
      ...latestResult.runtimePackage.audit,
      ...resolveQualityScoreState({
        ...latestResult.runtimePackage.audit,
        riskTags: latestResult.runtimePackage.meta?.riskTags,
      }),
    };
    const styleLeakageIssues = detectStyleReferenceLeakageIssues(content, latestResult.runtimePackage);
    latestIssues = [
      ...toReviewIssues(latestResult.runtimePackage),
      ...toAcceptanceDirectiveIssues(latestResult.runtimePackage),
      ...styleLeakageIssues,
    ];
    content = latestResult.finalContent;
    await deps.markChapterGenerationState(chapterId, "reviewed", {
      novelId,
      expectedContent: content,
    });

    const acceptanceStatus = latestResult.runtimePackage.meta?.acceptanceStatus;
    const continuePolicy = latestResult.runtimePackage.meta?.continuePolicy;
    const shouldPauseForAcceptance = continuePolicy === "pause" || acceptanceStatus === "needs_manual_review";
    const shouldRepairFromAcceptance = continuePolicy === "repair_once" || acceptanceStatus === "repairable";
    pass = !shouldPauseForAcceptance
      && !shouldRepairFromAcceptance
      && !latestResult.runtimePackage.audit.hasBlockingIssues
      && latestResult.runtimePackage.timelineCheck?.status !== "failed"
      && isQualityPass(latestResult.runtimePackage.audit.score, qualityThreshold)
      && styleLeakageIssues.length === 0
      && !batchPolishInstructionPending;
    if (pass) {
      break;
    }

    if (attempt === 0) {
      firstFailureIssueCodes = extractIssueCodes(latestResult.runtimePackage);
      firstFailureClassificationCode = latestResult.runtimePackage.failureClassification?.code ?? null;
      firstMissingObligationKinds = (latestResult.runtimePackage.obligationCoverage?.missing ?? [])
        .map((m) => String(m.kind))
        .filter((kind) => kind.trim().length > 0);
    }

    if (
      latestResult.runtimePackage.audit.score === null
      || shouldPauseForAcceptance
      || !autoRepair
      || repairMode === "detect_only"
      || attempt >= effectiveMaxRetries
    ) {
      if (attempt > 0) {
        secondFailureIssueCodes = extractIssueCodes(latestResult.runtimePackage);
      }
      break;
    }

    await hooks.onStageChange?.("repairing");
    const repairRuntimePackage = latestResult.runtimePackage;
    const repairResult = await withLlmRequestBudget(qualityRequestBudget, () => repairDraftContent({
      novelTitle: assembled.novel.title,
      chapterTitle: assembled.chapter.title,
      content,
      issues: latestIssues,
      authorRevisionInstruction: batchPolishInstructionPending ? normalizedBatchPolishInstruction : undefined,
      runtimePackage: repairRuntimePackage,
      options: {
        provider: request.provider,
        model: request.model,
        temperature: request.temperature,
        repairMode,
      },
    }));
    retryCountUsed += 1;
    await hooks.onRetryConsumed?.("quality_repair");
    if (repairResult.recoverableFailure) {
      recoverableRepairFailure = repairResult.recoverableFailure;
      await deps.markChapterNeedsRepair(chapterId);
      break;
    }
    content = repairResult.content;
    batchPolishInstructionPending = false;
    await deps.saveDraftAndArtifacts(novelId, chapterId, content, "repaired", {
      scheduleBackgroundSync: false,
      artifactSyncMode,
      syncArtifacts: false,
      ...(expectedSavedContent !== undefined ? { expectedContent: expectedSavedContent } : {}),
    });
    expectedSavedContent = content;
  }

  if (!latestResult) {
    throw new Error("Pipeline chapter runtime did not produce a result.");
  }

  const contentProvenance: ContentProvenance = pass ? "confirmed" : "debt";
  await syncFinalRetainedChapterArtifacts(
    deps,
    novelId,
    chapterId,
    latestResult.finalContent,
    artifactSyncMode,
    contentProvenance,
  );
  if (pass) {
    await deps.markChapterGenerationState(chapterId, "approved", {
      novelId,
      expectedContent: latestResult.finalContent,
    });
  }

  const qualityDebtAttribution: QualityDebtAttribution | null = !pass
    ? buildQualityDebtAttribution({
      repairAttemptsUsed: retryCountUsed,
      repairAttemptsAllowed,
      firstFailureIssueCodes,
      secondFailureIssueCodes,
      firstFailureClassificationCode,
      firstMissingObligationKinds,
    })
    : null;

  return {
    reviewExecuted: true,
    pass,
    score: latestResult.runtimePackage.audit.score,
    scoreAvailability: latestResult.runtimePackage.audit.scoreAvailability,
    scoreReason: latestResult.runtimePackage.audit.scoreReason,
    issues: latestIssues,
    runtimePackage: latestResult.runtimePackage,
    retryCountUsed,
    finalContent: latestResult.finalContent,
    recoverableRepairFailure,
    qualityDebtAttribution,
  };
}
