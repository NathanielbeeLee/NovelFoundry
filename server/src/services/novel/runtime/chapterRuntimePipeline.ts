import type { ChapterRuntimePackage, GenerationContextPackage } from "@novelfoundry/shared/types/chapterRuntime";
import type { ContentProvenance } from "@novelfoundry/shared/types/canonicalState";
import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import type { QualityScore, ReviewIssue } from "@novelfoundry/shared/types/novel";
import type { ChapterRuntimeRequestInput } from "./chapterRuntimeSchema";
import { detectForbiddenStyleEntities } from "../../styleEngine/styleGenerationSanitizer";
import {
  assertChapterContentNotEmpty,
  isChapterEmptyContentError,
  type ChapterEmptyContentError,
} from "./chapterEmptyContentError";
import { runChapterRepairText } from "./repair/chapterRepairRuntime";
import { ChapterPatchRepairFailedError } from "../chapterPatchRepairService";
import { ChapterRepairInvocationFailedError } from "./repair/ChapterRepairFailurePolicy";
import { createLlmRequestBudget, withLlmRequestBudget, type LlmRequestBudget } from "../../../llm/requestBudget";
import { resolveQualityScoreState, type QualityScoreAvailability } from "@novelfoundry/shared/types/chapterRuntime/qualitySchemas";

export interface PipelineRuntimeHooks {
  onCheckCancelled?: () => Promise<void>;
  onStageChange?: (stage: "generating_chapters" | "reviewing" | "repairing") => Promise<void>;
  onEmptyContent?: (event: PipelineEmptyContentEvent) => Promise<void>;
  onRetryConsumed?: (kind: "quality_repair") => Promise<void>;
}

export interface PipelineEmptyContentEvent {
  attempt: number;
  willRetry: boolean;
  error: ChapterEmptyContentError;
  contentLength: number;
  rawContentLength: number;
}

export interface PipelineRuntimeInput extends ChapterRuntimeRequestInput {
  maxRetries?: number;
  autoReview?: boolean;
  autoRepair?: boolean;
  qualityThreshold?: number;
  repairMode?: "detect_only" | "light_repair" | "heavy_repair" | "continuity_only" | "character_only" | "ending_only";
  batchPolishInstruction?: string;
}

/**
 * 质量债务根因归因数据，在章节以 defer_and_continue 结束时收集。
 * 用于 analyze_quality_debt_attribution 工具聚合根因占比。
 */
export interface QualityDebtAttribution {
  /** 本章实际发起的自动修复次数；修复返回可恢复失败也计入。 */
  repairAttemptsUsed: number;
  /** 本次章节执行允许的自动修复次数，当前合同只允许 0 或 1。 */
  repairAttemptsAllowed: number;
  /** 首次验收失败的 issue code 列表（来自 runtimePackage.audit.openIssues） */
  firstFailureIssueCodes: string[];
  /** 二次验收失败的 issue code 列表（修复后再次失败时才有值） */
  secondFailureIssueCodes: string[];
  /** 首次失败的 failureClassification.code（判定根因 D） */
  firstFailureClassificationCode: string | null;
  /** 历史 patch 锚点失配兼容字段；当前运行固定为 false。 */
  patchAnchorFailed: boolean;
  /** 首次与二次的 openIssue codes 完全一致（判定根因 A：义务未传达给修复器） */
  sameObligationRepeated: boolean;
  /** firstFailureClassificationCode === "draft_obligation_unmet" → 义务不可达（判定根因 D） */
  planMisaligned: boolean;
  /** 首次为 length 类 issue、二次为 content 类（判定根因 E：签名漂移） */
  lengthVsContentDrift: boolean;
  /** 首次失败缺失的义务种类（来自 obligationCoverage.missing[].kind） */
  missingObligationKinds: string[];
  degradedProposalRouting?: {
    contentProvenance: "debt";
    routedToPendingReview: true;
    proposalTypes: Array<"character_state_update" | "character_resource_update">;
    fields: Array<"currentState" | "currentGoal" | "characterResource">;
  };
}

