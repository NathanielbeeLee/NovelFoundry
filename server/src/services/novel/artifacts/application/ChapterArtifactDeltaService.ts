import type { ContentProvenance } from "@novelfoundry/shared/types/canonicalState";
import { runStructuredPrompt } from "../../../../prompting/core/promptRunner";
import { chapterArtifactDeltaPrompt } from "../../../../prompting/prompts/novel/chapterArtifactDelta.prompts";
import {
  buildPayoffLedgerVersionFingerprint,
  PayoffLedgerConcurrentUpdateError,
} from "../../../payoff/domain/payoffLedgerConsistency";
import {
  projectPayoffRowsForChapterOrder,
} from "../../../payoff/domain/payoffTemporalScope";
import { stateService } from "../../../state/StateService";
import { hasNonBlankChapterAfter } from "../../../state/infrastructure/TrustedSnapshotSelector";
import { characterMindService } from "../../characterMind/CharacterMindService";
import { characterResourceLedgerService } from "../../characterResource/CharacterResourceLedgerService";
import { characterResourceStaleScanService } from "../../characterResource/CharacterResourceStaleScanService";
import { compactText } from "../../characterResource/characterResourceShared";
import { stateCommitService } from "../../state/StateCommitService";
import { normalizeContentProvenance } from "../../state/stateProposalSourceQuality";
import { artifactPrisma as prisma, runWithChapterSource } from "../infrastructure/ChapterSourceTransaction";

import { readPlanPayoffPlans } from "../../../planner/plannerPersistence";
import { readActiveLinkedPageChapter } from "../../volume/pageContract";
import {
  ARTIFACT_DELTA_SOURCE_STAGE,
  ARTIFACT_DELTA_SOURCE_TYPE,
  ChapterArtifactDeltaSyncInput,
  ChapterArtifactDeltaSyncResult,
  CharacterLookupItem,
  compactPromptText,
  stringifyActiveCharacterDialogueInfluenceText,
  stringifyChapterResourceText,
  stringifyPayoffText,
  stringifyPreviousState,
} from "../domain/ChapterArtifactMapping";
import { buildContentHash } from "../domain/ChapterSourceIdentity";
import { ChapterArtifactStore } from "../infrastructure/ChapterArtifactStore";
import { ChapterCharacterArtifactStore } from "../infrastructure/ChapterCharacterArtifactStore";
import { queueChapterProjectionIndexes } from "../infrastructure/ChapterProjectionIndexQueue";

export class ChapterArtifactDeltaService {
  private readonly store = new ChapterArtifactStore();
  private readonly characters = new ChapterCharacterArtifactStore();

  async syncChapterArtifacts(input: ChapterArtifactDeltaSyncInput): Promise<ChapterArtifactDeltaSyncResult> {
    const content = compactText(input.content);
    if (!content) {
      throw new Error("章节正文为空，无法提取资产 delta。");
    }

    const [novel, chapter, chapters, characters, payoffRows] = await Promise.all([
      prisma.novel.findUnique({
        where: { id: input.novelId },
        select: { title: true },
      }),
      prisma.chapter.findFirst({
        where: { id: input.chapterId, novelId: input.novelId },
        select: { id: true, order: true, title: true, expectation: true, taskSheet: true, updatedAt: true },
      }),
      prisma.chapter.findMany({
        where: { novelId: input.novelId },
        select: { id: true, order: true, title: true, content: true },
        orderBy: { order: "asc" },
      }),
      prisma.character.findMany({
        where: { novelId: input.novelId },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          name: true,
          role: true,
          castRole: true,
          currentGoal: true,
          currentState: true,
        },
      }),
      prisma.payoffLedgerItem.findMany({
        where: { novelId: input.novelId },
        orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
      }),
    ]);

    if (!novel || !chapter) {
      throw new Error("小说或章节不存在，无法提取资产 delta。");
    }

    const temporalUpperBound = Math.max(0, chapter.order - 1);
    const [existingResources, activeCharacterDialogueInfluences, previousSnapshot, hasLaterWrittenChapters] = await Promise.all([
      characterResourceLedgerService.listResources(input.novelId, {
        beforeChapterOrder: temporalUpperBound,
      }).catch(() => []),
      this.characters.listActiveCharacterDialogueInfluences({
        novelId: input.novelId,
        chapterOrder: chapter.order,
      }).catch(() => []),
      typeof stateService.getFoldedSnapshotBeforeChapter === "function"
        ? stateService.getFoldedSnapshotBeforeChapter(input.novelId, chapter.order)
        : stateService.getLatestSnapshotBeforeChapter(input.novelId, chapter.order),
      hasNonBlankChapterAfter(prisma, input.novelId, chapter.order),
    ]);

