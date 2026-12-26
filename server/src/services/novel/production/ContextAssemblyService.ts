import type {
  CanonicalCharacterRuntimeState,
  CanonicalOpenConflictState,
  CanonicalPayoffState,
  CanonicalTimelineEventState,
  ChapterPayoffDirective,
  ChapterPayoffPlan,
  ChapterStateGoal,
  GenerationNextAction,
  NovelControlPolicy,
} from "@novelfoundry/shared/types/canonicalState";
import { canonicalStateService, type CanonicalStateScope } from "../state/CanonicalStateService";
import {
  rankCharactersByRelevance,
  rankConflictsByRelevance,
  rankForeshadowsByRelevance,
} from "./domain/contextRelevanceRanking";
import {
  dedupeCanonicalPayoffs,
  resolveAuthorizedChapterPayoffDirectives,
  resolveForbiddenRevealForPayoff,
} from "./domain/payoffDirectiveAuthorization";
import { generationDecisionEngine } from "./GenerationDecisionEngine";

export interface BuildStateDrivenContextInput extends CanonicalStateScope {
  novelId: string;
  policy?: Partial<NovelControlPolicy> | null;
  pendingReviewProposalCount?: number;
  openAuditIssueCount?: number;
  hasRepairableDraft?: boolean;
  authorizedPayoffPlans?: ChapterPayoffPlan[];
  retiredLedgerKeys?: Set<string>;
  setupAnchorsByLedgerKey?: Map<string, { chapterOrder: number | null; excerpt: string }>;
  participantIds?: string[];
  participantNames?: string[];
}

export interface StateDrivenContextBundle {
  snapshot: Awaited<ReturnType<typeof canonicalStateService.getSnapshot>>;
  nextAction: GenerationNextAction;
  chapterStateGoal: ChapterStateGoal | null;
  localCharacters: CanonicalCharacterRuntimeState[];
  localConflicts: CanonicalOpenConflictState[];
  localPayoffs: CanonicalPayoffState[];
  recentTimeline: CanonicalTimelineEventState[];
  protectedSecrets: string[];
}

function takeTop<T>(items: T[], limit: number): T[] {
  return items.slice(0, Math.max(0, limit));
}

export function dedupePayoffsByIdentity(payoffs: CanonicalPayoffState[]): CanonicalPayoffState[] {
  return dedupeCanonicalPayoffs(payoffs);
}

export function buildChapterPayoffDirectives(
  snapshot: Awaited<ReturnType<typeof canonicalStateService.getSnapshot>>,
  protectedSecrets: string[],
  options?: {
    authorizedPayoffPlans?: ChapterPayoffPlan[];
    retiredLedgerKeys?: Set<string>;
    setupAnchorsByLedgerKey?: Map<string, { chapterOrder: number | null; excerpt: string }>;
  },
): ChapterPayoffDirective[] {
  const chapterOrder = snapshot.narrative.currentChapterOrder ?? 0;
  return resolveAuthorizedChapterPayoffDirectives({
    chapterOrder,
    overduePayoffs: snapshot.narrative.overduePayoffs,
    urgentPayoffs: snapshot.narrative.urgentPayoffs,
    pendingPayoffs: snapshot.narrative.pendingPayoffs,
    protectedSecrets,
    authorizedPayoffPlans: options?.authorizedPayoffPlans,
    retiredLedgerKeys: options?.retiredLedgerKeys,
    setupAnchorsByLedgerKey: options?.setupAnchorsByLedgerKey,
    limit: 5,
  });
}

function collectAllHiddenKnowledge(
  snapshot: Awaited<ReturnType<typeof canonicalStateService.getSnapshot>>,
): string[] {
  const seen = new Set<string>();
  const all: string[] = [];
  for (const fact of [
    ...(snapshot.narrative.hiddenKnowledge ?? []),
    ...(snapshot.narrative.scopedSecrets ?? []).map((item) => item.fact),
  ]) {
    const trimmed = fact?.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    all.push(trimmed);
  }
  return all;
}