export interface PipelineRuntimeResult {
  reviewExecuted: boolean;
  pass: boolean;
  score: QualityScore | null;
  scoreAvailability: QualityScoreAvailability;
  scoreReason: string | null;
  issues: ReviewIssue[];
  runtimePackage: ChapterRuntimePackage | null;
  retryCountUsed: number;
  finalContent?: string;
  recoverableRepairFailure?: PipelineRecoverableRepairFailure | null;
  /** 仅在章节最终未通过时填充，供 defer_and_continue 路径记录根因 */
  qualityDebtAttribution?: QualityDebtAttribution | null;
}

export interface FinalizedRuntimeResult {
  finalContent: string;
  runtimePackage: ChapterRuntimePackage;
}

export interface PipelineRecoverableRepairFailure {
  chapterId: string;
  message: string;
  repairMode: NonNullable<PipelineRuntimeInput["repairMode"]>;
  failureTypes: string[];
  occurredAt: string;
}

export interface AssembledRuntimeChapter {
  novel: { id: string; title: string };
  chapter: { id: string; title: string; order: number; content: string | null; expectation: string | null };
  contextPackage: GenerationContextPackage;
}

interface RunPipelineChapterDeps {
  validateRequest: (input: ChapterRuntimeRequestInput) => ChapterRuntimeRequestInput;
  ensureNovelCharacters: (novelId: string, actionName: string, minCount?: number) => Promise<void>;
  assemble: (novelId: string, chapterId: string, request: ChapterRuntimeRequestInput) => Promise<AssembledRuntimeChapter>;
  generateDraftFromWriter: (input: {
    novelId: string;
    chapterId: string;
    request: ChapterRuntimeRequestInput;
    assembled: AssembledRuntimeChapter;
  }) => Promise<{
    content: string;
    lengthControl?: ChapterRuntimePackage["lengthControl"];
    artifactsAlreadySynced?: boolean;
  }>;
  saveDraftAndArtifacts: (
    novelId: string,
    chapterId: string,
    content: string,
    generationState: "drafted" | "repaired",
    options?: {
      scheduleBackgroundSync?: boolean;
      artifactSyncMode?: PipelineRuntimeInput["artifactSyncMode"];
      syncArtifacts?: boolean;
      expectedContent?: string | null;
    },
  ) => Promise<void>;
  syncFinalChapterArtifacts: (
    novelId: string,
    chapterId: string,
    content: string,
    options?: {
      artifactSyncMode?: PipelineRuntimeInput["artifactSyncMode"];
      contentProvenance?: ContentProvenance;
    },
  ) => Promise<void>;
  finalizeChapterContent: (input: {
    novelId: string;
    chapterId: string;
    request: ChapterRuntimeRequestInput;
    contextPackage: GenerationContextPackage;
    content: string;
    lengthControl?: ChapterRuntimePackage["lengthControl"];
    runId: string | null;
    startMs: number | null;
    qualityRequestBudget?: LlmRequestBudget;
  }) => Promise<FinalizedRuntimeResult>;
  finalizeChapterTimeline?: (input: {
    novelId: string;
    chapterId: string;
    request: ChapterRuntimeRequestInput;
    contextPackage: GenerationContextPackage;
    content: string;
  }) => Promise<void>;
  markChapterGenerationState: (
    chapterId: string,
    generationState: "reviewed" | "approved",
    options?: { novelId?: string; expectedContent?: string | null },
  ) => Promise<void>;
  markChapterNeedsRepair: (chapterId: string) => Promise<void>;
}

const QUALITY_THRESHOLD = { coherence: 80, repetition: 75, engagement: 75 };
// Pipeline execution owns the single automatic retry budget. Keeping the
// writer attempt at zero avoids stacking a hidden empty-content retry on top.
const EMPTY_CONTENT_GENERATION_RETRY_LIMIT = 0;
const NON_PATCHABLE_REVIEW_ISSUE_CODES = new Set(["acceptance_gate_unavailable"]);

