import {
  normalizeChapterPayoffPlans,
  type ChapterPayoffPlan,
} from "@novelfoundry/shared/types/canonicalState";
import { prisma } from "../../../db/prisma";
import { readRecentChapterSummaries } from "../../novel/artifacts/persistence";
import { readActiveLinkedPageChapter } from "../../novel/volume/pageContract";
import { hasNonBlankChapterAfter } from "../../state/infrastructure/TrustedSnapshotSelector";
import { characterDynamicsQueryService } from "../../novel/dynamics/CharacterDynamicsQueryService";
import { contextAssemblyService } from "../../novel/production/ContextAssemblyService";
import { buildStateContextBlockFromCanonical } from "../../novel/state/CanonicalStateService";
import { mapRowToPlan } from "../../novel/storyMacro/storyMacroPlanPersistence";
import { payoffLedgerSyncService } from "../../payoff/PayoffLedgerSyncService";
import {
  plannerStoryModeSelect,
  type PlannerOptions,
  type ResolvePlannerStyleEngineSummary,
} from "../book/bookAndArcPlanGenerator";
import { buildChapterPlanContextBlocks } from "../plannerContextBlocks";
import {
  buildCurrentVolumeWindowSummary,
  buildPlannerCharacterDynamicsContext,
  buildPlannerConflictLevelAnchorContext,
  buildPlannerPayoffLedgerContext,
  buildPlannerStoryModeBlock,
  buildStoryMacroSummary,
  type PlannerMappedVolume,
} from "../plannerContextHelpers";
import { invokePlannerLLM } from "../plannerLlm";
import { resolveChapterPlanParticipants } from "../plannerParticipantResolution";
import { persistStoryPlan } from "../plannerPersistence";
import { buildDefaultPlanMetadata, normalizePlanMetadata } from "../plannerPlanMetadata";
import {
  buildPlannerStateDrivenDirective,
  buildPlannerStateGoalText,
  compactPlannerText as compactText,
  takeUniquePlannerItems as takeUnique,
} from "../plannerStateDirectives";
import { plannerPlanQueryService } from "../query";

export interface GenerateChapterPlanOptions extends PlannerOptions {
  replanContext?: {
    reason: string;
    triggerType: string;
    triggerReason?: string;
    windowReason?: string;
    whyTheseChapters?: string;
    sourceIssueIds: string[];
    windowIndex: number;
    windowSize: number;
    affectedChapterOrders: number[];
    anchorChapterOrder?: number | null;
    blockingLedgerKeys?: string[];
    replannedFromPlanId: string | null;
  };
}

export function validatePlannerPayoffPlans(
  rawPlans: unknown,
  ledgerItems: Array<{ ledgerKey: string; currentStatus: string }>,
): ChapterPayoffPlan[] {
  const normalized = normalizeChapterPayoffPlans(rawPlans);
  const activeKeyByLower = new Map<string, string>();
  const closedKeySet = new Set<string>();
  for (const item of ledgerItems) {
    const key = item.ledgerKey?.trim();
    if (!key) continue;
    const lower = key.toLowerCase();
    const status = (item.currentStatus ?? "").trim().toLowerCase();
    if (status === "paid_off" || status === "failed") {
      closedKeySet.add(lower);
    } else {
      activeKeyByLower.set(lower, key);
    }
  }
  const validated: ChapterPayoffPlan[] = [];
  for (const plan of normalized) {
    const lower = plan.ledgerKey.trim().toLowerCase();
    if (closedKeySet.has(lower)) {
      continue;
    }
    const existingActiveKey = activeKeyByLower.get(lower);
    if (plan.operation === "seed") {
      validated.push({
        ...plan,
        ledgerKey: existingActiveKey ?? plan.ledgerKey,
      });
      continue;
    }
    // touch / pressure / partial_reveal / payoff MUST target a real active ledgerKey.
    if (!existingActiveKey) {
      continue;
    }
    validated.push({
      ...plan,
      ledgerKey: existingActiveKey,
    });
  }
  return normalizeChapterPayoffPlans(validated);
}

