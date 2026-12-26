import { ChapterProseLockedError, ChapterSaveConflictError } from "../coreCrud";
import { readResearchAnchors } from "../../knowledge/research";
import { readRecentChapterSummaries } from "../artifacts/persistence";
import { buildDirectorCompletionProfile } from "@novelfoundry/shared/types/directorCompletion";
import { normalizeChapterPayoffPlans } from "@novelfoundry/shared/types/canonicalState";
import { readPlanPayoffPlans } from "../../planner/plannerPersistence";
import { loadPayoffHostRuntimeState } from "../production/domain/payoffAnchorLoader";
import { mapRuntimePlan } from "./context/planning";
import { loadRecentChapterAuthorEdits } from "./context/authorEditsDiff";
import type { GenerationContextPackage } from "@novelfoundry/shared/types/chapterRuntime";
import { buildCompressionLog } from "../../../prompting/core/contextBudget";
import { prisma } from "../../../db/prisma";
import { ragServices } from "../../rag";
import { plannerService } from "../../planner/PlannerService";
import { buildChapterRagQuery } from "../NovelReferenceService";
import { NovelContinuationService } from "../NovelContinuationService";
import { parseJsonStringArray } from "../novelP0Utils";
import { StyleBindingService } from "../../styleEngine/StyleBindingService";
import { WorldContextGateway } from "../worldContext/WorldContextGateway";
import { characterDynamicsQueryService } from "../dynamics/CharacterDynamicsQueryService";
import { characterResourceLedgerService } from "../characterResource/CharacterResourceLedgerService";
import { payoffLedgerSyncService } from "../../payoff/PayoffLedgerSyncService";
import {
  buildRuntimeLedgerFromCanonical,
  buildRuntimeOpenConflictsFromCanonical,
  buildRuntimeStateSnapshotFromCanonical,
} from "../state/CanonicalStateService";
import { contextAssemblyService } from "../production/ContextAssemblyService";
import type { ChapterRuntimeRequestInput } from "./chapterRuntimeSchema";
import {
  buildPreviousChaptersSummary,
} from "./runtimeContextBlocks";
import { mapRowToPlan } from "../storyMacro/storyMacroPlanPersistence";
import {
  buildBookContractContext,
  buildNarrativeProgressHint,
  buildChapterRepairContextFromPackage,
  buildChapterReviewContext,
  buildChapterWriteContext,
  buildMacroConstraintContext,
  buildVolumeWindowContext,
  getAllContextBlocks,
  getRuntimePromptBudgetProfiles,
} from "../../../prompting/prompts/novel/chapterLayeredContext";
import { novelFactService } from "../fact/NovelFactService";
import {
  buildProtectedPayoffRedaction,
  collectWithheldSecretsForPov,
  redactProtectedPayoffList,
  redactProtectedPayoffText,
  resolveProtectedPayoffHandle,
  resolveWriterPovScope,
} from "../../../prompting/prompts/novel/context/povKnowledgePolicy";
import { fetchNovelContextRow } from "./context/novelContextLoader";
import { hasNonBlankChapterAfter } from "../../state/infrastructure/TrustedSnapshotSelector";
import {
  buildRuntimeCharacterHardFactsList,
} from "../characters/characterHardFacts";
import { NovelVolumeService } from "../volume/NovelVolumeService";
import {
  assertPageContractSynchronized,
  extractPageChapterContract,
  readActiveLinkedPageChapter,
} from "../volume/pageContract";
import { ChapterPlanJITService } from "../planning/ChapterPlanJITService";
import { ChapterRouteWindowService } from "../planning/ChapterRouteWindowService";
import {
  buildBlockingPendingReviewProposalWhere,
  loadPendingCharacterHardFactReviews,
} from "./context/pendingReviewContext";
import {
  buildProductionFoundationPrompt,
  mapRuntimeCharacterMindStates,
  mapRuntimeCharacterRoster,
  mapRuntimeOpenAuditIssues,
} from "./context/runtimeContextMapping";
import {
  buildRuntimeVolumeWindowSeed,
  resolveActiveMilestonePayoffs,
} from "./context/bookAndVolumeRewardContext";
import {
  buildOpeningConstraintHint,
  extractChapterTail,
  runtimeChapterSelect,
} from "./context/chapterSourceText";
import { resolveChapterResourceCharacterIds } from "./context/chapterParticipantSelection";