const AUDIT_CATEGORY_MAP: Record<"continuity" | "character" | "plot" | "mode_fit", ReviewIssue["category"]> = {
  continuity: "coherence",
  character: "logic",
  plot: "pacing",
  mode_fit: "coherence",
};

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

  // 归因追踪变量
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

    // 收集首次失败的归因信息（只在第一次失败时记录）
    if (attempt === 0) {
      firstFailureIssueCodes = extractIssueCodes(latestResult.runtimePackage);
      firstFailureClassificationCode = latestResult.runtimePackage.failureClassification?.code ?? null;
      firstMissingObligationKinds = (latestResult.runtimePackage.obligationCoverage?.missing ?? [])
        .map((m) => String(m.kind))
        .filter((kind) => kind.trim().length > 0);
    }

    if (latestResult.runtimePackage.audit.score === null || shouldPauseForAcceptance || !autoRepair || repairMode === "detect_only" || attempt >= effectiveMaxRetries) {
      // 若是 attempt >= effectiveMaxRetries，这是第二次失败，记录二次 codes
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

  // 章节未通过时构建归因对象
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

async function generateNonEmptyDraftFromWriter(input: {
  deps: RunPipelineChapterDeps;
  novelId: string;
  chapterId: string;
  request: ChapterRuntimeRequestInput;
  assembled: AssembledRuntimeChapter;
  hooks: PipelineRuntimeHooks;
}): Promise<{
  content: string;
  lengthControl?: ChapterRuntimePackage["lengthControl"];
  artifactsAlreadySynced?: boolean;
}> {
  let emptyAttempt = 0;
  while (true) {
    await input.hooks.onCheckCancelled?.();
    await input.hooks.onStageChange?.("generating_chapters");
    try {
      const generatedDraft = await input.deps.generateDraftFromWriter({
        novelId: input.novelId,
        chapterId: input.chapterId,
        request: input.request,
        assembled: input.assembled,
      });
      const content = assertChapterContentNotEmpty(generatedDraft.content, {
        novelId: input.novelId,
        chapterId: input.chapterId,
        chapterOrder: input.assembled.chapter.order,
        source: "pipeline_chapter_writer",
        attempt: emptyAttempt + 1,
        maxEmptyRetries: EMPTY_CONTENT_GENERATION_RETRY_LIMIT,
      });
      return {
        ...generatedDraft,
        content,
      };
    } catch (error) {
      if (!isChapterEmptyContentError(error)) {
        throw error;
      }
      emptyAttempt += 1;
      const willRetry = emptyAttempt <= EMPTY_CONTENT_GENERATION_RETRY_LIMIT;
      await input.hooks.onEmptyContent?.({
        attempt: emptyAttempt,
        willRetry,
        error,
        contentLength: error.details.trimmedLength,
        rawContentLength: error.details.rawLength,
      });
      if (willRetry) {
        continue;
      }
      throw error;
    }
  }
}

async function syncFinalRetainedChapterArtifacts(
  deps: RunPipelineChapterDeps,
  novelId: string,
  chapterId: string,
  content: string,
  artifactSyncMode: PipelineRuntimeInput["artifactSyncMode"],
  contentProvenance: ContentProvenance,
): Promise<void> {
  if (!content.trim()) {
    return;
  }
  await deps.syncFinalChapterArtifacts(novelId, chapterId, content, {
    artifactSyncMode,
    contentProvenance,
  });
}

function isQualityPass(score: QualityScore | null, qualityThreshold: number): boolean {
  return score !== null && score.coherence >= QUALITY_THRESHOLD.coherence
    && score.repetition >= QUALITY_THRESHOLD.repetition
    && score.engagement >= QUALITY_THRESHOLD.engagement
    && score.overall >= qualityThreshold;
}

function toReviewIssues(runtimePackage: ChapterRuntimePackage): ReviewIssue[] {
  const issues = runtimePackage.audit.openIssues.map((issue) => ({
    severity: issue.severity,
    category: AUDIT_CATEGORY_MAP[issue.auditType],
    evidence: issue.evidence,
    fixSuggestion: issue.fixSuggestion,
  }));
  return issues.length > 0
    ? issues
    : runtimePackage.audit.reports.flatMap((report) => report.issues.map((issue) => ({
      severity: issue.severity,
      category: AUDIT_CATEGORY_MAP[report.auditType],
      evidence: issue.evidence,
      fixSuggestion: issue.fixSuggestion,
    })));
}

function toAcceptanceDirectiveIssues(runtimePackage: ChapterRuntimePackage): ReviewIssue[] {
  const directives = runtimePackage.meta?.repairDirectives ?? [];
  return directives.map((directive) => ({
    severity: directive.mode === "manual" || directive.mode === "rewrite" ? "high" : "medium",
    category: directive.target === "character"
      ? "logic"
      : directive.target === "plot" || directive.target === "ending"
        ? "pacing"
        : directive.target === "voice"
          ? "voice"
          : "coherence",
    evidence: `acceptance_directive:${directive.target}`,
    fixSuggestion: directive.instruction,
  }));
}

function detectStyleReferenceLeakageIssues(
  content: string,
  runtimePackage: ChapterRuntimePackage,
): ReviewIssue[] {
  const leakedEntities = detectForbiddenStyleEntities(
    content,
    runtimePackage.context.styleContext,
  );
  if (leakedEntities.length === 0) {
    return [];
  }
  return [{
    severity: "critical",
    category: "voice",
    evidence: `Generated chapter contains source-reference entities from the bound style profile: ${leakedEntities.join("、")}`,
    fixSuggestion: "Rewrite the chapter with transferable style guidance only; remove source-work names, places, titles, catchphrases, and iconic plot references.",
  }];
}

async function repairDraftContent(input: {
  novelTitle: string;
  chapterTitle: string;
  content: string;
  issues: ReviewIssue[];
  authorRevisionInstruction?: string;
  runtimePackage: ChapterRuntimePackage;
  options: {
    provider?: LLMProvider;
    model?: string;
    temperature?: number;
    repairMode?: "detect_only" | "light_repair" | "heavy_repair" | "continuity_only" | "character_only" | "ending_only";
  };
}): Promise<{
  content: string;
  recoverableFailure?: PipelineRecoverableRepairFailure | null;
}> {
  if (!input.authorRevisionInstruction?.trim() && shouldDeferNonPatchableReviewRisk(input.runtimePackage, input.issues)) {
    return {
      content: input.content,
      recoverableFailure: {
        chapterId: input.runtimePackage.chapterId,
        message: "章节接收判断暂时不可用，正文已保留，后续需要重新审校或人工复查。",
        repairMode: input.options.repairMode ?? "light_repair",
        failureTypes: ["review_gate_unavailable"],
        occurredAt: new Date().toISOString(),
      },
    };
  }
  let repaired: Awaited<ReturnType<typeof runChapterRepairText>>;
  try {
    repaired = await runChapterRepairText({
      novelId: input.runtimePackage.novelId,
      chapterId: input.runtimePackage.chapterId,
      novelTitle: input.novelTitle,
      chapterTitle: input.chapterTitle,
      content: input.content,
      issues: input.issues,
      authorRevisionInstruction: input.authorRevisionInstruction,
      runtimePackage: input.runtimePackage,
      options: {
        provider: input.options.provider,
        model: input.options.model,
        temperature: input.options.temperature,
        repairMode: input.options.repairMode,
      },
    });
  } catch (error) {
    if (!(error instanceof ChapterPatchRepairFailedError) && !(error instanceof ChapterRepairInvocationFailedError)) {
      throw error;
    }
    return {
      content: input.content,
      recoverableFailure: {
        chapterId: input.runtimePackage.chapterId,
        message: error.message,
        repairMode: input.options.repairMode ?? "light_repair",
        failureTypes: error instanceof ChapterRepairInvocationFailedError
          ? ["repair_invocation_unavailable"]
          : error.applyResult?.failures.map((failure) => failure.failureType)
            ?? [error.plan?.requiresFullRewrite ? "full_rewrite_requested" : "patch_plan_invalid"],
        occurredAt: new Date().toISOString(),
      },
    };
  }
  return {
    content: repaired.content.trim() || input.content,
    recoverableFailure: null,
  };
}

function shouldDeferNonPatchableReviewRisk(
  runtimePackage: ChapterRuntimePackage,
  _issues: ReviewIssue[],
): boolean {
  const openIssues = runtimePackage.audit.openIssues ?? [];
  return openIssues.length > 0
    && openIssues.every((issue) => typeof issue.code === "string"
      && NON_PATCHABLE_REVIEW_ISSUE_CODES.has(issue.code));
}

/** 从 runtimePackage 提取 openIssues 的 code 列表（过滤空值） */
function extractIssueCodes(runtimePackage: ChapterRuntimePackage): string[] {
  return (runtimePackage.audit.openIssues ?? [])
    .map((issue) => issue.code)
    .filter((code): code is string => typeof code === "string" && code.trim().length > 0);
}

const LENGTH_ISSUE_CODE_PREFIXES = ["LENGTH_", "length_"];

function isLengthIssueCode(code: string): boolean {
  return LENGTH_ISSUE_CODE_PREFIXES.some((prefix) => code.startsWith(prefix));
}

/** 根据收集到的埋点数据构建结构化归因 */
function buildQualityDebtAttribution(input: {
  repairAttemptsUsed: number;
  repairAttemptsAllowed: number;
  firstFailureIssueCodes: string[];
  secondFailureIssueCodes: string[];
  firstFailureClassificationCode: string | null;
  firstMissingObligationKinds: string[];
}): QualityDebtAttribution {
  const {
    repairAttemptsUsed,
    repairAttemptsAllowed,
    firstFailureIssueCodes,
    secondFailureIssueCodes,
    firstFailureClassificationCode,
    firstMissingObligationKinds,
  } = input;

  // 根因 A：首次和二次 codes 完全一致（修复未解决义务问题）
  const hasBothFailures = secondFailureIssueCodes.length > 0;
  const firstSet = new Set(firstFailureIssueCodes);
  const secondSet = new Set(secondFailureIssueCodes);
  const sameObligationRepeated = hasBothFailures
    && firstSet.size > 0
    && firstSet.size === secondSet.size
    && [...firstSet].every((code) => secondSet.has(code));

  // 根因 D：义务分类 = 义务不可达
  const planMisaligned = firstFailureClassificationCode === "draft_obligation_unmet"
    || firstFailureClassificationCode === "replan_required";

  // 根因 E：首次 length 类、二次 content 类（签名漂移）
  const firstHasLengthOnly = firstFailureIssueCodes.length > 0
    && firstFailureIssueCodes.every(isLengthIssueCode);
  const secondHasContentIssue = secondFailureIssueCodes.some((code) => !isLengthIssueCode(code));
  const lengthVsContentDrift = hasBothFailures && firstHasLengthOnly && secondHasContentIssue;

  return {
    repairAttemptsUsed,
    repairAttemptsAllowed,
    firstFailureIssueCodes,
    secondFailureIssueCodes,
    firstFailureClassificationCode,
    patchAnchorFailed: false,
    sameObligationRepeated,
    planMisaligned,
    lengthVsContentDrift,
    missingObligationKinds: firstMissingObligationKinds,
    degradedProposalRouting: {
      contentProvenance: "debt",
      routedToPendingReview: true,
      proposalTypes: ["character_state_update", "character_resource_update"],
      fields: ["currentState", "currentGoal", "characterResource"],
    },
  };
}
