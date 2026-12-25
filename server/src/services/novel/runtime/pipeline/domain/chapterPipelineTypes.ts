import type { ChapterRuntimePackage, GenerationContextPackage } from "@novelfoundry/shared/types/chapterRuntime";
import type { ContentProvenance } from "@novelfoundry/shared/types/canonicalState";
import type { QualityScore, ReviewIssue } from "@novelfoundry/shared/types/novel";
import type { QualityScoreAvailability } from "@novelfoundry/shared/types/chapterRuntime/qualitySchemas";
import type { LlmRequestBudget } from "../../../../../llm/requestBudget";
import type { ChapterEmptyContentError } from "../../chapterEmptyContentError";
import type { ChapterRuntimeRequestInput } from "../../chapterRuntimeSchema";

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

export interface RunPipelineChapterDeps {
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