export { buildBlockingPendingReviewProposalWhere } from "./context/pendingReviewContext";
export { resolveChapterResourceCharacterIds } from "./context/chapterParticipantSelection";

export class GenerationContextAssembler {
  private readonly continuationService = new NovelContinuationService();
  private readonly worldContextGateway = new WorldContextGateway();
  private readonly styleBindingService = new StyleBindingService();
  private readonly volumeService = new NovelVolumeService();
  private readonly chapterRouteWindowService = new ChapterRouteWindowService(this.volumeService);
  private readonly chapterPlanJITService = new ChapterPlanJITService({
    ensureChapterExecutionContract: (novelId, chapterId, options) => (
      this.volumeService.ensureChapterExecutionContract(novelId, chapterId, options)
    ),
    ensureRouteWindow: (novelId, fromChapterOrder, options) => (
      this.chapterRouteWindowService.ensureRouteWindow(novelId, fromChapterOrder, options)
    ),
  });

  async assemble(
    novelId: string,
    chapterId: string,
    request: ChapterRuntimeRequestInput,
    purpose?: "write_prose",
  ): Promise<{
    novel: { id: string; title: string };
    chapter: {
      id: string;
      title: string;
      order: number;
      content: string | null;
      expectation: string | null;
      targetWordCount: number | null;
      conflictLevel: number | null;
      revealLevel: number | null;
      mustAvoid: string | null;
      taskSheet: string | null;
      sceneCards: string | null;
      hook: string | null;
    };
    contextPackage: GenerationContextPackage;
  }> {
    let [novel, chapter] = await Promise.all([
      fetchNovelContextRow(novelId),
      prisma.chapter.findFirst({
        where: { id: chapterId, novelId },
        select: runtimeChapterSelect,
      }),
    ]);

    if (!novel || !chapter) {
      throw new Error("Novel or chapter not found.");
    }

    if (purpose === "write_prose" && chapter.proseLocked) throw new ChapterProseLockedError(chapter.id);
    const initialChapterContent = chapter.content;

    const completion = buildDirectorCompletionProfile(request.targetEndChapter ?? novel.estimatedChapterCount ?? 80);

    // 懒规划 JIT：全书 autopilot 路径在 ensureChapterPlan 之前确保 task sheet 就绪。
    // JIT 生成时会注入已发生事实（factLedger），解决 task sheet 与实际前文脱节问题。
    if (request.controlPolicy?.advanceMode === "full_book_autopilot") {
      await this.chapterPlanJITService.ensureExecutionReady(novelId, chapterId, {
        min: 3,
        target: 5,
        completionProfile: completion,
        taskId: request.workflowTaskId,
        provider: request.provider,
        model: request.model,
        temperature: request.temperature,
      });
    }
    const ensuredPlan = await plannerService.ensureChapterPlan(novelId, chapterId, request);
    const refreshedChapter = await prisma.chapter.findFirst({
      where: { id: chapterId, novelId },
      select: runtimeChapterSelect,
    });
    if (!refreshedChapter) {
      throw new Error("Novel or chapter not found.");
    }
    if (purpose === "write_prose" && refreshedChapter.proseLocked) throw new ChapterProseLockedError(chapterId);
    if (purpose === "write_prose" && refreshedChapter.content !== initialChapterContent) {
      throw new ChapterSaveConflictError(
        {
          code: "CHAPTER_CONTENT_CONFLICT",
          chapterId,
          currentContent: refreshedChapter.content,
          updatedAt: new Date().toISOString(),
        },
        "章节正文在准备写作上下文期间已被修改，已中止本次生成并保留你的最新内容。",
      );
    }
    chapter = refreshedChapter;
    const linkedPageChapter = await readActiveLinkedPageChapter(prisma, novelId, chapterId);
    const confirmedChapterContract = extractPageChapterContract(linkedPageChapter);
    if (purpose === "write_prose") {
      await assertPageContractSynchronized(prisma, novelId, chapterId, linkedPageChapter, chapter);
    }
    const resourceCharacterIds = resolveChapterResourceCharacterIds({
      plan: ensuredPlan,
      characters: novel.characters,
    });
    const pendingReviewProposalCountPromise = prisma.stateChangeProposal.count({
      where: buildBlockingPendingReviewProposalWhere(novelId, chapterId),
    });
    const pendingCharacterHardFactReviewsPromise = loadPendingCharacterHardFactReviews(novelId, chapterId);
    const [
      worldContextBlock,
      pendingReviewProposalCount,
      pendingCharacterHardFactReviews,
      openAuditIssues,
      summaries,
      recentChapters,
      decisions,
      characterDynamics,
      characterMindRows,
      characterDialogueRows,
      continuationPack,
      styleContext,
      payoffLedger,
      characterResourceContext,
      hasLaterWrittenChapters,
    ] = await Promise.all([
      this.worldContextGateway.getWorldContextBlock(novelId, { purpose: "chapter" }),
      pendingReviewProposalCountPromise,
      pendingCharacterHardFactReviewsPromise,
      prisma.auditIssue.findMany({
        where: {
          status: "open",
          report: {
            is: {
              novelId,
              chapterId,
            },
          },
        },
        orderBy: [{ createdAt: "desc" }],
      }),
      readRecentChapterSummaries(novelId, chapter.order, 3),
      prisma.chapter.findMany({
        where: {
          novelId,
          order: { lt: chapter.order },
          content: { not: null },
        },
        orderBy: { order: "desc" },
        take: 1,
        select: { id: true, order: true, title: true, content: true },
      }),
      prisma.creativeDecision.findMany({
        where: {
          novelId,
          OR: [{ expiresAt: null }, { expiresAt: { gte: chapter.order } }],
        },
        orderBy: [{ importance: "asc" }, { createdAt: "desc" }],
        take: 40,
      }),
      characterDynamicsQueryService.getOverview(novelId, {
        chapterOrder: chapter.order,
      }).catch(() => null),
      prisma.characterMindSnapshot.findMany({
        where: {
          novelId, isCurrent: true,
          OR: [{ sourceChapterId: null }, { sourceChapter: { novelId, order: { lt: chapter.order } } }],
        },
        select: {
          characterId: true, currentInterpretation: true, privateIntent: true, activePlan: true,
          emotionalStance: true, actionTendency: true, decisionTrigger: true, beliefsJson: true,
          misbeliefsJson: true, evidenceJson: true, confidence: true, sourceChapterId: true,
          sourceChapter: { select: { order: true } },
        },
        orderBy: { updatedAt: "desc" },
      }),
      prisma.characterDialogueInfluence.findMany({
        where: {
          novelId,
          // 对话影响只为章节计划中真实参与的角色装配；缺少参与者时宁可不注入。
          characterId: { in: resourceCharacterIds },
          status: "active",
          targetStartChapterOrder: { lte: chapter.order },
          targetEndChapterOrder: { gte: chapter.order },
        },
        select: {
          id: true,
          characterId: true,
          summary: true,
          behaviorGuidance: true,
          emotionalGuidance: true,
          relationTension: true,
          targetStartChapterOrder: true,
          targetEndChapterOrder: true,
        },
        orderBy: [{ activatedAt: "desc" }, { updatedAt: "desc" }],
        take: 12,
      }).catch(() => []),
      this.continuationService.buildChapterContextPack(novelId),
      this.styleBindingService.resolveForGeneration({
        novelId,
        chapterId,
        taskStyleProfileId: request.taskStyleProfileId,
      }),
      payoffLedgerSyncService.getPayoffLedger(novelId, {
        chapterOrder: chapter.order,
      }),
      characterResourceLedgerService.buildContext(novelId, {
        chapterId,
        chapterOrder: chapter.order,
        ...(resourceCharacterIds.length > 0 ? { characterIds: resourceCharacterIds } : {}),
      }).catch(() => null),
      hasNonBlankChapterAfter(prisma, novelId, chapter.order),
    ]);
    const decisionChapterIds = Array.from(new Set(
      decisions.map((item) => item.chapterId).filter((id): id is string => Boolean(id)),
    ));
    const decisionChapterOrders = decisionChapterIds.length > 0
      ? new Map(
          (await prisma.chapter.findMany({
            where: { novelId, id: { in: decisionChapterIds } },
            select: { id: true, order: true },
          })).map((row) => [row.id, row.order]),
        )
      : new Map<string, number>();
    const eligibleDecisions = decisions
      .filter((item) => {
        if (!item.chapterId) {
          return true;
        }
        const sourceOrder = decisionChapterOrders.get(item.chapterId);
        return typeof sourceOrder === "number" && sourceOrder < chapter.order;
      })
      .slice(0, 12);

    const authorizedPayoffPlans = normalizeChapterPayoffPlans([
      ...(linkedPageChapter?.payoffPlans ?? []),
      ...readPlanPayoffPlans(ensuredPlan?.rawPlanJson),
    ]);
    const payoffHostState = await loadPayoffHostRuntimeState({
      novelId,
      chapterOrder: chapter.order,
    }).catch(() => ({
      retiredLedgerKeys: new Set<string>(),
      setupAnchorsByLedgerKey: new Map<string, { chapterOrder: number | null; excerpt: string }>(),
    }));
    const resolvedStateDrivenContext = await contextAssemblyService.build({
      novelId,
      chapterId,
      chapterOrder: chapter.order,
      includeCurrentChapterState: false,
      policy: request.controlPolicy,
      pendingReviewProposalCount,
      openAuditIssueCount: openAuditIssues.length,
      hasRepairableDraft: Boolean(chapter.content?.trim()),
      authorizedPayoffPlans,
      retiredLedgerKeys: payoffHostState.retiredLedgerKeys,
      setupAnchorsByLedgerKey: payoffHostState.setupAnchorsByLedgerKey,
      participantIds: resourceCharacterIds,
      participantNames: ensuredPlan?.participants ?? [],
    });
    // Phase 2 缺陷5：timelineContext 在写作路径已不消费（PR-B 已移除），
    // 停止每章构建，将 timelineContext 置 null。ChapterQualityGateService
    // 对 null 有防御处理（直接跳过 timeline 检查）。
    const canonicalState = resolvedStateDrivenContext.snapshot;

    const canonicalLedger = buildRuntimeLedgerFromCanonical(canonicalState);
    const previousChaptersSummary = buildPreviousChaptersSummary(request.previousChaptersSummary, summaries);
    const mappedOpenConflicts = buildRuntimeOpenConflictsFromCanonical(canonicalState);
    const storyMacroPlan = novel.storyMacroPlan ? mapRowToPlan(novel.storyMacroPlan) : null;
    const volumeWindow = buildVolumeWindowContext(buildRuntimeVolumeWindowSeed(
      novel.volumePlans.map((volume) => ({
        id: volume.id,
        sortOrder: volume.sortOrder,
        title: volume.title,
        summary: volume.summary,
        mainPromise: volume.mainPromise,
        openPayoffsJson: volume.openPayoffsJson,
        sourceVersion: volume.sourceVersion,
        chapters: volume.chapters,
      })),
      chapter.order,
    ));
    const activeStyleProfileId = styleContext.matchedBindings[0]?.styleProfileId?.trim()
      || styleContext.matchedBindings[0]?.styleProfile?.id?.trim()
      || request.taskStyleProfileId?.trim()
      || "";
    const novelStyleTone = novel.styleTone?.trim() || "";
    const filteredToneGuardrails = canonicalState.bookContract.toneGuardrails.filter((item) => {
      const normalized = item.trim();
      if (!normalized) {
        return false;
      }
      if (!activeStyleProfileId) {
        return true;
      }
      return !novelStyleTone || normalized !== novelStyleTone;
    });
    const bookContract = buildBookContractContext({
      completionMode: completion.mode,
      promiseScope: completion.promiseScope,
      targetChapterCount: completion.targetChapterCount,
      endingRequiredBy: completion.endingRequiredBy,
      title: canonicalState.bookContract.title,
      genre: canonicalState.bookContract.genre ?? null,
      targetAudience: canonicalState.bookContract.targetAudience ?? novel.targetAudience,
      sellingPoint: canonicalState.bookContract.sellingPoint ?? novel.bookSellingPoint,
      first30ChapterPromise: canonicalState.bookContract.first30ChapterPromise ?? novel.first30ChapterPromise,
      narrativePov: novel.narrativePov,
      pacePreference: novel.pacePreference,
      emotionIntensity: novel.emotionIntensity,
      toneGuardrails: filteredToneGuardrails.length > 0
        ? filteredToneGuardrails
        : (!activeStyleProfileId && novelStyleTone ? [novelStyleTone] : []),
      hardConstraints: canonicalState.bookContract.hardConstraints.length > 0
        ? canonicalState.bookContract.hardConstraints
        : storyMacroPlan?.constraints ?? [],
      readingPromise: novel.bookContract?.readingPromise,
      protagonistFantasy: novel.bookContract?.protagonistFantasy,
      coreSellingPoint: novel.bookContract?.coreSellingPoint,
      chapter3Payoff: novel.bookContract?.chapter3Payoff,
      chapter10Payoff: novel.bookContract?.chapter10Payoff,
      chapter30Payoff: novel.bookContract?.chapter30Payoff,
      escalationLadder: novel.bookContract?.escalationLadder,
      relationshipMainline: novel.bookContract?.relationshipMainline,
      activeMilestonePayoffs: resolveActiveMilestonePayoffs({
        chapterOrder: chapter.order,
        chapter3Payoff: novel.bookContract?.chapter3Payoff,
        chapter10Payoff: novel.bookContract?.chapter10Payoff,
        chapter30Payoff: novel.bookContract?.chapter30Payoff,
      }),
    });
    const macroConstraints = buildMacroConstraintContext(storyMacroPlan);
    const productionFoundationPrompt = buildProductionFoundationPrompt(novel);
    const mappedPlan = mapRuntimePlan(ensuredPlan);
    const mappedStateSnapshot = buildRuntimeStateSnapshotFromCanonical(canonicalState);
    const mappedCharacterRoster = mapRuntimeCharacterRoster({
      novelCharacters: novel.characters,
      canonicalState,
      hasLaterWrittenChapters,
    });
    const mappedCharacterHardFacts = buildRuntimeCharacterHardFactsList(
      mappedCharacterRoster,
      pendingCharacterHardFactReviews,
    );
    const characterMindStates = mapRuntimeCharacterMindStates(characterMindRows);
    const characterDialogueGuidances = characterDialogueRows.map((item) => ({
      influenceId: item.id,
      characterId: item.characterId,
      summary: item.summary,
      behaviorGuidance: item.behaviorGuidance,
      emotionalGuidance: item.emotionalGuidance,
      relationTension: item.relationTension,
      targetStartChapterOrder: item.targetStartChapterOrder,
      targetEndChapterOrder: item.targetEndChapterOrder,
    }));
    const mappedCreativeDecisions = eligibleDecisions.map((item) => ({
      id: item.id,
      chapterId: item.chapterId ?? null,
      category: item.category,
      content: item.content,
      importance: item.importance,
      expiresAt: item.expiresAt ?? null,
      sourceType: item.sourceType ?? null,
      sourceRefId: item.sourceRefId ?? null,
      createdAt: item.createdAt.toISOString(),
      updatedAt: item.updatedAt.toISOString(),
    }));
    const mappedOpenAuditIssues = mapRuntimeOpenAuditIssues({
      openAuditIssues,
      payoffLedgerItems: payoffLedger.items,
      characterResourceContext,
      novelId,
      chapterId,
      chapterOrder: chapter.order,
    });
    const runtimeContinuation = {
      enabled: continuationPack.enabled,
      sourceType: continuationPack.sourceType,
      sourceId: continuationPack.sourceId,
      sourceTitle: continuationPack.sourceTitle,
      systemRule: continuationPack.systemRule,
      humanBlock: continuationPack.humanBlock,
      antiCopyCorpus: continuationPack.antiCopyCorpus,
    } satisfies GenerationContextPackage["continuation"];

    const previousChapterTail = extractChapterTail(recentChapters[0]?.content);

    const storyWorldSlice = worldContextBlock?.rawSlice ?? null;
    const openingHint = await buildOpeningConstraintHint(novelId, chapter.order);

    // Phase 2 缺陷6：合并 baseContextPackage 与 contextPackage 为单一构建。
    // 先用占位值构建 chapterWriteContext，再后置填充派生字段，消除字段手抄两遍。
    const sharedFields = {
      chapter: {
        id: chapter.id,
        title: chapter.title,
        order: chapter.order,
        content: chapter.content ?? null,
        expectation: chapter.expectation ?? null,
        targetWordCount: chapter.targetWordCount ?? null,
        conflictLevel: chapter.conflictLevel ?? null,
        revealLevel: chapter.revealLevel ?? null,
        mustAvoid: chapter.mustAvoid ?? null,
        taskSheet: chapter.taskSheet ?? null,
        sceneCards: chapter.sceneCards ?? null,
        hook: chapter.hook ?? null,
        supportingContextText: "",
      },
      plan: mappedPlan,
      confirmedChapterContract,
      narrativeProgressHint: buildNarrativeProgressHint(
        chapter.order,
        novel.estimatedChapterCount,
      ),
      canonicalState,
      nextAction: resolvedStateDrivenContext.nextAction,
      chapterStateGoal: resolvedStateDrivenContext.chapterStateGoal,
      protectedSecrets: resolvedStateDrivenContext.protectedSecrets,
      pendingReviewProposalCount,
      stateSnapshot: mappedStateSnapshot,
      openConflicts: mappedOpenConflicts,
      storyWorldSlice,
      characterDynamics,
      characterMindStates,
      characterDialogueGuidances,
      characterRoster: mappedCharacterRoster,
      characterHardFacts: mappedCharacterHardFacts,
      creativeDecisions: mappedCreativeDecisions,
      openAuditIssues: mappedOpenAuditIssues,
      previousChaptersSummary,
      previousChapterTail,
      openingHint,
      continuation: runtimeContinuation,
      styleContext,
      bookContract,
      macroConstraints,
      volumeWindow,
      ledgerPendingItems: canonicalLedger.ledgerPendingItems,
      ledgerUrgentItems: canonicalLedger.ledgerUrgentItems,
      ledgerOverdueItems: canonicalLedger.ledgerOverdueItems,
      ledgerSummary: canonicalLedger.ledgerSummary,
      // Phase 2 缺陷5：timelineContext 停止构建，写作路径已不消费
      timelineContext: null,
      characterResourceContext,
      contextGatingDecisions: [] as GenerationContextPackage["contextGatingDecisions"],
      chapterChangeFlags: {
        introducedPayoff: false,
        payoffResolutionSignal: false,
        relationshipShiftSignal: false,
        majorStateShiftSignal: false,
      },
      tokenBudgetPolicy: {
        chapterBudgetProfile: "balanced" as const,
        stageTokenCap: {
          writer: 2600,
          light_audit: 900,
          full_audit: 2600,
          repair: 2200,
        },
        retryCap: {
          full_audit: 1,
          repair: 1,
        },
        auditMode: "light" as const,
      },
      promptBudgetProfiles: getRuntimePromptBudgetProfiles(),
    };

    // buildChapterWriteContext 仅需稳定字段，用 sharedFields + 占位派生字段构建
    const chapterWriteContext = buildChapterWriteContext({
      bookContract,
      productionFoundationPrompt,
      macroConstraints,
      volumeWindow,
      povCharacterId: request.povCharacterId ?? null,
      contextPackage: {
        ...sharedFields,
        ragContext: "",
        chapterMission: null,
        chapterWriteContext: null,
        chapterReviewContext: null,
        chapterRepairContext: null,
      },
    });

    chapterWriteContext.researchAnchors = await readResearchAnchors(novelId);
    chapterWriteContext.authorEditsNote = await loadRecentChapterAuthorEdits(prisma, {
      novelId,
      recentChapters,
    }).catch(() => null);

    // 填充事实账本：读取已发生不可逆事实，注入 completedMilestones
    try {
      const factEntries = await novelFactService.listForChapter({
        novelId,
        beforeChapterOrder: chapter.order,
      });
      if (factEntries.length > 0) {
        chapterWriteContext.completedMilestones = factEntries.map((entry) => entry.text);
      }
    } catch (error) {
      console.warn("[context-assembler] fact ledger read failed, completedMilestones will be empty", {
        novelId,
        chapterOrder: chapter.order,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const partialPackageForReview = {
      ...sharedFields,
      ragContext: "",
      chapterMission: chapterWriteContext.chapterMission,
      chapterWriteContext,
      chapterReviewContext: null,
      chapterRepairContext: null,
    };
    const chapterReviewContext = buildChapterReviewContext(chapterWriteContext, partialPackageForReview);
    const chapterRepairContext = buildChapterRepairContextFromPackage({
      ...partialPackageForReview,
      chapterReviewContext,
    }, []);

    // Retrieve knowledge-base context using a mission-aware query so the recall
    // matches what this chapter is actually trying to do. Built after the
    // chapter write context so the query can fold in the chapter mission and
    // the participating characters rather than only the outline title/summary.
    const ragPovScope = resolveWriterPovScope(chapterWriteContext);
    const { withheldSecrets: ragWithheldSecrets } = collectWithheldSecretsForPov({
      povScope: ragPovScope,
      protectedSecrets: chapterWriteContext.protectedSecrets,
      scopedSecrets: chapterWriteContext.scopedSecrets,
    });
    const ragPayoffRedaction = buildProtectedPayoffRedaction(chapterWriteContext, ragWithheldSecrets);
    const ragQuery = buildChapterRagQuery({
      chapterOrder: chapter.order,
      novelTitle: novel.title,
      chapterTitle: redactProtectedPayoffText(chapterWriteContext.chapterMission.title, ragWithheldSecrets, ragPayoffRedaction),
      objective: redactProtectedPayoffText(chapterWriteContext.chapterMission.objective, ragWithheldSecrets, ragPayoffRedaction),
      expectation: redactProtectedPayoffText(chapterWriteContext.chapterMission.expectation, ragWithheldSecrets, ragPayoffRedaction),
      mustAdvance: redactProtectedPayoffList(chapterWriteContext.chapterMission.mustAdvance, ragWithheldSecrets, ragPayoffRedaction),
      targetConflicts: redactProtectedPayoffList(chapterWriteContext.chapterStateGoal?.targetConflicts ?? [], ragWithheldSecrets, ragPayoffRedaction),
      payoffTitles: chapterWriteContext.payoffDirectives
        .filter((item) => item.operation !== "forbid" && !item.forbiddenReveal && !resolveProtectedPayoffHandle(item, ragPayoffRedaction))
        .map((item) => redactProtectedPayoffText(item.title, ragWithheldSecrets, ragPayoffRedaction))
        .filter(Boolean),
      participantNames: ((chapterWriteContext.plannedCast?.characters.length || chapterWriteContext.plannedCast?.unresolved.length)
        ? chapterWriteContext.plannedCast.characters : chapterWriteContext.participants).map((participant) => participant.name),
      structuredOutline: novel.structuredOutline ?? null,
    });
    let ragText = "";
    const recentChapterIds = recentChapters
      .map((item) => item.id)
      .filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    try {
      ragText = await ragServices.hybridRetrievalService.buildContextBlock(ragQuery, {
        novelId,
        purpose: "chapter_writing",
        currentChapterOrder: chapter.order,
        maxChapterOrder: Math.max(0, chapter.order - 1),
        excludeChapterIds: recentChapterIds,
        strictKnowledgeBindings: true,
      });
    } catch {
      ragText = "";
    }

    // Phase 2 缺陷6：用 sharedFields 展开，只补充派生字段，消除两遍手抄
    const contextPackage: GenerationContextPackage = {
      ...sharedFields,
      ragContext: ragText,
      chapterMission: chapterWriteContext.chapterMission,
      chapterWriteContext,
      chapterReviewContext,
      chapterRepairContext,
    };
    const compressionLog = buildCompressionLog(
      contextPackage.chapterWriteContext ? getAllContextBlocks(contextPackage) : [],
      2600,
    );
    console.debug("[ctx-budget]", compressionLog);

    return {
      novel: { id: novel.id, title: novel.title },
      chapter: {
        id: chapter.id,
        title: chapter.title,
        order: chapter.order,
        content: chapter.content ?? null,
        expectation: chapter.expectation ?? null,
        targetWordCount: chapter.targetWordCount ?? null,
        conflictLevel: chapter.conflictLevel ?? null,
        revealLevel: chapter.revealLevel ?? null,
        mustAvoid: chapter.mustAvoid ?? null,
        taskSheet: chapter.taskSheet ?? null,
        sceneCards: chapter.sceneCards ?? null,
        hook: chapter.hook ?? null,
      },
      contextPackage,
    };
  }

}
