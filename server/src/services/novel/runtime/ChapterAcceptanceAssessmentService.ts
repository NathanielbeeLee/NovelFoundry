import type { AuditReport, AuditType, QualityScore, ReviewIssue } from "@novelfoundry/shared/types/novel";
import type {
  ChapterExecutionMissingObligation,
  GenerationContextPackage,
} from "@novelfoundry/shared/types/chapterRuntime";
import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import { resolveQualityScoreState, type QualityScoreAvailability } from "@novelfoundry/shared/types/chapterRuntime/qualitySchemas";
import { runWithLlmRequestBudget } from "../../../llm/requestBudget";
import { polishPrisma as prisma } from "../../../modules/novel/quality/polishPersistence";
import { runPreparedStructuredPrompt, runStructuredPrompt } from "../../../prompting/core/promptRunner";
import { resolveTargetWordRange } from "../../../prompting/prompts/novel/chapterLayeredContextShared";
import {
  type ChapterAcceptanceAssessmentOutput,
} from "../../../prompting/prompts/novel/chapterAcceptance.prompts";
import { buildAcceptancePromptRequest, prepareChapterAcceptance, type PreparedChapterAcceptance, type ChapterAcceptanceAssessment } from "./acceptance";
import { openConflictService } from "../../state/OpenConflictService";
import { normalizeScore } from "../novelP0Utils";
import { tryDetectProseQuality } from "./proseQuality/ProseQualityDetector";
import { isRecoverableChapterAiFailure } from "./repair/ChapterRepairFailurePolicy";

export interface ChapterAcceptanceAssessmentInput {
  novelId: string;
  chapterId: string;
  novelTitle: string;
  chapterTitle: string;
  chapterOrder: number;
  targetWordCount?: number | null;
  content: string;
  contextPackage: GenerationContextPackage;
  provider?: LLMProvider;
  model?: string;
  temperature?: number;
  reviewTier?: "light" | "deep";
}

export interface ChapterAcceptanceAssessmentResult {
  assessment: ChapterAcceptanceAssessment;
  score: QualityScore | null;
  scoreAvailability: QualityScoreAvailability;
  scoreReason: string | null;
  issues: ReviewIssue[];
  auditReports: AuditReport[];
}

export type AcceptanceAssessmentService = Pick<ChapterAcceptanceAssessmentService, "assess">
  & Partial<Pick<ChapterAcceptanceAssessmentService, "prepare">>;

type AcceptanceIssue = ChapterAcceptanceAssessmentOutput["blockingIssues"][number];
type AcceptanceRepairDirective = ChapterAcceptanceAssessmentOutput["repairDirectives"][number];

const UNDER_LENGTH_MARKERS = [
  "length_insufficient",
  "length_under",
  "under_soft",
  "too short",
  "insufficient length",
  "word count",
  "正文估算",
  "目标长度",
  "字数",
  "低于",
  "不足",
  "过短",
  "未达",
];

const OVER_LENGTH_MARKERS = [
  "length_over",
  "over_soft",
  "over_hard",
  "too long",
  "exceeds",
  "超出",
  "超过",
  "过长",
  "冗长",
];

function categoryToAuditType(category: AcceptanceIssue["category"]): AuditType {
  if (category === "continuity") return "continuity";
  if (category === "character") return "character";
  if (category === "plot") return "plot";
  return "mode_fit";
}

function categoryToReviewIssueCategory(category: AcceptanceIssue["category"]): ReviewIssue["category"] {
  if (category === "character") return "logic";
  if (category === "plot") return "pacing";
  if (category === "voice") return "voice";
  if (category === "mode_fit") return "coherence";
  return "coherence";
}

function missingObligationToReviewIssue(obligation: ChapterExecutionMissingObligation): ReviewIssue {
  const category: ReviewIssue["category"] = obligation.kind === "character_appearance"
    || obligation.kind === "goal_change"
    ? "logic"
    : obligation.kind === "forbidden_crossing"
      ? "coherence"
      : "pacing";
  return {
    severity: obligation.kind === "forbidden_crossing" ? "high" : "medium",
    category,
    evidence: obligation.evidence?.trim() || obligation.summary,
    fixSuggestion: obligation.summary,
  };
}

