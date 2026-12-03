import { buildContentHash } from "../artifacts/persistence";
import type {
  CharacterDialogueInfluence,
  CharacterDialogueSession,
  CharacterDialogueTurn,
  CharacterDialogueTurnResult,
} from "@novelfoundry/shared/types/characterDialogue";
import { polishPrisma as prisma } from "../../../modules/novel/quality/polishPersistence";
import {
  estimateRenderedPromptChars,
  prepareStructuredPromptExecution,
  runPreparedStructuredPrompt,
} from "../../../prompting/core/promptRunner";
import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import {
  buildCharacterConversationContextBlocks,
  characterConversationTurnPrompt,
} from "../../../prompting/prompts/character/characterConversation.prompts";
import type { CharacterConversationInfluenceDraft } from "../../../prompting/prompts/character/characterConversation.promptSchemas";

type DialogueOptions = {
  provider?: LLMProvider;
  model?: string;
  temperature?: number;
};

type DialogueSessionRow = {
  id: string;
  novelId: string;
  characterId: string;
  sourceMindSnapshotId: string | null;
  status: string;
  modelProvider: string | null;
  model: string | null;
  turns: Array<{ id: string; role: string; content: string; createdAt: Date }>;
  influences: Array<DialogueInfluenceRow>;
  createdAt: Date;
  updatedAt: Date;
};

type DialogueInfluenceRow = {
  id: string;
  sessionId: string;
  novelId: string;
  characterId: string;
  sourceMindSnapshotId: string | null;
  summary: string;
  behaviorGuidance: string;
  emotionalGuidance: string | null;
  relationTension: string | null;
  evidenceJson: string;
  confidence: number | null;
  targetStartChapterOrder: number;
  targetEndChapterOrder: number;
  status: string;
  activatedAt: Date | null;
  appliedAt: Date | null;
  resolvedChapterId: string | null;
  resolutionEvidenceJson: string;
  createdAt: Date;
  updatedAt: Date;
};

function compact(value: string | null | undefined, fallback = ""): string {
  return String(value ?? "").replace(/\s+/g, " ").trim() || fallback;
}

function optionalText(value: string | null | undefined): string | null {
  const normalized = compact(value);
  return normalized || null;
}

