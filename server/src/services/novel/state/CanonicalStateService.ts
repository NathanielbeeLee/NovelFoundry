import { currentChapterSummary } from "../artifacts/sourcePolicy";
import type {
  CanonicalStateSnapshot,
  CanonicalTimelineEventState,
} from "@novelfoundry/shared/types/canonicalState";
import type { GenerationContextPackage } from "@novelfoundry/shared/types/chapterRuntime";
import { artifactPrisma as prisma, currentChapterSource } from "../artifacts/persistence";
import { hasNonBlankChapterAfter } from "../../state/infrastructure/TrustedSnapshotSelector";
import { loadFoldedHistoricalState } from "../../state/folding";
import { collectPayoffReferencedChapterIds, projectPayoffRowsForChapterOrder } from "../../payoff/domain/payoffTemporalScope";
import { characterResourceLedgerService } from "../characterResource/CharacterResourceLedgerService";

function compactText(value: string | null | undefined, fallback = ""): string {
  return String(value ?? "").replace(/\s+/g, " ").trim() || fallback;
}

function parseStringArray(value: string | null | undefined): string[] {
  if (!value?.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.map((item) => String(item ?? "").trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function takeUnique(items: Array<string | null | undefined>, limit = items.length): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const item of items) {
    const normalized = compactText(item);
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    next.push(normalized);
    if (next.length >= limit) {
      break;
    }
  }
  return next;
}

function buildNarrativePhase(input: {
  overdueCount: number;
  urgentCount: number;
  conflictCount: number;
  chapterGoal: string;
}): string {
  if (input.overdueCount > 0) {
    return "payoff_pressure";
  }
  if (input.urgentCount > 0) {
    return "payoff_due";
  }
  if (input.conflictCount > 0) {
    return "conflict_active";
  }
  if (input.chapterGoal.trim()) {
    return "chapter_progression";
  }
  return "steady_progression";
}

export interface CanonicalStateScope {
  chapterId?: string;
  chapterOrder?: number;
  includeCurrentChapterState?: boolean;
  timelineWindow?: number;
}

interface CanonicalStateServiceDeps {
  now?: () => Date;
}

export class CanonicalStateService {
  private readonly now: () => Date;

  constructor(deps: CanonicalStateServiceDeps = {}) {
    this.now = deps.now ?? (() => new Date());
  }

  async getSnapshot(novelId: string, scope: CanonicalStateScope = {}): Promise<CanonicalStateSnapshot> {
    const chapterOrder = scope.chapterOrder ?? await this.resolveChapterOrder(novelId, scope.chapterId);
    const includeCurrent = scope.includeCurrentChapterState === true;
    const temporalUpperBound = typeof chapterOrder === "number"
      ? (includeCurrent ? chapterOrder : chapterOrder - 1)
      : undefined;

    const [
      novel,
      latestSnapshot,
      relationStages,
      openConflicts,
      payoffItems,
      characterResourceItems,
      timelineRows,
      currentChapter,
      hasLaterWrittenChapters,
    ] = await Promise.all([
      prisma.novel.findUnique({
        where: { id: novelId },
        include: {
          genre: { select: { name: true } },
          world: true,
          bookContract: true,
          characters: {
            orderBy: { createdAt: "asc" },
            select: {
              id: true,
              name: true,
              role: true,
              currentGoal: true,
              currentState: true,
              secret: true,
            },
          },
          volumePlans: {
            orderBy: { sortOrder: "asc" },
            include: {
              chapters: {
                orderBy: { chapterOrder: "asc" },
                select: { chapterOrder: true },
              },
            },
          },
        },
      }),
      loadFoldedHistoricalState({
        novelId,
        ...(typeof chapterOrder === "number"
          ? { beforeChapterOrder: chapterOrder, includeCurrentChapter: includeCurrent }
          : {}),
        db: prisma,
      }),
      prisma.characterRelationStage.findMany({
        where: {
          novelId,
          ...(typeof temporalUpperBound === "number"
            ? {
                OR: [
                  { chapterId: { not: null }, chapter: { is: { order: { lte: temporalUpperBound } } } },
                  {
                    chapterId: null,
                    OR: [
                      { chapterOrder: null },
                      { chapterOrder: { lte: temporalUpperBound } },
                    ],
                  },
                ],
              }
            : { isCurrent: true }),
        },
        include: {
          sourceCharacter: { select: { name: true } },
          targetCharacter: { select: { name: true } },
          chapter: { select: { order: true } },
        },
        orderBy: [{ updatedAt: "desc" }],
      }),
      prisma.openConflict.findMany({
        where: {
          novelId,
          status: "open",
          ...(typeof chapterOrder === "number"
            ? {
                OR: [
                  { chapter: { is: null } },
                  {
                    chapter: {
                      is: {
                        order: includeCurrent ? { lte: chapterOrder } : { lt: chapterOrder },
                      },
                    },
                  },
                ],
              }
            : {}),
        },
        orderBy: [{ updatedAt: "desc" }],
        take: 12,
      }),
      prisma.payoffLedgerItem.findMany({
        where: {
          novelId,
          ...(typeof temporalUpperBound === "number"
            ? {
                OR: [
                  { firstSeenChapterOrder: null },
                  { firstSeenChapterOrder: { lte: temporalUpperBound } },
                ],
              }
            : {}),
        },
        orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
      }),
      characterResourceLedgerService.listResources(novelId, {
        ...(typeof temporalUpperBound === "number" ? { beforeChapterOrder: temporalUpperBound } : {}),
      }).catch((error) => { if (currentChapterSource()) throw error; return []; }),
      prisma.chapter.findMany({
        where: {
          novelId,
          ...(typeof chapterOrder === "number"
            ? { order: includeCurrent ? { lte: chapterOrder } : { lt: chapterOrder } }
            : {}),
        },
        orderBy: { order: "desc" },
        take: Math.max(1, Math.min(scope.timelineWindow ?? 6, 12)),
        include: {
          chapterSummary: true,
          facts: {
            orderBy: { createdAt: "asc" },
            take: 6,
          },
        },
      }).then((rows) => rows.map((row) => ({ ...row, chapterSummary: currentChapterSummary(row.content, row.chapterSummary) }))),
      scope.chapterId
        ? prisma.chapter.findFirst({
            where: { id: scope.chapterId, novelId },
            select: { id: true, order: true, title: true, expectation: true },
          })
        : Promise.resolve(null),
      typeof chapterOrder === "number"
        ? hasNonBlankChapterAfter(prisma, novelId, chapterOrder)
        : Promise.resolve(false),
    ]);

    if (!novel) {
      throw new Error("小说不存在。");
    }

    const effectiveRelationStages = typeof temporalUpperBound === "number"
      ? (() => {
          const sorted = relationStages.slice().sort((left, right) => {
            const leftOrder = left.chapter?.order ?? left.chapterOrder ?? -1;
            const rightOrder = right.chapter?.order ?? right.chapterOrder ?? -1;
            if (rightOrder !== leftOrder) return rightOrder - leftOrder;
            return right.updatedAt.getTime() - left.updatedAt.getTime();
          });
          const latestByPair = new Map<string, typeof relationStages[number]>();
          for (const stage of sorted) {
            const pairKey = `${stage.sourceCharacterId}:${stage.targetCharacterId}`;
            if (!latestByPair.has(pairKey)) {
              latestByPair.set(pairKey, stage);
            }
          }
          return Array.from(latestByPair.values());
        })()
      : relationStages;

    const projectedPayoffItems = await (async () => {
      if (typeof temporalUpperBound !== "number") {
        return payoffItems;
      }
      const refChapterIds = collectPayoffReferencedChapterIds(payoffItems);
      const chapterOrderMap = refChapterIds.length > 0
        ? new Map(
            (await prisma.chapter.findMany({
              where: { novelId, id: { in: refChapterIds } },
              select: { id: true, order: true },
            })).map((ch) => [ch.id, ch.order]),
          )
        : new Map<string, number>();
      return projectPayoffRowsForChapterOrder(payoffItems, temporalUpperBound, chapterOrderMap);
    })();

    const activeVolume = typeof chapterOrder === "number"
      ? novel.volumePlans.find((volume) => volume.chapters.some((chapter) => chapter.chapterOrder === chapterOrder))
      : null;
    const snapshotCharacterStates = new Map(
      (latestSnapshot?.characterStates ?? []).map((item) => [item.characterId, item]),
    );
    const latestTimelineByCharacter = new Map<string, string>();
    for (const chapter of timelineRows) {
      for (const fact of chapter.facts) {
        const content = compactText(fact.content);
        if (!content) {
          continue;
        }
        for (const character of novel.characters) {
          if (!latestTimelineByCharacter.has(character.id) && content.includes(character.name)) {
            latestTimelineByCharacter.set(character.id, content);
          }
        }
      }
    }

    const characters = novel.characters.map((character) => {
      const state = snapshotCharacterStates.get(character.id);
      const relatedStages = effectiveRelationStages.filter((item) => (
        item.sourceCharacterId === character.id || item.targetCharacterId === character.id
      ));
      const characterResources = characterResourceItems.filter((item) => (
        item.holderCharacterId === character.id || item.ownerCharacterId === character.id
      ));
      return {
        characterId: character.id,
        name: character.name,
        role: character.role,
        currentGoal: compactText(state?.currentGoal)
          || (!hasLaterWrittenChapters ? compactText(character.currentGoal) : "")
          || null,
        currentState: compactText(state?.summary)
          || (!hasLaterWrittenChapters ? compactText(character.currentState) : "")
          || null,
        currentPressure: state?.stressLevel != null ? `stress=${state.stressLevel}` : null,
        currentSecret: compactText(state?.secretExposure)
          || (!hasLaterWrittenChapters ? compactText(character.secret) : "")
          || null,
        emotion: compactText(state?.emotion) || null,
        knownFacts: parseStringArray(state?.knownFactsJson),
        relationStageLabels: takeUnique(relatedStages.map((item) => item.stageLabel), 4),
        resources: characterResourceLedgerService.buildCharacterSummaries(characterResources),
        summary: compactText(state?.summary) || null,
        lastEventSummary: latestTimelineByCharacter.get(character.id) ?? null,
      };
    });

    const pendingPayoffs = projectedPayoffItems
      .filter((item) => item.currentStatus === "setup" || item.currentStatus === "hinted" || item.currentStatus === "pending_payoff")
      .map((item) => ({
        id: item.id,
        ledgerKey: item.ledgerKey,
        title: item.title,
        summary: item.summary,
        scopeType: item.scopeType,
        currentStatus: item.currentStatus,
        targetStartChapterOrder: item.targetStartChapterOrder,
        targetEndChapterOrder: item.targetEndChapterOrder,
        firstSeenChapterOrder: item.firstSeenChapterOrder,
        lastTouchedChapterOrder: item.lastTouchedChapterOrder,
        lastTouchedChapterId: item.lastTouchedChapterId,
        setupChapterId: item.setupChapterId,
        payoffChapterId: item.payoffChapterId,
        statusReason: item.statusReason,
        confidence: item.confidence,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
      }));
    const urgentPayoffs = pendingPayoffs.filter((item) => typeof item.targetEndChapterOrder === "number"
      && typeof chapterOrder === "number"
      && item.targetEndChapterOrder <= chapterOrder + 1);
    const overduePayoffs = projectedPayoffItems
      .filter((item) => item.currentStatus === "overdue")
      .map((item) => ({
        id: item.id,
        ledgerKey: item.ledgerKey,
        title: item.title,
        summary: item.summary,
        scopeType: item.scopeType,
        currentStatus: item.currentStatus,
        targetStartChapterOrder: item.targetStartChapterOrder,
        targetEndChapterOrder: item.targetEndChapterOrder,
        firstSeenChapterOrder: item.firstSeenChapterOrder,
        lastTouchedChapterOrder: item.lastTouchedChapterOrder,
        lastTouchedChapterId: item.lastTouchedChapterId,
        setupChapterId: item.setupChapterId,
        payoffChapterId: item.payoffChapterId,
        statusReason: item.statusReason,
        confidence: item.confidence,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
      }));

    const characterNameById = new Map(novel.characters.map((ch) => [ch.id, ch.name]));
    const publicKnowledge = takeUnique(
      latestSnapshot?.informationStates
        ?.filter((item) => item.holderType === "reader" || item.holderType === "public")
        .map((item) => item.fact) ?? [],
      10,
    );
    const publicKnowledgeSet = new Set(publicKnowledge.map((fact) => fact.toLowerCase()));
    const scopedSecretMap = new Map<string, { holderCharacterId: string | null; holderCharacterName: string | null; fact: string; status: string }>();
    for (const item of latestSnapshot?.informationStates ?? []) {
      if (item.holderType !== "character") continue;
      const fact = compactText(item.fact);
      if (!fact || publicKnowledgeSet.has(fact.toLowerCase())) continue;
      const holderId = item.holderRefId ?? null;
      const key = `${holderId ?? ""}:${fact.toLowerCase()}`;
      scopedSecretMap.set(key, {
        holderCharacterId: holderId,
        holderCharacterName: holderId ? (characterNameById.get(holderId) ?? null) : null,
        fact,
        status: item.status || "contained",
      });
    }
    if (!hasLaterWrittenChapters) {
      for (const character of novel.characters) {
        const secret = compactText(character.secret);
        if (!secret || publicKnowledgeSet.has(secret.toLowerCase())) continue;
        const key = `${character.id}:${secret.toLowerCase()}`;
        if (!scopedSecretMap.has(key)) {
          scopedSecretMap.set(key, {
            holderCharacterId: character.id,
            holderCharacterName: character.name,
            fact: secret,
            status: "contained",
          });
        }
      }
    }
    // Keep ALL scoped secrets and hidden knowledge unclipped so host authorization
    // and POV redaction never lose protection for secret #7+.
    const scopedSecrets = Array.from(scopedSecretMap.values());
    const hiddenKnowledge = takeUnique(scopedSecrets.map((item) => item.fact), scopedSecrets.length);
    const foldedLongTermFacts = takeUnique([
      ...publicKnowledge,
      ...characters.flatMap((ch) => ch.knownFacts.map((fact) => `${ch.name}：${fact}`)),
    ], 12);
    const suspenseThreads = takeUnique([
      ...latestSnapshot?.foreshadowStates.map((item) => `${item.title}(${item.status})`) ?? [],
      ...overduePayoffs.map((item) => item.title),
      ...urgentPayoffs.map((item) => item.title),
    ], 8);

    const timeline = timelineRows
      .slice()
      .reverse()
      .map((chapter): CanonicalTimelineEventState => ({
        chapterId: chapter.id,
        chapterOrder: chapter.order,
        title: chapter.title,
        summary: compactText(chapter.chapterSummary?.summary, "无当前正文摘要"),
        participants: takeUnique(
          novel.characters
            .filter((character) => (chapter.chapterSummary?.characterStates ?? "").includes(character.name))
            .map((character) => character.name),
          5,
        ),
        consequences: takeUnique(chapter.facts.map((fact) => fact.content), 4),
      }));

    const chapterGoal = compactText(currentChapter?.expectation) || compactText(latestSnapshot?.summary);

    return {
      novelId,
      sourceSnapshotId: latestSnapshot?.id ?? null,
      scopeLabel: typeof chapterOrder === "number" ? `chapter:${chapterOrder}` : "novel",
      bookContract: {
        title: novel.title,
        genre: novel.genre?.name ?? null,
        targetAudience: novel.targetAudience ?? null,
        sellingPoint: novel.bookSellingPoint ?? null,
        first30ChapterPromise: novel.first30ChapterPromise ?? null,
        readingPromise: novel.bookContract?.readingPromise ?? null,
        protagonistFantasy: novel.bookContract?.protagonistFantasy ?? null,
        coreSellingPoint: novel.bookContract?.coreSellingPoint ?? null,
        chapter3Payoff: novel.bookContract?.chapter3Payoff ?? null,
        chapter10Payoff: novel.bookContract?.chapter10Payoff ?? null,
        chapter30Payoff: novel.bookContract?.chapter30Payoff ?? null,
        escalationLadder: novel.bookContract?.escalationLadder ?? null,
        relationshipMainline: novel.bookContract?.relationshipMainline ?? null,
        toneGuardrails: takeUnique([novel.styleTone], 1),
        hardConstraints: takeUnique(parseStringArray(novel.bookContract?.absoluteRedLinesJson), 8),
      },
      worldState: novel.world ? {
        worldId: novel.world.id,
        name: novel.world.name,
        summary: compactText(novel.world.description)
          || compactText(novel.world.background)
          || compactText(novel.world.conflicts)
          || null,
        rules: takeUnique([
          novel.world.axioms,
          novel.world.magicSystem,
          novel.world.technology,
          novel.world.politics,
          novel.world.religions,
        ], 6),
        forces: takeUnique([
          novel.world.factions,
          novel.world.politics,
          novel.world.races,
        ], 6),
        locations: takeUnique([
          novel.world.geography,
          novel.world.history,
        ], 6),
        tabooRules: takeUnique([
          novel.world.axioms,
          novel.world.conflicts,
        ], 4),
        currentSituation: compactText(novel.world.conflicts) || null,
      } : null,
      characters,
      narrative: {
        currentVolumeId: activeVolume?.id ?? null,
        currentVolumeTitle: activeVolume?.title ?? null,
        currentChapterId: currentChapter?.id ?? null,
        currentChapterOrder: currentChapter?.order ?? chapterOrder ?? null,
        currentChapterGoal: chapterGoal || null,
        currentPhase: buildNarrativePhase({
          overdueCount: overduePayoffs.length,
          urgentCount: urgentPayoffs.length,
          conflictCount: openConflicts.length,
          chapterGoal,
        }),
        openConflicts: openConflicts.map((item) => ({
          id: item.id,
          title: item.title,
          summary: item.summary,
          conflictType: item.conflictType,
          severity: item.severity,
          status: item.status,
          resolutionHint: item.resolutionHint,
          lastSeenChapterOrder: item.lastSeenChapterOrder,
          createdAt: item.createdAt.toISOString(),
          updatedAt: item.updatedAt.toISOString(),
        })),
        pendingPayoffs,
        urgentPayoffs,
        overduePayoffs,
        publicKnowledge,
        hiddenKnowledge,
        scopedSecrets,
        foldedLongTermFacts,
        suspenseThreads,
      },
      timeline,
      createdAt: this.now().toISOString(),
    };
  }

  private async resolveChapterOrder(novelId: string, chapterId?: string): Promise<number | undefined> {
    if (!chapterId) {
      return undefined;
    }
    const chapter = await prisma.chapter.findFirst({
      where: { id: chapterId, novelId },
      select: { order: true },
    });
    return chapter?.order;
  }
}

export const canonicalStateService = new CanonicalStateService();

export function buildRuntimeStateSnapshotFromCanonical(
  snapshot: CanonicalStateSnapshot,
): GenerationContextPackage["stateSnapshot"] {
  return {
    id: snapshot.sourceSnapshotId ?? `canonical:${snapshot.novelId}:${snapshot.scopeLabel}`,
    novelId: snapshot.novelId,
    sourceChapterId: snapshot.narrative.currentChapterId ?? null,
    summary: [
      snapshot.narrative.currentChapterGoal ? `chapter-goal=${snapshot.narrative.currentChapterGoal}` : "",
      ...snapshot.characters
        .slice(0, 3)
        .map((item) => [item.name, item.currentGoal, item.currentState].filter(Boolean).join(" | ")),
      ...snapshot.narrative.publicKnowledge.slice(0, 2).map((item) => `reader-knows=${item}`),
    ].filter(Boolean).join("\n"),
    rawStateJson: JSON.stringify(snapshot),
    characterStates: snapshot.characters.map((item) => ({
      characterId: item.characterId,
      currentGoal: item.currentGoal ?? null,
      emotion: item.emotion ?? null,
      summary: item.summary ?? item.currentState ?? null,
    })),
    relationStates: [],
    informationStates: [
      ...snapshot.narrative.publicKnowledge.map((fact) => ({
        holderType: "reader",
        holderRefId: null,
        fact,
        status: "known",
        summary: null,
      })),
      ...(snapshot.narrative.scopedSecrets && snapshot.narrative.scopedSecrets.length > 0
        ? snapshot.narrative.scopedSecrets.map((secret) => ({
            holderType: "character",
            holderRefId: secret.holderCharacterId ?? null,
            fact: secret.fact,
            status: secret.status || "contained",
            summary: null,
          }))
        : snapshot.narrative.hiddenKnowledge.map((fact) => ({
            holderType: "character",
            holderRefId: null,
            fact,
            status: "contained",
            summary: null,
          }))),
    ],
    foreshadowStates: snapshot.narrative.suspenseThreads.map((item) => ({
      title: item,
      summary: null,
      status: "tracked",
      setupChapterId: null,
      payoffChapterId: null,
    })),
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.createdAt,
  };
}

export function buildRuntimeOpenConflictsFromCanonical(
  snapshot: CanonicalStateSnapshot,
): GenerationContextPackage["openConflicts"] {
  return snapshot.narrative.openConflicts.map((item) => ({
    id: item.id,
    novelId: snapshot.novelId,
    chapterId: snapshot.narrative.currentChapterId ?? null,
    sourceSnapshotId: snapshot.sourceSnapshotId ?? null,
    sourceIssueId: null,
    sourceType: "canonical_state",
    conflictType: item.conflictType,
    conflictKey: item.id,
    title: item.title,
    summary: item.summary,
    severity: item.severity,
    status: item.status,
    evidence: [],
    affectedCharacterIds: [],
    resolutionHint: item.resolutionHint ?? null,
    lastSeenChapterOrder: item.lastSeenChapterOrder ?? null,
    createdAt: item.createdAt ?? snapshot.createdAt,
    updatedAt: item.updatedAt ?? snapshot.createdAt,
  }));
}

export function buildRuntimeLedgerFromCanonical(
  snapshot: CanonicalStateSnapshot,
): Pick<GenerationContextPackage, "ledgerPendingItems" | "ledgerUrgentItems" | "ledgerOverdueItems" | "ledgerSummary"> {
  const toRuntimeItem = (item: CanonicalStateSnapshot["narrative"]["pendingPayoffs"][number]) => ({
    id: item.id,
    novelId: snapshot.novelId,
    ledgerKey: item.ledgerKey,
    title: item.title,
    summary: item.summary,
    scopeType: (item.scopeType as "book" | "volume" | "chapter" | null) ?? "book",
    currentStatus: (item.currentStatus as "setup" | "hinted" | "pending_payoff" | "paid_off" | "failed" | "overdue"),
    targetStartChapterOrder: item.targetStartChapterOrder ?? null,
    targetEndChapterOrder: item.targetEndChapterOrder ?? null,
    firstSeenChapterOrder: item.firstSeenChapterOrder ?? null,
    lastTouchedChapterOrder: item.lastTouchedChapterOrder ?? null,
    lastTouchedChapterId: item.lastTouchedChapterId ?? null,
    setupChapterId: item.setupChapterId ?? null,
    payoffChapterId: item.payoffChapterId ?? null,
    lastSnapshotId: snapshot.sourceSnapshotId ?? null,
    sourceRefs: [],
    evidence: [],
    riskSignals: [],
    statusReason: item.statusReason ?? null,
    confidence: item.confidence ?? null,
    createdAt: item.createdAt ?? snapshot.createdAt,
    updatedAt: item.updatedAt ?? snapshot.createdAt,
  });
  const pendingItems = snapshot.narrative.pendingPayoffs.map((item) => toRuntimeItem(item));
  const urgentItems = snapshot.narrative.urgentPayoffs.map((item) => toRuntimeItem(item));
  const overdueItems = snapshot.narrative.overduePayoffs.map((item) => toRuntimeItem(item));
  return {
    ledgerPendingItems: pendingItems,
    ledgerUrgentItems: urgentItems,
    ledgerOverdueItems: overdueItems,
    ledgerSummary: {
      totalCount: pendingItems.length + overdueItems.length,
      pendingCount: pendingItems.length,
      urgentCount: urgentItems.length,
      overdueCount: overdueItems.length,
      paidOffCount: 0,
      failedCount: 0,
      updatedAt: snapshot.createdAt,
    },
  };
}

export function buildStateContextBlockFromCanonical(snapshot: CanonicalStateSnapshot): string {
  const characterLines = snapshot.characters
    .slice(0, 4)
    .map((item) => takeUnique([
      item.name,
      item.currentGoal ? `goal=${item.currentGoal}` : "",
      item.currentState ? `state=${item.currentState}` : "",
      item.emotion ? `emotion=${item.emotion}` : "",
      item.knownFacts.length > 0 ? `facts=${item.knownFacts.slice(0, 3).join("；")}` : "",
    ], 5).join(" | "))
    .filter(Boolean);
  const infoLines = snapshot.narrative.publicKnowledge
    .slice(0, 6)
    .map((item) => `reader:${item}`);
  const suspenseLines = snapshot.narrative.suspenseThreads
    .slice(0, 6)
    .map((item) => `${item}(tracked)`);
  return [
    `State snapshot summary: ${compactText(snapshot.narrative.currentChapterGoal, "no explicit chapter goal")}`,
    characterLines.length > 0 ? `Character states:\n- ${characterLines.join("\n- ")}` : "",
    infoLines.length > 0 ? `Knowledge:\n- ${infoLines.join("\n- ")}` : "",
    suspenseLines.length > 0 ? `Suspense:\n- ${suspenseLines.join("\n- ")}` : "",
  ].filter(Boolean).join("\n\n");
}