function countChapterCharacters(content: string): number {
  return content.replace(/\s+/g, "").trim().length;
}

function includesAnyMarker(text: string, markers: string[]): boolean {
  const normalized = text.toLowerCase();
  return markers.some((marker) => normalized.includes(marker));
}

function isUnderLengthIssue(issue: AcceptanceIssue): boolean {
  const text = [issue.code, issue.evidence, issue.fixSuggestion].join("\n");
  return includesAnyMarker(text, UNDER_LENGTH_MARKERS) && !includesAnyMarker(text, OVER_LENGTH_MARKERS);
}

function isOverLengthIssue(issue: AcceptanceIssue): boolean {
  const text = [issue.code, issue.evidence, issue.fixSuggestion].join("\n");
  return includesAnyMarker(text, OVER_LENGTH_MARKERS);
}

function isLengthDirective(directive: AcceptanceRepairDirective): boolean {
  return includesAnyMarker(directive.instruction, [...UNDER_LENGTH_MARKERS, ...OVER_LENGTH_MARKERS]);
}

function shouldDropLengthIssue(input: {
  issue: AcceptanceIssue;
  actualWordCount: number;
  minWordCount: number | null;
  maxWordCount: number | null;
}): boolean {
  if (input.minWordCount != null && input.actualWordCount >= input.minWordCount && isUnderLengthIssue(input.issue)) {
    return true;
  }
  if (input.maxWordCount != null && input.actualWordCount <= input.maxWordCount && isOverLengthIssue(input.issue)) {
    return true;
  }
  return false;
}

function reconcileLengthAssessment(
  output: ChapterAcceptanceAssessmentOutput | ChapterAcceptanceAssessment,
  content: string,
  targetWordCount?: number | null,
): ChapterAcceptanceAssessmentOutput | ChapterAcceptanceAssessment {
  const range = resolveTargetWordRange(targetWordCount);
  if (range.minWordCount == null && range.maxWordCount == null) {
    return output;
  }
  const actualWordCount = countChapterCharacters(content);
  const blockingIssues = output.blockingIssues.filter((issue) => !shouldDropLengthIssue({
    issue,
    actualWordCount,
    minWordCount: range.minWordCount,
    maxWordCount: range.maxWordCount,
  }));
  if (blockingIssues.length === output.blockingIssues.length) {
    return output;
  }
  return {
    ...output,
    blockingIssues,
    repairDirectives: output.repairDirectives.filter((directive) => !isLengthDirective(directive)),
    riskTags: output.riskTags.filter((tag) => !includesAnyMarker(tag, [...UNDER_LENGTH_MARKERS, ...OVER_LENGTH_MARKERS])),
  };
}