    const expectedPayoffLedgerVersion = buildPayoffLedgerVersionFingerprint(payoffRows);
    const chapterOrderMap = new Map(chapters.map((ch) => [ch.id, ch.order]));
    const scopedPayoffRows = projectPayoffRowsForChapterOrder(payoffRows, temporalUpperBound, chapterOrderMap);
    const foldedStateByCharacterId = new Map(
      (previousSnapshot?.characterStates ?? []).map((item) => [item.characterId, item]),
    );
    const promptCharacters: CharacterLookupItem[] = characters.map((character) => {
      const folded = foldedStateByCharacterId.get(character.id);
      return {
        ...character,
        currentGoal: folded?.currentGoal ?? (!hasLaterWrittenChapters ? character.currentGoal : null),
        currentState: folded?.summary ?? (!hasLaterWrittenChapters ? character.currentState : null),
      };
    });
    const [chapterStoryPlan, linkedPageChapter] = await Promise.all([
      typeof prisma.storyPlan?.findFirst === "function"
        ? prisma.storyPlan.findFirst({
            where: { novelId: input.novelId, chapterId: input.chapterId, level: "chapter" },
            select: { rawPlanJson: true },
          }).catch(() => null)
        : Promise.resolve(null),
      readActiveLinkedPageChapter(prisma, input.novelId, input.chapterId).catch(() => null),
    ]);
    const prioritizedLedgerKeys = Array.from(new Set([
      ...readPlanPayoffPlans(chapterStoryPlan?.rawPlanJson).map((item) => item.ledgerKey),
      ...(linkedPageChapter?.payoffPlans ?? []).map((item) => item.ledgerKey),
      ...(linkedPageChapter?.payoffRefs ?? []),
    ]));
    const contentHash = buildContentHash(content);
    const result = await runStructuredPrompt({
      asset: chapterArtifactDeltaPrompt,
      promptInput: {
        novelTitle: novel.title,
        chapterOrder: chapter.order,
        chapterTitle: chapter.title,
        chapterGoal: compactPromptText(
          chapter.taskSheet?.trim() || chapter.expectation?.trim() || "无明确章节目标",
          2400,
        ),
        characterRosterText: this.buildCharacterRosterText(promptCharacters),
        previousStateText: stringifyPreviousState(previousSnapshot),
        existingResourceText: stringifyChapterResourceText(existingResources),
        existingPayoffText: stringifyPayoffText(scopedPayoffRows, prioritizedLedgerKeys),
        activeCharacterDialogueInfluenceText: stringifyActiveCharacterDialogueInfluenceText(activeCharacterDialogueInfluences),
        chapterContent: content,
      },
      options: {
        provider: input.provider,
        model: input.model,
        temperature: Math.min(input.temperature ?? 0.2, 0.4),
        novelId: input.novelId,
        chapterId: input.chapterId,
        stage: "chapter_artifact_delta",
        signal: input.signal,
      },
    });