function buildChapterStateGoal(
  snapshot: Awaited<ReturnType<typeof canonicalStateService.getSnapshot>>,
  options?: {
    authorizedPayoffPlans?: ChapterPayoffPlan[];
    retiredLedgerKeys?: Set<string>;
    setupAnchorsByLedgerKey?: Map<string, { chapterOrder: number | null; excerpt: string }>;
  },
): ChapterStateGoal | null {
  if (
    !snapshot.narrative.currentChapterId
    || typeof snapshot.narrative.currentChapterOrder !== "number"
  ) {
    return null;
  }
  const allHiddenKnowledge = collectAllHiddenKnowledge(snapshot);
  const directives = buildChapterPayoffDirectives(snapshot, allHiddenKnowledge, options);
  const forbiddenLedgerKeys = new Set(
    directives
      .filter((item) => item.operation === "forbid" || Boolean(item.forbiddenReveal) || Boolean(item.opaqueHandle))
      .map((item) => item.ledgerKey?.trim().toLowerCase())
      .filter((key): key is string => Boolean(key)),
  );
  const uniquePayoffs = dedupePayoffsByIdentity([
    ...snapshot.narrative.overduePayoffs,
    ...snapshot.narrative.urgentPayoffs,
    ...snapshot.narrative.pendingPayoffs,
  ]).filter((item) => (
    !options?.retiredLedgerKeys?.has(item.ledgerKey)
    && !forbiddenLedgerKeys.has(item.ledgerKey.trim().toLowerCase())
    && !resolveForbiddenRevealForPayoff(item, allHiddenKnowledge)
  ));
  return {
    chapterId: snapshot.narrative.currentChapterId,
    chapterOrder: snapshot.narrative.currentChapterOrder,
    summary: snapshot.narrative.currentChapterGoal ?? "advance the current narrative state",
    targetConflicts: takeTop(snapshot.narrative.openConflicts.map((item) => item.title), 3),
    targetRelationships: takeTop(
      snapshot.characters.flatMap((item) => item.relationStageLabels.map((label) => `${item.name}: ${label}`)),
      3,
    ),
    targetPayoffs: takeTop(
      Array.from(new Set([
        ...directives.filter((item) => item.operation !== "forbid").map((item) => item.title),
        ...uniquePayoffs.map((item) => item.title),
      ])),
      3,
    ),
    targetPayoffDirectives: directives,
    protectedSecrets: allHiddenKnowledge,
  };
}

export class ContextAssemblyService {
  async build(input: BuildStateDrivenContextInput): Promise<StateDrivenContextBundle> {
    const snapshot = await canonicalStateService.getSnapshot(input.novelId, {
      chapterId: input.chapterId,
      chapterOrder: input.chapterOrder,
      includeCurrentChapterState: input.includeCurrentChapterState,
      timelineWindow: input.timelineWindow,
    });
    const nextAction = generationDecisionEngine.decideNextAction({
      snapshot,
      policy: input.policy,
      pendingReviewProposalCount: input.pendingReviewProposalCount,
      openAuditIssueCount: input.openAuditIssueCount,
      hasRepairableDraft: input.hasRepairableDraft,
    });
    const relevanceHint = {
      participantIds: input.participantIds,
      participantNames: input.participantNames,
      authorizedLedgerKeys: (input.authorizedPayoffPlans ?? []).map((item) => item.ledgerKey),
      currentChapterOrder: snapshot.narrative.currentChapterOrder ?? input.chapterOrder ?? null,
    };
    const uniquePayoffs = dedupePayoffsByIdentity([
      ...snapshot.narrative.overduePayoffs,
      ...snapshot.narrative.urgentPayoffs,
      ...snapshot.narrative.pendingPayoffs,
    ]).filter((item) => !input.retiredLedgerKeys?.has(item.ledgerKey));
    const directiveOptions = {
      authorizedPayoffPlans: input.authorizedPayoffPlans,
      retiredLedgerKeys: input.retiredLedgerKeys,
      setupAnchorsByLedgerKey: input.setupAnchorsByLedgerKey,
    };
    return {
      snapshot,
      nextAction,
      chapterStateGoal: buildChapterStateGoal(snapshot, directiveOptions),
      localCharacters: rankCharactersByRelevance(snapshot.characters, relevanceHint, 6),
      localConflicts: rankConflictsByRelevance(snapshot.narrative.openConflicts, relevanceHint, 4),
      localPayoffs: rankForeshadowsByRelevance(uniquePayoffs, relevanceHint, 6),
      recentTimeline: takeTop(snapshot.timeline, 4),
      protectedSecrets: collectAllHiddenKnowledge(snapshot),
    };
  }
}

export const contextAssemblyService = new ContextAssemblyService();