export function normalizeAssessment(
  output: ChapterAcceptanceAssessmentOutput | ChapterAcceptanceAssessment,
  content: string,
  targetWordCount?: number | null,
): ChapterAcceptanceAssessment {
  const reconciled = reconcileLengthAssessment(output, content, targetWordCount);
  const scoreState = resolveQualityScoreState({
    ...reconciled,
    scoreAvailability: "scoreAvailability" in reconciled ? reconciled.scoreAvailability : "available",
  });
  if (!scoreState.score) {
    return {
      ...buildFallbackAssessment(scoreState.scoreReason),
      blockingIssues: reconciled.blockingIssues,
      riskTags: Array.from(new Set([...reconciled.riskTags, "acceptance_gate_unavailable"])),
    };
  }
  const score = normalizeScore(scoreState.score);
  const missingObligations = reconciled.missingObligations ?? [];
  const hasHighRisk = reconciled.blockingIssues.some((issue) => issue.severity === "high" || issue.severity === "critical");
  const hasRepairWork = reconciled.blockingIssues.length > 0
    || reconciled.repairDirectives.length > 0
    || missingObligations.length > 0
    || reconciled.repairability === "patchable_obligation_gap"
    || reconciled.repairability === "rewrite_needed";
  let status: ChapterAcceptanceAssessmentOutput["status"] = reconciled.status;
  if (status === "accepted" && (hasHighRisk || hasRepairWork)) {
    status = "repairable";
  }
  if (status === "needs_manual_review" && reconciled !== output && !hasHighRisk && hasRepairWork) {
    status = "repairable";
  }
  if (status === "repairable" && !hasRepairWork) {
    status = "continue_with_risk";
  }
  if (reconciled.repairability === "plan_misalignment") {
    status = "needs_manual_review";
  }
  const continuePolicy = status === "needs_manual_review"
    ? "pause"
    : status === "repairable"
      ? "repair_once"
      : status === "continue_with_risk" && reconciled.continuePolicy === "pause"
        ? "continue"
        : reconciled.continuePolicy;
  return {
    ...reconciled,
    status,
    score,
    scoreAvailability: scoreState.scoreAvailability,
    scoreReason: scoreState.scoreReason,
    continuePolicy,
    riskTags: Array.from(new Set(reconciled.riskTags.map((item) => item.trim()).filter(Boolean))),
    blockingIssues: reconciled.blockingIssues.slice(0, 5),
    repairDirectives: reconciled.repairDirectives.slice(0, 4),
    missingObligations: missingObligations.slice(0, 8),
  };
}

function buildFallbackAssessment(reason?: string | null): ChapterAcceptanceAssessment {
  return {
    status: "continue_with_risk",
    score: null,
    scoreAvailability: "unavailable",
    scoreReason: reason ?? "章节接收评估未返回可用结构化结果，可重新审校。",
    summary: "正文已生成，接收闸门未完成结构化判断，系统将保留正文并标记后续复查风险。",
    blockingIssues: [{
      severity: "medium",
      category: "mode_fit",
      code: "acceptance_gate_unavailable",
      evidence: "章节接收闸门未返回可用结构化结果。",
      fixSuggestion: "保留正文，后续可重新执行章节审校或局部修文。",
    }],
    repairDirectives: [],
    missingObligations: [],
    repairability: "none",
    decisionReason: "接收闸门不可用，系统保留正文并继续推进后续复查。",
    riskTags: ["acceptance_gate_unavailable"],
    assetSyncRecommendation: {
      priority: "normal",
      reason: "正文已保存，但建议后续补跑章节审校或资产同步。",
      requiresFullPayoffReconcile: false,
    },
    continuePolicy: "continue",
  };
}

export class ChapterAcceptanceAssessmentService {
  prepare(input: ChapterAcceptanceAssessmentInput): Promise<PreparedChapterAcceptance> {
    return prepareChapterAcceptance(input);
  }

  async assess(input: ChapterAcceptanceAssessmentInput, prepared?: PreparedChapterAcceptance): Promise<ChapterAcceptanceAssessmentResult> {
    return runWithLlmRequestBudget({ label: "chapter.acceptance", maxRequests: 8 }, () => this.assessWithinBudget(input, prepared));
  }

  private async assessWithinBudget(input: ChapterAcceptanceAssessmentInput, prepared?: PreparedChapterAcceptance): Promise<ChapterAcceptanceAssessmentResult> {
    const invocation = prepared
      ? runPreparedStructuredPrompt(prepared.prompt).then((result) => result.output)
      : this.invokeAssessment(input);
    const assessment = await invocation.catch((error: unknown) => {
      if (!isRecoverableChapterAiFailure(error)) {
        throw error;
      }
      return buildFallbackAssessment();
    });
    const proseQuality = tryDetectProseQuality(input.content);
    const proseIssues = (proseQuality?.findings ?? []).slice(0, 5).map((finding) => ({
      severity: finding.severity,
      category: "voice" as const,
      code: finding.code,
      evidence: `第 ${finding.line} 行：${finding.excerpt}`,
      fixSuggestion: finding.fixSuggestion,
    }));
    const normalized = normalizeAssessment({
      ...assessment,
      blockingIssues: [...assessment.blockingIssues, ...proseIssues],
      riskTags: [...assessment.riskTags, ...(proseQuality?.findings.map((finding) => finding.code) ?? ["prose_check_unavailable"])],
    }, input.content, input.targetWordCount);
    const score = normalized.score;
    const issues = normalized.blockingIssues.map((issue) => ({
      severity: issue.severity,
      category: categoryToReviewIssueCategory(issue.category),
      evidence: issue.evidence,
      fixSuggestion: issue.fixSuggestion,
    })).concat(normalized.missingObligations.map((obligation) => missingObligationToReviewIssue(obligation)));
    const auditReports = await this.persistAcceptanceReports(input, normalized, score);
    await openConflictService.syncFromAuditReports({
      novelId: input.novelId,
      chapterId: input.chapterId,
      chapterOrder: input.chapterOrder,
      sourceSnapshotId: null,
      auditReports,
    }).catch(() => null);
    return {
      assessment: normalized,
      score,
      scoreAvailability: normalized.scoreAvailability,
      scoreReason: normalized.scoreReason,
      issues,
      auditReports,
    };
  }