function parseStringArray(value: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(value ?? "[]");
    return Array.isArray(parsed)
      ? parsed.map((item) => compact(String(item))).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function serializeTurn(row: { id: string; role: string; content: string; createdAt: Date }): CharacterDialogueTurn {
  return {
    id: row.id,
    role: row.role as CharacterDialogueTurn["role"],
    content: row.content,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeInfluence(row: DialogueInfluenceRow): CharacterDialogueInfluence {
  return {
    id: row.id,
    sessionId: row.sessionId,
    novelId: row.novelId,
    characterId: row.characterId,
    sourceMindSnapshotId: row.sourceMindSnapshotId,
    summary: row.summary,
    behaviorGuidance: row.behaviorGuidance,
    emotionalGuidance: row.emotionalGuidance,
    relationTension: row.relationTension,
    evidence: parseStringArray(row.evidenceJson),
    confidence: row.confidence,
    targetStartChapterOrder: row.targetStartChapterOrder,
    targetEndChapterOrder: row.targetEndChapterOrder,
    status: row.status as CharacterDialogueInfluence["status"],
    activatedAt: row.activatedAt?.toISOString() ?? null,
    appliedAt: row.appliedAt?.toISOString() ?? null,
    resolvedChapterId: row.resolvedChapterId,
    resolutionEvidence: parseStringArray(row.resolutionEvidenceJson),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeSession(row: DialogueSessionRow): CharacterDialogueSession {
  return {
    id: row.id,
    novelId: row.novelId,
    characterId: row.characterId,
    sourceMindSnapshotId: row.sourceMindSnapshotId,
    status: row.status as CharacterDialogueSession["status"],
    modelProvider: row.modelProvider,
    model: row.model,
    turns: row.turns.map(serializeTurn),
    latestInfluence: row.influences[0] ? serializeInfluence(row.influences[0]) : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function draftData(draft: CharacterConversationInfluenceDraft) {
  if (!draft) {
    return null;
  }
  return {
    summary: draft.summary,
    behaviorGuidance: draft.behaviorGuidance,
    emotionalGuidance: optionalText(draft.emotionalGuidance),
    relationTension: optionalText(draft.relationTension),
    evidenceJson: JSON.stringify(draft.evidence),
    confidence: draft.confidence,
  };
}

export class CharacterDialogueService {
  async getActiveSession(novelId: string, characterId: string): Promise<CharacterDialogueSession | null> {
    await this.expireEndedInfluences(novelId, characterId);
    const row = await prisma.characterDialogueSession.findFirst({
      where: { novelId, characterId, status: "active" },
      orderBy: { updatedAt: "desc" },
      include: this.sessionInclude(),
    });
    return row ? serializeSession(row as DialogueSessionRow) : null;
  }

  async startSession(novelId: string, characterId: string, options: DialogueOptions = {}): Promise<CharacterDialogueSession> {
    const mind = await this.requireCurrentMind(novelId, characterId);
    const row = await prisma.$transaction(async (tx) => {
      await tx.characterDialogueSession.updateMany({
        where: { novelId, characterId, status: "active" },
        data: { status: "archived" },
      });
      return tx.characterDialogueSession.create({
        data: {
          novelId,
          characterId,
          sourceMindSnapshotId: mind.id,
          modelProvider: options.provider ?? null,
          model: options.model ?? null,
          status: "active",
        },
        include: this.sessionInclude(),
      });
    });
    return serializeSession(row as DialogueSessionRow);
  }

  async sendTurn(
    novelId: string,
    characterId: string,
    sessionId: string,
    message: string,
    options: DialogueOptions = {},
  ): Promise<CharacterDialogueTurnResult> {
    const authorMessage = compact(message);
    if (!authorMessage || authorMessage.length > 800) {
      throw new Error("每次想对角色说的话请控制在 800 字以内。");
    }
    await this.expireEndedInfluences(novelId, characterId);
    const session = await prisma.characterDialogueSession.findFirst({
      where: { id: sessionId, novelId, characterId, status: "active" },
      include: { turns: { orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 12 } },
    });
    if (!session) {
      throw new Error("没有找到可继续的角色对话，请重新开始一段谈话。");
    }
    const context = await this.loadPromptContext(novelId, characterId, session.turns.reverse());
    const selectedProvider = options.provider ?? session.modelProvider ?? undefined;
    const providerChanged = options.provider !== undefined && options.provider !== session.modelProvider;
    const selectedModel = options.model ?? (providerChanged ? undefined : session.model ?? undefined);
    const contextBlocks = buildCharacterConversationContextBlocks({
      subject: `${context.target}\n${context.mind}`,
      boundaries: context.facts,
      authorMessage,
      situation: [context.relations, context.recentEvents].filter(Boolean).join("\n\n"),
      history: context.history,
    });
    const prepared = await prepareStructuredPromptExecution({
      asset: characterConversationTurnPrompt,
      promptInput: { interactionPolicy: "novel_influence" },
      contextBlocks,
      options: {
        provider: selectedProvider,
        model: selectedModel,
        temperature: options.temperature ?? 0.55,
        novelId,
        stage: "character_dialogue",
        entrypoint: "dialogue_turn",
      },
    });
    const { contextTokens } = prepared.preparedInvocation.primary.target.resolvedOptions.modelCapacity;
    const renderedChars = estimateRenderedPromptChars(prepared.messages);
    if (contextTokens && Math.ceil(renderedChars / 3) >= Math.floor(contextTokens * 0.9)) {
      const historyChars = context.history.length;
      const nonHistoryChars = Math.max(0, renderedChars - historyChars);
      const backgroundAloneOverBudget = historyChars === 0
        || Math.ceil(nonHistoryChars / 3) >= Math.floor(contextTokens * 0.85);
      if (backgroundAloneOverBudget) {
        throw new Error("本次角色对话附带的角色与书级背景资料接近模型上下文上限，新建对话仍可能超出。请切换到上下文窗口更大的模型，或精简相关设定后重试。");
      }
      throw new Error("这段角色对话接近模型上下文上限。请新建对话继续，原对话记录仍可查看。");
    }
    const result = await runPreparedStructuredPrompt(prepared);
    const window = await this.resolveInfluenceWindow(novelId);
    const influenceData = draftData(result.output.influenceDraft);
    const persisted = await prisma.$transaction(async (tx) => {
      const writtenTurns = await tx.characterDialogueTurn.createManyAndReturn({
        data: [
          { sessionId, role: "author", content: authorMessage },
          { sessionId, role: "character", content: result.output.characterReply },
        ],
      });
      if (influenceData) {
        await tx.characterDialogueInfluence.updateMany({
          where: { sessionId, status: "draft" },
          data: { status: "superseded" },
        });
        await tx.characterDialogueInfluence.create({
          data: {
            novelId,
            characterId,
            sessionId,
            sourceMindSnapshotId: context.mindSnapshot.id,
            ...influenceData,
            targetStartChapterOrder: window.start,
            targetEndChapterOrder: window.end,
            status: "draft",
          },
        });
      }
      const session = await tx.characterDialogueSession.findUniqueOrThrow({
        where: { id: sessionId },
        include: this.sessionInclude(),
      });
      const reply = writtenTurns.find((turn) => turn.role === "character");
      if (!reply) throw new Error("角色回应没有成功保存，请稍后重试。");
      return { session, reply };
    });
    const serialized = serializeSession(persisted.session as DialogueSessionRow);
    return { session: serialized, characterTurn: serializeTurn(persisted.reply), influence: serialized.latestInfluence };
  }

  async getTurnsPage(novelId: string, characterId: string, sessionId: string, input: { cursor?: string; limit?: number } = {}) {
    const limit = Math.min(100, Math.max(1, Math.floor(input.limit ?? 30)));
    const [cursorValue, cursorId] = input.cursor?.split("|", 2) ?? [];
    const cursorDate = cursorValue ? new Date(cursorValue) : null;
    const cursorFilter = cursorDate && !Number.isNaN(cursorDate.getTime())
      ? { OR: [{ createdAt: { lt: cursorDate } }, ...(cursorId ? [{ createdAt: cursorDate, id: { lt: cursorId } }] : [])] }
      : {};
    const rows = await prisma.characterDialogueTurn.findMany({
      where: {
        sessionId,
        session: { novelId, characterId },
        ...cursorFilter,
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).reverse().map(serializeTurn);
    return {
      turns: page,
      nextCursor: hasMore ? `${rows[limit - 1]?.createdAt.toISOString()}|${rows[limit - 1]?.id}` : null,
    };
  }

  async activateLatestDraftInfluence(
    novelId: string,
    characterId: string,
    sessionId: string,
  ): Promise<CharacterDialogueInfluence> {
    await this.expireEndedInfluences(novelId, characterId);
    const draft = await prisma.characterDialogueInfluence.findFirst({
      where: { novelId, characterId, sessionId, status: "draft" },
      orderBy: { createdAt: "desc" },
    });
    if (!draft) {
      throw new Error("这段谈话没有等待确认的角色行动倾向。");
    }
    const row = await prisma.$transaction(async (tx) => {
      await tx.characterDialogueInfluence.updateMany({
        where: {
          novelId,
          characterId,
          id: { not: draft.id },
          status: "active",
          targetStartChapterOrder: { lte: draft.targetEndChapterOrder },
          targetEndChapterOrder: { gte: draft.targetStartChapterOrder },
        },
        data: { status: "superseded" },
      });
      return tx.characterDialogueInfluence.update({
        where: { id: draft.id },
        data: { status: "active", activatedAt: new Date() },
      });
    });
    return serializeInfluence(row as DialogueInfluenceRow);
  }

  async dismissLatestDraftInfluence(
    novelId: string,
    characterId: string,
    sessionId: string,
  ): Promise<CharacterDialogueInfluence> {
    const draft = await prisma.characterDialogueInfluence.findFirst({
      where: { novelId, characterId, sessionId, status: "draft" },
      orderBy: { createdAt: "desc" },
    });
    if (!draft) {
      throw new Error("这段谈话没有可放弃的待确认倾向。");
    }
    const row = await prisma.characterDialogueInfluence.update({
      where: { id: draft.id },
      data: { status: "dismissed" },
    });
    return serializeInfluence(row as DialogueInfluenceRow);
  }

  private sessionInclude() {
    return {
      turns: { orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }] },
      influences: { orderBy: { createdAt: "desc" as const }, take: 1 },
    };
  }

  private async requireCurrentMind(novelId: string, characterId: string) {
    const mind = await prisma.characterMindSnapshot.findFirst({
      where: { novelId, characterId, isCurrent: true },
      orderBy: { updatedAt: "desc" },
    });
    if (!mind) {
      throw new Error("请先让 AI 整理这个角色的当前想法，再开始对话。");
    }
    return mind;
  }

  private async expireEndedInfluences(novelId: string, characterId: string): Promise<void> {
    const latestCompletedChapter = await prisma.chapter.findFirst({
      where: { novelId, chapterStatus: "completed" },
      orderBy: { order: "desc" },
      select: { order: true },
    });
    if (!latestCompletedChapter) {
      return;
    }
    await prisma.characterDialogueInfluence.updateMany({
      where: {
        novelId,
        characterId,
        status: { in: ["draft", "active"] },
        targetEndChapterOrder: { lt: latestCompletedChapter.order },
      },
      data: { status: "expired" },
    });
  }

  private async resolveInfluenceWindow(novelId: string): Promise<{ start: number; end: number }> {
    const [nextUnfinished, latestCompleted] = await Promise.all([
      prisma.chapter.findFirst({
        where: { novelId, chapterStatus: { not: "completed" } },
        orderBy: { order: "asc" },
        select: { order: true },
      }),
      prisma.chapter.findFirst({
        where: { novelId, chapterStatus: "completed" },
        orderBy: { order: "desc" },
        select: { order: true },
      }),
    ]);
    const start = nextUnfinished?.order ?? (latestCompleted?.order ?? 0) + 1;
    return { start: Math.max(start, 1), end: Math.max(start, 1) + 2 };
  }

  private async loadPromptContext(
    novelId: string,
    characterId: string,
    turns: Array<{ role: string; content: string }>,
  ) {
    const [character, mindSnapshot, latestState, relations, resources, recentChapters, novel] = await Promise.all([
      prisma.character.findFirst({
        where: { id: characterId, novelId },
        select: {
          id: true, name: true, role: true, storyFunction: true, personality: true, background: true, development: true,
          currentState: true, currentGoal: true, identityLabel: true, factionLabel: true, stanceLabel: true,
          outerGoal: true, innerNeed: true, fear: true, wound: true, misbelief: true, secret: true, moralLine: true,
        },
      }),
      this.requireCurrentMind(novelId, characterId),
      prisma.storyStateSnapshot.findFirst({
        where: { novelId },
        orderBy: { updatedAt: "desc" },
        select: {
          sourceContentHash: true,
          sourceChapter: { select: { content: true } },
          summary: true,
          characterStates: {
            where: { characterId },
            select: { currentGoal: true, emotion: true, summary: true, knownFactsJson: true, misbeliefsJson: true },
          },
          informationStates: {
            where: { OR: [{ holderType: "reader" }, { holderRefId: characterId }] },
            select: { holderType: true, fact: true, status: true, summary: true },
            take: 12,
          },
        },
      }).then((row) => row && row.sourceContentHash === buildContentHash(row.sourceChapter?.content ?? "") ? row : null),
      prisma.characterRelationStage.findMany({
        where: { novelId, isCurrent: true, OR: [{ sourceCharacterId: characterId }, { targetCharacterId: characterId }] },
        orderBy: { updatedAt: "desc" },
        take: 10,
        include: { sourceCharacter: { select: { name: true } }, targetCharacter: { select: { name: true } } },
      }),
      prisma.characterResourceLedgerItem.findMany({
        where: { novelId, OR: [{ ownerCharacterId: characterId }, { holderCharacterId: characterId }] },
        orderBy: { updatedAt: "desc" },
        take: 10,
        select: { name: true, summary: true, status: true, holderCharacterName: true, ownerName: true, constraintsJson: true },
      }),
      prisma.chapter.findMany({
        where: { novelId, chapterStatus: "completed" },
        orderBy: { order: "desc" },
        take: 2,
        select: { order: true, title: true, content: true },
      }),
      prisma.novel.findUnique({
        where: { id: novelId },
        select: {
          title: true,
          bible: { select: { coreSetting: true, mainPromise: true } },
          storyMacroPlan: { select: { decompositionJson: true, constraintEngineJson: true } },
          bookContract: { select: { coreSellingPoint: true, relationshipMainline: true } },
        },
      }),
    ]);
    if (!character || !novel) {
      throw new Error("当前小说中没有找到这个角色。");
    }
    const state = latestState?.characterStates[0];
    const mind = [
      `他当前如何理解局面：${mindSnapshot.currentInterpretation}`,
      `私下意图：${compact(mindSnapshot.privateIntent, "未明确")}`,
      `行动计划：${compact(mindSnapshot.activePlan, "未明确")}`,
      `情绪与行动倾向：${compact(mindSnapshot.emotionalStance, "未明确")}｜${compact(mindSnapshot.actionTendency, "未明确")}`,
      `可能误判：${parseStringArray(mindSnapshot.misbeliefsJson).join("；") || "未明确"}`,
      `推断依据：${parseStringArray(mindSnapshot.evidenceJson).join("；") || "未提供"}`,
    ].join("\n");
    const facts = [
      `小说：${novel.title}`,
      `角色：${character.name}（${character.role}）`,
      `身份/阵营/立场：${compact(character.identityLabel, "未指定")}｜${compact(character.factionLabel, "未指定")}｜${compact(character.stanceLabel, "未指定")}`,
      `性格与经历：${compact(character.personality, "待补全")}｜${compact(character.background, "待补全")}｜${compact(character.development, "待补全")}`,
      `目标与处境：${compact(character.currentGoal, "待明确")}｜${compact(character.currentState, "待明确")}`,
      `内在约束：${compact(character.outerGoal, "未明确")}｜${compact(character.innerNeed, "未明确")}｜恐惧/伤口=${compact(character.fear || character.wound, "未明确")}｜底线=${compact(character.moralLine, "未明确")}`,
      `既有秘密与误判：${compact(character.secret, "未明确")}｜${compact(character.misbelief, "未明确")}`,
      `书级约束：${compact(novel.bookContract?.coreSellingPoint || novel.bible?.mainPromise, "待补全")}｜${compact(novel.storyMacroPlan?.decompositionJson || novel.storyMacroPlan?.constraintEngineJson, "待补全")}`,
      `世界规则：${compact(novel.bible?.coreSetting, "待补全")}`,
      latestState?.summary ? `最新正史状态：${compact(latestState.summary)}` : "",
      state ? `角色正史状态：目标=${compact(state.currentGoal, "未更新")}｜情绪=${compact(state.emotion, "未更新")}｜摘要=${compact(state.summary, "未更新")}` : "",
      ...parseStringArray(state?.knownFactsJson).map((fact) => `角色已知：${fact}`),
      ...parseStringArray(state?.misbeliefsJson).map((fact) => `角色既有误判：${fact}`),
      ...(latestState?.informationStates.map((item) => `${item.holderType}信息边界：${item.status}｜${item.fact}${item.summary ? `（${item.summary}）` : ""}`) ?? []),
      ...resources.map((item) => `${item.holderCharacterName || item.ownerName || character.name}关联${item.name}（${item.status}）：${compact(item.summary)}；约束=${compact(item.constraintsJson, "无")}`),
    ].filter(Boolean).join("\n");
    return {
      mindSnapshot,
      target: `目标角色：${character.name}（${character.role}）\n请始终以这个角色的认知和立场回应作者。`,
      mind,
      facts,
      relations: [
        ...relations.map((relation) => `${relation.sourceCharacter.name} -> ${relation.targetCharacter.name}：${relation.stageLabel}；${relation.stageSummary}${relation.nextTurnPoint ? `；下一转折=${relation.nextTurnPoint}` : ""}`),
        novel.bookContract?.relationshipMainline ? `书级关系主线：${novel.bookContract.relationshipMainline}` : "",
      ].filter(Boolean).join("\n"),
      recentEvents: recentChapters.map((chapter) => `第${chapter.order}章《${chapter.title}》：${compact(chapter.content).slice(0, 900)}`).join("\n\n"),
      history: turns.map((turn) => `${turn.role === "author" ? "作者" : character.name}：${compact(turn.content)}`).join("\n"),
    };
  }
}

export const characterDialogueService = new CharacterDialogueService();