    const output = result.output;
    const sourceType = input.sourceType?.trim() || ARTIFACT_DELTA_SOURCE_TYPE;
    const sourceStage = input.sourceStage ?? ARTIFACT_DELTA_SOURCE_STAGE;
    const requestedSourceQuality = normalizeContentProvenance(input.contentProvenance);
    const willApplyPayoffDeltas = output.syncPlan.payoffLedger !== "skip" && output.payoffDeltas.length > 0;
    const committed = await runWithChapterSource({
      novelId: input.novelId,
      chapterId: input.chapterId,
      contentHash,
      expectedUpdatedAt: chapter.updatedAt,
      signal: input.signal,
      sideEffectFence: input.sideEffectFence,
      lockNovelRow: willApplyPayoffDeltas,
      dependencies: chapters.filter((item) => item.order < chapter.order).map((item) => ({
        chapterId: item.id,
        contentHash: buildContentHash(item.content ?? ""),
      })),
    }, async () => {
      // Re-check current chapterStatus under the chapter row lock so a metadata-only
      // downgrade to needs_repair can never be committed as confirmed.
      const lockedChapter = await prisma.chapter.findFirst({
        where: { id: input.chapterId, novelId: input.novelId },
        select: { chapterStatus: true },
      });
      const sourceQuality: ContentProvenance = lockedChapter?.chapterStatus === "needs_repair"
        ? "debt"
        : requestedSourceQuality;
      if (willApplyPayoffDeltas && typeof prisma.payoffLedgerItem?.findMany === "function") {
        const currentPayoffRows = await prisma.payoffLedgerItem.findMany({
          where: { novelId: input.novelId },
          orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
        });
        if (buildPayoffLedgerVersionFingerprint(currentPayoffRows) !== expectedPayoffLedgerVersion) {
          throw new PayoffLedgerConcurrentUpdateError();
        }
      }
      const characterDialogueInfluenceExpiredCount = await this.characters.expirePastCharacterDialogueInfluences({
        novelId: input.novelId,
        chapterOrder: chapter.order,
      });
      const concreteFactCount = await this.store.persistChapterSummaryAndFacts({
        novelId: input.novelId,
        chapterId: input.chapterId,
        chapterOrder: chapter.order,
        content,
        output,
      });
      await this.characters.persistChapterTimeline({
        novelId: input.novelId, chapterId: input.chapterId, chapterOrder: chapter.order,
        chapterTitle: chapter.title, characters, output,
      });
      const stateSnapshotId = output.syncPlan.stateSnapshot === "skip"
        ? null
        : await this.store.persistStateSnapshot({
          novelId: input.novelId,
          chapterId: input.chapterId,
          output,
        });

      const resourceProposals = output.syncPlan.characterResources === "skip"
        ? []
        : this.store.toCharacterResourceProposals({
          novelId: input.novelId,
          chapterId: input.chapterId,
          chapterOrder: chapter.order,
          sourceType,
          sourceStage,
          contentHash,
          sourceQuality,
          characters,
          updates: output.characterResourceDeltas,
        });

      const stateCommitResult = await stateCommitService.proposeAndCommit({
        novelId: input.novelId,
        chapterId: input.chapterId,
        chapterOrder: chapter.order,
        sourceType,
        sourceStage,
        contentProvenance: sourceQuality,
        proposals: resourceProposals,
      });
      const staleMarkedCount = await characterResourceStaleScanService.scanAfterChapter({
        novelId: input.novelId,
        chapterId: input.chapterId,
        chapterOrder: chapter.order,
      });

      const [payoffDeltaCount, characterDynamicsCount, characterKnowledgeStateCount, characterMindSnapshotCount, characterDialogueInfluenceAppliedCount] = await Promise.all([
        output.syncPlan.payoffLedger === "skip"
          ? Promise.resolve(0)
          : this.store.applyPayoffDeltas({
            novelId: input.novelId,
            chapterId: input.chapterId,
            chapterOrder: chapter.order,
            chapterTitle: chapter.title,
            chapters,
            output,
            stateSnapshotId,
            chapterContent: content,
            contentHash,
          }),
        output.syncPlan.characterDynamics === "skip"
          ? Promise.resolve(0)
          : this.characters.applyCharacterDynamics({
            novelId: input.novelId,
            chapterId: input.chapterId,
            chapterOrder: chapter.order,
            characters,
            output,
          }),
        output.characterKnowledgeStates.length === 0
          ? Promise.resolve(0)
          : this.characters.applyKnowledgeStates({
            characters,
            output,
          }),
        output.characterMindDeltas.length === 0
          ? Promise.resolve(0)
          : characterMindService.applyChapterMindDeltas({
            novelId: input.novelId,
            chapterId: input.chapterId,
            deltas: output.characterMindDeltas,
          }),
        output.characterDialogueInfluenceResolutions.length === 0
          ? Promise.resolve(0)
          : this.characters.applyCharacterDialogueInfluenceResolutions({
            novelId: input.novelId,
            chapterId: input.chapterId,
            chapterOrder: chapter.order,
            activeInfluences: activeCharacterDialogueInfluences,
            resolutions: output.characterDialogueInfluenceResolutions,
          }),
      ]);

      await queueChapterProjectionIndexes();
      const deltaResult: ChapterArtifactDeltaSyncResult = {
        contentHash,
        contentProvenance: sourceQuality,
        output,
        stateSnapshotId,
        characterResourceProposalCount: resourceProposals.length,
        characterDynamicsCount,
        characterKnowledgeStateCount,
        characterMindSnapshotCount,
        characterDialogueInfluenceAppliedCount,
        characterDialogueInfluenceExpiredCount,
        payoffDeltaCount,
        canonicalCommittedCount: stateCommitResult.committed.length,
        concreteFactCount,
        staleMarkedCount,
        requiresFullReconcile: output.requiresFullReconcile || output.syncPlan.payoffLedger === "full_reconcile",
      };
      await input.onBeforeCommit?.(deltaResult);
      return deltaResult;
    });
    return committed;
  }

  buildCharacterRosterText(characters: CharacterLookupItem[]): string {
    return characters.slice(0, 16).map((character) => [
      `- ${character.id}`,
      compactPromptText(character.name, 80),
      compactPromptText(character.role, 120),
      character.castRole ? `cast=${character.castRole}` : "",
      character.currentGoal ? `goal=${compactPromptText(character.currentGoal, 240)}` : "",
      character.currentState ? `state=${compactPromptText(character.currentState, 480)}` : "",
    ].filter(Boolean).join(" | ")).join("\n");
  }

}
export const chapterArtifactDeltaService = new ChapterArtifactDeltaService();