  private async invokeAssessment(input: ChapterAcceptanceAssessmentInput): Promise<ChapterAcceptanceAssessmentOutput> {
    const result = await runStructuredPrompt(await buildAcceptancePromptRequest(input));
    return result.output;
  }

  private async persistAcceptanceReports(
    input: ChapterAcceptanceAssessmentInput,
    assessment: ChapterAcceptanceAssessment,
    score: QualityScore | null,
  ): Promise<AuditReport[]> {
    const grouped = new Map<AuditType, AcceptanceIssue[]>();
    for (const issue of assessment.blockingIssues) {
      const auditType = categoryToAuditType(issue.category);
      grouped.set(auditType, [...(grouped.get(auditType) ?? []), issue]);
    }
    if (grouped.size === 0) {
      grouped.set("mode_fit", []);
    }
    const auditTypes = Array.from(grouped.keys());
    const currentReportIds: string[] = [];
    await prisma.$transaction(async (tx) => {
      const previousReports = await tx.auditReport.findMany({
        where: { novelId: input.novelId, chapterId: input.chapterId },
        select: { id: true, legacyScoreJson: true },
      });
      const previousAcceptanceIds = previousReports.filter((report) => {
        try {
          const metadata = JSON.parse(report.legacyScoreJson ?? "null");
          return typeof metadata?.acceptanceStatus === "string" && !metadata?.manualReview;
        } catch { return false; }
      }).map((report) => report.id);
      // Replace the whole owned acceptance set even when this attempt produces
      // different audit categories. Manual and other audit owners are retained.
      if (previousAcceptanceIds.length > 0) {
        await tx.auditReport.deleteMany({ where: { id: { in: previousAcceptanceIds } } });
      }
      for (const auditType of auditTypes) {
        const issues = grouped.get(auditType) ?? [];
        const created = await tx.auditReport.create({
          data: {
            novelId: input.novelId,
            chapterId: input.chapterId,
            auditType,
            overallScore: score?.overall ?? null,
            summary: assessment.summary,
            legacyScoreJson: JSON.stringify({
              ...score,
              scoreAvailability: assessment.scoreAvailability,
              scoreReason: assessment.scoreReason,
              acceptanceStatus: assessment.status,
              continuePolicy: assessment.continuePolicy,
              riskTags: assessment.riskTags,
              assetSyncRecommendation: assessment.assetSyncRecommendation,
              repairDirectives: assessment.repairDirectives,
            }),
            issues: {
              create: issues.map((issue, index) => ({
                auditType,
                severity: issue.severity,
                code: issue.code || `acceptance_${index + 1}`,
                description: issue.evidence,
                evidence: issue.evidence,
                fixSuggestion: issue.fixSuggestion,
              })),
            },
          },
        });
        currentReportIds.push(created.id);
      }
    });
    return prisma.auditReport.findMany({
      where: {
        novelId: input.novelId,
        chapterId: input.chapterId,
        id: { in: currentReportIds },
      },
      include: {
        issues: {
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: { createdAt: "desc" },
    }) as unknown as Promise<AuditReport[]>;
  }
}
