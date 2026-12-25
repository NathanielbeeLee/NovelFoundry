import type { ChapterRuntimePackage } from "@novelfoundry/shared/types/chapterRuntime";
import type { QualityScore, ReviewIssue } from "@novelfoundry/shared/types/novel";
import { detectForbiddenStyleEntities } from "../../../../styleEngine/styleGenerationSanitizer";
import type { QualityDebtAttribution } from "./chapterPipelineTypes";

const QUALITY_THRESHOLD = { coherence: 80, repetition: 75, engagement: 75 };
const NON_PATCHABLE_REVIEW_ISSUE_CODES = new Set(["acceptance_gate_unavailable"]);
const LENGTH_ISSUE_CODE_PREFIXES = ["LENGTH_", "length_"];

const AUDIT_CATEGORY_MAP: Record<"continuity" | "character" | "plot" | "mode_fit", ReviewIssue["category"]> = {
  continuity: "coherence",
  character: "logic",
  plot: "pacing",
  mode_fit: "coherence",
};

export function isQualityPass(score: QualityScore | null, qualityThreshold: number): boolean {
  return score !== null && score.coherence >= QUALITY_THRESHOLD.coherence
    && score.repetition >= QUALITY_THRESHOLD.repetition
    && score.engagement >= QUALITY_THRESHOLD.engagement
    && score.overall >= qualityThreshold;
}

export function toReviewIssues(runtimePackage: ChapterRuntimePackage): ReviewIssue[] {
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

export function toAcceptanceDirectiveIssues(runtimePackage: ChapterRuntimePackage): ReviewIssue[] {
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

export function detectStyleReferenceLeakageIssues(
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

export function shouldDeferNonPatchableReviewRisk(
  runtimePackage: ChapterRuntimePackage,
  _issues: ReviewIssue[],
): boolean {
  const openIssues = runtimePackage.audit.openIssues ?? [];
  return openIssues.length > 0
    && openIssues.every((issue) => typeof issue.code === "string"
      && NON_PATCHABLE_REVIEW_ISSUE_CODES.has(issue.code));
}

export function extractIssueCodes(runtimePackage: ChapterRuntimePackage): string[] {
  return (runtimePackage.audit.openIssues ?? [])
    .map((issue) => issue.code)
    .filter((code): code is string => typeof code === "string" && code.trim().length > 0);
}

function isLengthIssueCode(code: string): boolean {
  return LENGTH_ISSUE_CODE_PREFIXES.some((prefix) => code.startsWith(prefix));
}

export function buildQualityDebtAttribution(input: {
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

  const hasBothFailures = secondFailureIssueCodes.length > 0;
  const firstSet = new Set(firstFailureIssueCodes);
  const secondSet = new Set(secondFailureIssueCodes);
  const sameObligationRepeated = hasBothFailures
    && firstSet.size > 0
    && firstSet.size === secondSet.size
    && [...firstSet].every((code) => secondSet.has(code));

  const planMisaligned = firstFailureClassificationCode === "draft_obligation_unmet"
    || firstFailureClassificationCode === "replan_required";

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