export async function generateChapterPlanDocument(
  novelId: string,
  chapterId: string,
  options: GenerateChapterPlanOptions,
  resolveStyleEngineSummary: ResolvePlannerStyleEngineSummary,
) {
  const [
    novel,
    chapter,
    bible,
    plotBeats,
    characters,
    bookPlan,
    arcPlans,
    volumePlans,
    storyMacroPlanRow,
    styleEngine,
    pendingReviewProposalCount,
  ] = await Promise.all([
    prisma.novel.findUnique({
      where: { id: novelId },
      select: {
        id: true,
        title: true,
        description: true,
        outline: true,
        structuredOutline: true,
        estimatedChapterCount: true,
        genre: { select: { name: true } },
        targetAudience: true,
        bookSellingPoint: true,
        competingFeel: true,
        first30ChapterPromise: true,
        narrativePov: true,
        pacePreference: true,
        emotionIntensity: true,
        styleTone: true,
        primaryStoryMode: { select: plannerStoryModeSelect },
        secondaryStoryMode: { select: plannerStoryModeSelect },
      },
    }),
    prisma.chapter.findFirst({
      where: { id: chapterId, novelId },
      select: {
        id: true,
        title: true,
        order: true,
        expectation: true,
        content: true,
        targetWordCount: true,
        conflictLevel: true,
        revealLevel: true,
        mustAvoid: true,
        hook: true,
        taskSheet: true,
        sceneCards: true,
      },
    }),
    prisma.novelBible.findUnique({
      where: { novelId },
      select: { rawContent: true },
    }),
    prisma.plotBeat.findMany({
      where: { novelId },
      orderBy: { chapterOrder: "asc" },
      take: 8,
    }),
    prisma.character.findMany({
      where: { novelId },
      select: { id: true, name: true, role: true, currentGoal: true, currentState: true },
    }),
    plannerPlanQueryService.getBookPlan(novelId),
    plannerPlanQueryService.listArcPlans(novelId),
    prisma.volumePlan.findMany({
      where: { novelId },
      orderBy: { sortOrder: "asc" },
      include: {
        chapters: {
          orderBy: { chapterOrder: "asc" },
        },
      },
    }),
    prisma.storyMacroPlan.findUnique({
      where: { novelId },
    }),
    resolveStyleEngineSummary(novelId, chapterId, options.taskStyleProfileId),
    prisma.stateChangeProposal.count({
      where: {
        novelId,
        status: "pending_review",
      },
    }),
  ]);
  if (!novel || !chapter) {
    throw new Error("小说或章节不存在。");
  }
  const [recentAuditReports, rawDecisions, hasLaterWrittenChapters] = await Promise.all([
    prisma.auditReport.findMany({
      where: {
        novelId,
        chapter: { is: { order: { lt: chapter.order } } },
      },
      orderBy: { createdAt: "desc" },
      take: 4,
      include: {
        issues: {
          where: { status: "open" },
        },
      },
    }),
    prisma.creativeDecision.findMany({
      where: {
        novelId,
        OR: [{ expiresAt: null }, { expiresAt: { gte: chapter.order } }],
      },
      orderBy: { createdAt: "desc" },
      take: 30,
      select: {
        chapterId: true,
        category: true,
        content: true,
        importance: true,
      },
    }),
    hasNonBlankChapterAfter(prisma, novelId, chapter.order),
  ]);
  const eligiblePlotBeats = plotBeats.filter((item) => (
    item.chapterOrder == null || item.chapterOrder <= chapter.order
  ));
  const decisionChapterIds = Array.from(new Set(
    rawDecisions.map((item) => item.chapterId).filter((id): id is string => Boolean(id)),
  ));
  const decisionChapterOrderMap = decisionChapterIds.length > 0
    ? new Map(
        (await prisma.chapter.findMany({
          where: { novelId, id: { in: decisionChapterIds } },
          select: { id: true, order: true },
        })).map((row) => [row.id, row.order]),
      )
    : new Map<string, number>();
  const recentDecisions = rawDecisions
    .filter((item) => {
      if (!item.chapterId) {
        return true;
      }
      const order = decisionChapterOrderMap.get(item.chapterId);
      return typeof order === "number" && order < chapter.order;
    })
    .slice(0, 6);
  const summaries = await readRecentChapterSummaries(novelId, chapter.order, 4);
  const storyModeBlock = buildPlannerStoryModeBlock(novel);
  const storyMacroPlan = storyMacroPlanRow ? mapRowToPlan(storyMacroPlanRow) : null;
  const payoffLedger = await payoffLedgerSyncService.getPayoffLedger(novelId, {
    chapterOrder: chapter.order,
  }).catch(() => ({
    summary: {
      totalCount: 0,
      pendingCount: 0,
      urgentCount: 0,
      overdueCount: 0,
      paidOffCount: 0,
      failedCount: 0,
      updatedAt: null,
    },
    items: [],
    updatedAt: null,
  }));
  const characterDynamicsOverview = await characterDynamicsQueryService.getOverview(novelId, {
    chapterOrder: chapter.order,
  }).catch(() => null);
  const characterDynamicsContext = buildPlannerCharacterDynamicsContext(characterDynamicsOverview);
  const mappedVolumes = volumePlans.map((volume) => ({
    id: volume.id,
    novelId,
    sortOrder: volume.sortOrder,
    title: volume.title,
    summary: volume.summary,
    mainPromise: volume.mainPromise,
    escalationMode: volume.escalationMode,
    protagonistChange: volume.protagonistChange,
    climax: volume.climax,
    nextVolumeHook: volume.nextVolumeHook,
    resetPoint: volume.resetPoint,
    openPayoffs: volume.openPayoffsJson ? JSON.parse(volume.openPayoffsJson) as string[] : [],
    status: volume.status,
    sourceVersionId: volume.sourceVersionId,
    chapters: volume.chapters.map((item) => ({
      id: item.id,
      volumeId: item.volumeId,
      chapterOrder: item.chapterOrder,
      title: item.title,
      summary: item.summary,
      purpose: item.purpose,
      conflictLevel: item.conflictLevel,
      conflictLevelSource: item.conflictLevelSource === "user"
        ? "user" as const
        : item.conflictLevelSource === "ai"
          ? "ai" as const
          : null,
      revealLevel: item.revealLevel,
      targetWordCount: item.targetWordCount,
      mustAvoid: item.mustAvoid,
      taskSheet: item.taskSheet,
      payoffRefs: item.payoffRefsJson ? JSON.parse(item.payoffRefsJson) as string[] : [],
      createdAt: item.createdAt.toISOString(),
      updatedAt: item.updatedAt.toISOString(),
    })),
    createdAt: volume.createdAt.toISOString(),
    updatedAt: volume.updatedAt.toISOString(),
  }));
  const plannerVolumes: PlannerMappedVolume[] = mappedVolumes.map((volume) => ({
    sortOrder: volume.sortOrder,
    title: volume.title,
    summary: volume.summary,
    mainPromise: volume.mainPromise,
    climax: volume.climax,
    openPayoffs: volume.openPayoffs,
    updatedAt: volume.updatedAt,
    chapters: volume.chapters.map((item) => ({
      chapterOrder: item.chapterOrder,
      title: item.title,
      summary: item.summary,
      conflictLevel: item.conflictLevel,
      conflictLevelSource: item.conflictLevelSource,
    })),
  }));
  const anchoredVolumeChapter = mappedVolumes
    .flatMap((volume) => volume.chapters)
    .find((item) => item.chapterOrder === chapter.order && item.conflictLevelSource === "user");
  const defaultMetadata = buildDefaultPlanMetadata("chapter", {
    chapterOrder: chapter.order,
    totalChapters: novel.estimatedChapterCount ?? null,
    expectation: chapter.expectation ?? null,
  });
  const openAuditIssues = recentAuditReports.flatMap((report) => report.issues.map((issue) => (
    `${issue.auditType}/${issue.severity}: ${issue.description} | 证据=${issue.evidence}`
  )));
  const resolvedStateDrivenContext = await contextAssemblyService.build({
    novelId,
    chapterId,
    chapterOrder: chapter.order,
    includeCurrentChapterState: false,
    policy: {
      kickoffMode: "manual_start",
      advanceMode: options.replanContext ? "stage_review" : "manual",
    },
    pendingReviewProposalCount,
    openAuditIssueCount: openAuditIssues.length,
    hasRepairableDraft: Boolean(chapter.content?.trim()),
  });
  const plannerProtectedSecretReminders = resolvedStateDrivenContext.protectedSecrets.length > 0
    ? ["存在未向全体角色公开的隐情，规划本章时不得安排未知情角色提前获知或揭晓未授权线索"]
    : [];
  const plannerStateGoalText = buildPlannerStateGoalText({
    summary: resolvedStateDrivenContext.chapterStateGoal?.summary ?? null,
    targetConflicts: resolvedStateDrivenContext.chapterStateGoal?.targetConflicts ?? [],
    targetRelationships: resolvedStateDrivenContext.chapterStateGoal?.targetRelationships ?? [],
    targetPayoffs: resolvedStateDrivenContext.chapterStateGoal?.targetPayoffs ?? [],
    protectedSecrets: plannerProtectedSecretReminders,
    recentTimeline: resolvedStateDrivenContext.recentTimeline.map((item) => item.summary),
  });
  const replanContextBlock = options.replanContext
    ? [
      `重规划原因：${options.replanContext.reason}`,
      `触发类型：${options.replanContext.triggerType}`,
      options.replanContext.triggerReason
        ? `状态触发理由：${options.replanContext.triggerReason}`
        : "",
      options.replanContext.windowReason
        ? `选窗理由：${options.replanContext.windowReason}`
        : "",
      options.replanContext.whyTheseChapters
        ? `为何改这几章：${options.replanContext.whyTheseChapters}`
        : "",
      `重规划窗口：第 ${options.replanContext.affectedChapterOrders.join("、")} 章`,
      typeof options.replanContext.anchorChapterOrder === "number"
        ? `锚点章节：第 ${options.replanContext.anchorChapterOrder} 章`
        : "",
      options.replanContext.sourceIssueIds.length > 0
        ? `来源问题：${options.replanContext.sourceIssueIds.join("、")}`
        : "",
      options.replanContext.blockingLedgerKeys?.length
        ? `账本风险：${options.replanContext.blockingLedgerKeys.join("、")}`
        : "",
      options.replanContext.replannedFromPlanId
        ? `上一版计划：${options.replanContext.replannedFromPlanId}`
        : "",
    ].filter(Boolean).join("\n")
    : "无";
  const contextBlocks = buildChapterPlanContextBlocks({
    novelTitle: novel.title,
    description: novel.description,
    genreName: novel.genre?.name ?? null,
    targetAudience: novel.targetAudience,
    bookSellingPoint: novel.bookSellingPoint,
    competingFeel: novel.competingFeel,
    first30ChapterPromise: novel.first30ChapterPromise,
    narrativePov: novel.narrativePov,
    pacePreference: novel.pacePreference,
    emotionIntensity: novel.emotionIntensity,
    styleTone: novel.styleTone,
    chapterExpectation: chapter.expectation,
    chapterTaskSheet: chapter.taskSheet,
    chapterTargetWordCount: chapter.targetWordCount,
    bible: bible?.rawContent ?? "无",
    styleEngine,
    outline: hasLaterWrittenChapters ? "当前正在规划历史章节，已隔离后续剧透大纲" : novel.outline,
    structuredOutline: hasLaterWrittenChapters ? "当前正在规划历史章节，已隔离后续剧透大纲" : novel.structuredOutline,
    mappedVolumes: plannerVolumes.map((volume) => ({
      sortOrder: volume.sortOrder,
      title: volume.title,
      summary: volume.summary,
      mainPromise: volume.mainPromise,
      climax: volume.climax,
      updatedAt: volume.updatedAt,
      chapters: volume.chapters,
    })),
    bookPlan: bookPlan ? `${bookPlan.title} | ${bookPlan.objective}${bookPlan.phaseLabel ? ` | 阶段=${bookPlan.phaseLabel}` : ""}` : "无",
    arcPlans: arcPlans.length > 0
      ? arcPlans.map((plan) => `${plan.externalRef ?? "-"} ${plan.title} | ${plan.objective}${plan.phaseLabel ? ` | 阶段=${plan.phaseLabel}` : ""}`).join("\n")
      : "无",
    characters: (() => {
      const canonicalByCharacterId = new Map(
        resolvedStateDrivenContext.snapshot.characters.map((entry) => [entry.characterId, entry]),
      );
      return characters
        .map((item) => {
          const projected = canonicalByCharacterId.get(item.id);
          return `${item.id}|${item.name}|${item.role}|goal=${projected?.currentGoal ?? ""}|state=${projected?.currentState ?? ""}`;
        })
        .join("\n") || "无";
    })(),
    recentSummaries: summaries.map((item) => `${item.summary}`).join("\n") || "无",
    plotBeats: eligiblePlotBeats.map((item) => `${item.chapterOrder ?? "-"} ${item.title} ${item.content}`).join("\n") || "无",
    stateSnapshot: buildStateContextBlockFromCanonical(resolvedStateDrivenContext.snapshot),
    openAuditIssues: openAuditIssues.join("\n") || "无",
    recentDecisions: recentDecisions.map((item) => `${item.category}/${item.importance}: ${item.content}`).join("\n") || "无",
    characterDynamicsSummary: characterDynamicsContext.summary,
    characterVolumeAssignments: characterDynamicsContext.volumeAssignments,
    characterRelationStages: characterDynamicsContext.relationStages,
    characterCandidateGuards: characterDynamicsContext.candidateGuards,
    stateDrivenDirective: buildPlannerStateDrivenDirective({
      nextAction: resolvedStateDrivenContext.nextAction,
      pendingReviewProposalCount,
      openAuditIssueCount: openAuditIssues.length,
    }),
    stateDrivenGoal: plannerStateGoalText,
    defaultMetadata: [
      `planRole=${defaultMetadata.planRole ?? "progress"} | phase=${defaultMetadata.phaseLabel ?? "无"}`,
      `mustAdvance=${defaultMetadata.mustAdvance.join("；") || "无"}`,
      `mustPreserve=${defaultMetadata.mustPreserve.join("；") || "无"}`,
    ].join("\n"),
    replanContext: replanContextBlock,
    replanConflictLevelAnchors: options.replanContext
      ? buildPlannerConflictLevelAnchorContext(plannerVolumes, options.replanContext.affectedChapterOrders)
      : "无",
    storyMacroSummary: buildStoryMacroSummary(storyMacroPlan),
    currentVolumeWindow: buildCurrentVolumeWindowSummary(plannerVolumes, chapter.order),
    payoffLedgerSummary: buildPlannerPayoffLedgerContext(payoffLedger, chapter.order),
    storyModeBlock,
  });
  const output = await invokePlannerLLM({
    options,
    scopeLabel: `章节规划：第${chapter.order}章《${chapter.title}》`,
    planLevel: "chapter",
    contextBlocks,
  });
  const metadata = normalizePlanMetadata("chapter", output, {
    ...defaultMetadata,
    sourceIssueIds: options.replanContext?.sourceIssueIds ?? [],
    replannedFromPlanId: options.replanContext?.replannedFromPlanId ?? null,
  });
  const chapterStateGoal = resolvedStateDrivenContext.chapterStateGoal;
  const resolvedParticipants = resolveChapterPlanParticipants({
    outputParticipants: output.participants ?? [],
    characters,
    characterDynamicsOverview,
    chapterOrder: chapter.order,
  });

  const linkedPageChapter = await readActiveLinkedPageChapter(prisma, novelId, chapter.id).catch(() => null);
  const volumePayoffPlans = normalizeChapterPayoffPlans(linkedPageChapter?.payoffPlans ?? []);
  const validatedOutputPayoffPlans = validatePlannerPayoffPlans(output.payoffPlans ?? [], payoffLedger.items);
  // Explicit volume/page authorizations take precedence over planner suggestions on duplicate ledgerKey.
  const mergedPayoffPlans = normalizeChapterPayoffPlans([
    ...volumePayoffPlans,
    ...validatedOutputPayoffPlans,
  ]);

  return persistStoryPlan({
    novelId,
    chapterId: chapter.id,
    sourceStateSnapshotId: resolvedStateDrivenContext.snapshot.sourceSnapshotId ?? null,
    level: "chapter",
    title: output.title || chapter.title,
    objective: output.objective
      || compactText(chapterStateGoal?.summary)
      || chapter.expectation?.trim()
      || `推进第${chapter.order}章主线。`,
    targetWordCount: chapter.targetWordCount,
    participants: resolvedParticipants,
    reveals: output.reveals ?? [],
    riskNotes: takeUnique([
      ...(output.riskNotes ?? []),
      ...(resolvedStateDrivenContext.protectedSecrets.length > 0
        ? ["注意遵守角色视角保密边界，不得提前揭晓未公开隐情"]
        : []),
    ], 8),
    hookTarget: output.hookTarget || chapter.hook?.trim() || null,
    payoffPlans: mergedPayoffPlans,
    contractPayoffPlans: volumePayoffPlans,
    baseExecutionContract: {
      expectation: chapter.expectation,
      targetWordCount: chapter.targetWordCount,
      conflictLevel: anchoredVolumeChapter?.conflictLevel ?? chapter.conflictLevel,
      revealLevel: chapter.revealLevel,
      mustAvoid: chapter.mustAvoid,
      taskSheet: chapter.taskSheet,
      sceneCards: chapter.sceneCards,
      hook: chapter.hook,
      payoffPlans: volumePayoffPlans,
    },
    scenes: output.scenes ?? [],
    planRole: metadata.planRole,
    phaseLabel: metadata.phaseLabel,
    mustAdvance: takeUnique([
      ...(chapterStateGoal?.targetConflicts ?? []),
      ...metadata.mustAdvance,
    ], 8),
    mustPreserve: takeUnique([
      ...(chapterStateGoal?.targetRelationships ?? []),
      ...metadata.mustPreserve,
    ], 8),
    sourceIssueIds: metadata.sourceIssueIds,
    replannedFromPlanId: metadata.replannedFromPlanId,
  });
}
