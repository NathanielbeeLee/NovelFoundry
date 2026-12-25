import { AppError } from "../../../middleware/errorHandler";
import { lockProjectionSourceRow } from "../../../modules/novel/quality/sourceRowLock";
import {
  recordHistoricalBoundaryInTransaction,
  type HistoryEditReason,
} from "../../state/history";
import {
  invalidateManualChapterProjections,
  supersedePendingChapterProjectionJobs,
} from "../artifacts/manualPersistence";
import { ChapterProseLockedError } from "../coreCrud/ChapterProseLock";
import type { Prisma } from "@prisma/client";
import type {
  VolumePlanDocument,
  VolumePlan,
  VolumeSyncPreview,
} from "@novelfoundry/shared/types/novel";
import {
  assessChapterExecutionContractShape,
  formatChapterTaskSheetQualityFailure,
} from "@novelfoundry/shared/types/chapterTaskSheetQuality";
import { prisma } from "../../../db/prisma";
import type { VolumeUpdateReason } from "../../../events";
import {
  buildVolumeSyncPlan,
  hasPayoffLedgerRelevantPlanChanges,
  type ExistingChapterRecord,
} from "./volumePlanUtils";
import type { VolumeSyncInput } from "./volumeModels";
import {
  mergeVolumeWorkspaceInput,
  serializeVolumeWorkspaceDocument,
} from "./volumeWorkspaceDocument";
import {
  persistActiveVolumeWorkspace,
  runVolumeWorkspaceTransaction,
} from "./volumeWorkspacePersistence";
import { tryCompletePageContractSyncIfRefreshed } from "./pageContract";

async function rejectChangedChapter(tx: Prisma.TransactionClient, novelId: string, chapterId: string): Promise<never> {
  const current = await tx.chapter.findFirst({ where: { id: chapterId, novelId }, select: { proseLocked: true } });
  if (current?.proseLocked) throw new ChapterProseLockedError(chapterId);
  throw new AppError("章节已变更，请刷新卷规划后重试。", 409);
}

export interface VolumeChapterSyncServiceDeps {
  ensureVolumeWorkspace: (novelId: string) => Promise<VolumePlanDocument>;
  ensureActiveVersionRecord: (
    tx: Prisma.TransactionClient,
    novelId: string,
    document: VolumePlanDocument,
    diffSummary?: string,
  ) => Promise<{ versionId: string; version: number }>;
  emitVolumeUpdated: (novelId: string, reason: VolumeUpdateReason) => void;
  syncPayoffLedger: (novelId: string) => void;
}

export interface VolumeChapterSyncOptions {
  emitEvent?: boolean;
  syncPayoffLedger?: boolean;
  volumeUpdateReason?: VolumeUpdateReason;
}

export class VolumeChapterSyncService {
  constructor(private readonly deps: VolumeChapterSyncServiceDeps) {}

  private applyChapterLinks(
    volumes: VolumePlan[],
    links: Array<{ volumeChapterId: string; chapterId: string }>,
  ): VolumePlan[] {
    if (links.length === 0) {
      return volumes;
    }
    const chapterIdByVolumeChapterId = new Map(links.map((link) => [link.volumeChapterId, link.chapterId]));
    return volumes.map((volume) => ({
      ...volume,
      chapters: volume.chapters.map((chapter) => {
        const chapterId = chapterIdByVolumeChapterId.get(chapter.id);
        return chapterId && chapter.chapterId !== chapterId
          ? { ...chapter, chapterId }
          : chapter;
      }),
    }));
  }

  async syncVolumeChaptersWithOptions(
    novelId: string,
    input: VolumeSyncInput,
    options: VolumeChapterSyncOptions = {},
  ): Promise<VolumeSyncPreview> {
    const workspace = await this.deps.ensureVolumeWorkspace(novelId);
    const mergedDocument = mergeVolumeWorkspaceInput(novelId, workspace, { volumes: input.volumes });
    if (!input.allowIncompleteExecutionContracts) {
      this.assertSyncableChapterExecutionContracts(mergedDocument, input.executionContractChapterRange);
    }
    const shouldSyncPayoffLedger = hasPayoffLedgerRelevantPlanChanges(workspace.volumes, mergedDocument.volumes);
    const existingChapters = await prisma.chapter.findMany({
      where: { novelId },
      orderBy: { order: "asc" },
      select: {
        id: true,
        order: true,
        title: true,
        content: true,
        generationState: true,
        chapterStatus: true,
        expectation: true,
        targetWordCount: true,
        conflictLevel: true,
        revealLevel: true,
        mustAvoid: true,
        taskSheet: true,
        sceneCards: true,
      },
    });
    const plan = buildVolumeSyncPlan(
      mergedDocument.volumes,
      existingChapters as ExistingChapterRecord[],
      {
        preserveContent: input.preserveContent !== false,
        applyDeletes: input.applyDeletes === true,
      },
    );
    const expectedContentByChapterId = new Map(
      existingChapters.map((chapter) => [chapter.id, chapter.content ?? null]),
    );
    const existingOrderByChapterId = new Map(
      existingChapters.map((chapter) => [chapter.id, chapter.order]),
    );

    await runVolumeWorkspaceTransaction(async (tx) => {
      // Phase 0 & 1: Global lock order: Novel FIRST -> Chapter ASC -> NovelSideEffectJob.
      await lockProjectionSourceRow(tx, "novel", novelId, novelId);
      const lockChapterIds = Array.from(new Set([
        ...plan.updates.map((item) => item.chapterId),
        ...plan.deletes.map((item) => item.chapterId),
      ])).sort((left, right) => left.localeCompare(right));
      for (const chapterId of lockChapterIds) {
        await lockProjectionSourceRow(tx, "chapter", chapterId, novelId);
      }

      const { versionId } = await this.deps.ensureActiveVersionRecord(tx, novelId, mergedDocument);
      const linkUpdates: Array<{ volumeChapterId: string; chapterId: string }> = [...plan.links];
      const jobsToSupersede: Array<{ chapterId: string; reason: string }> = [];
      let historyImpact: { chapterId: string | null; order: number; reason: HistoryEditReason } | null = null;
      const trackHistoryImpact = (chapterId: string | null, order: number, reason: HistoryEditReason) => {
        if (!historyImpact || order < historyImpact.order) {
          historyImpact = { chapterId, order, reason };
        }
      };
      for (const item of plan.creates) {
        const created = await tx.chapter.create({
          data: {
            novelId,
            title: item.chapter.title,
            order: item.chapter.chapterOrder,
            content: "",
            expectation: item.chapter.summary,
            targetWordCount: item.chapter.targetWordCount ?? null,
            conflictLevel: item.chapter.conflictLevel ?? null,
            revealLevel: item.chapter.revealLevel ?? null,
            mustAvoid: item.chapter.mustAvoid ?? null,
            taskSheet: item.chapter.taskSheet?.trim() || null,
            sceneCards: item.chapter.sceneCards ?? null,
          },
        });
        item.chapter.chapterId = created.id;
        linkUpdates.push({ volumeChapterId: item.chapter.id, chapterId: created.id });
      }
      for (const item of plan.updates) {
        item.chapter.chapterId = item.chapterId;
        const metadataPatch = {
          title: item.chapter.title,
          order: item.chapter.chapterOrder,
          expectation: item.chapter.summary,
          targetWordCount: item.chapter.targetWordCount ?? null,
          conflictLevel: item.chapter.conflictLevel ?? null,
          revealLevel: item.chapter.revealLevel ?? null,
          mustAvoid: item.chapter.mustAvoid ?? null,
          taskSheet: item.chapter.taskSheet?.trim() || null,
          sceneCards: item.chapter.sceneCards ?? null,
        };
        const expectedContent = expectedContentByChapterId.get(item.chapterId);
        const updated = await tx.chapter.updateMany({
          where: {
            id: item.chapterId,
            novelId,
            ...(!item.preserveWorkflowState && { proseLocked: false }),
            ...(item.clearContent && expectedContent !== undefined ? { content: expectedContent } : {}),
          },
          data: {
            ...metadataPatch,
            ...(!item.preserveWorkflowState
              ? {
                generationState: "planned",
                chapterStatus: "unplanned",
              }
              : {}),
            ...(item.clearContent ? { content: "" } : {}),
          },
        });
        if (!updated.count && !item.clearContent && !item.preserveWorkflowState) {
          // Locked chapter without prose overwrite: allow metadata-only update while keeping workflow state & lock.
          const lockedMetadataUpdated = await tx.chapter.updateMany({
            where: { id: item.chapterId, novelId, proseLocked: true },
            data: metadataPatch,
          });
          if (lockedMetadataUpdated.count) {
            continue;
          }
        }
        if (!updated.count) await rejectChangedChapter(tx, novelId, item.chapterId);
        const oldOrder = existingOrderByChapterId.get(item.chapterId);
        if (typeof oldOrder === "number" && oldOrder !== item.chapter.chapterOrder) {
          trackHistoryImpact(item.chapterId, Math.min(oldOrder, item.chapter.chapterOrder), "chapter_reordered");
        }
        if (item.clearContent) {
          if (
            tx.chapterSummary
            && tx.consistencyFact
            && tx.characterTimeline
            && tx.characterCandidate
            && tx.knowledgeChunk
          ) {
            await invalidateManualChapterProjections(tx, novelId, item.chapterId);
          }
          jobsToSupersede.push({ chapterId: item.chapterId, reason: "chapter_cleared" });
          trackHistoryImpact(item.chapterId, Math.min(oldOrder ?? item.chapter.chapterOrder, item.chapter.chapterOrder), "chapter_cleared");
        }
        await tryCompletePageContractSyncIfRefreshed(tx, novelId, item.chapter);
      }
      if (plan.updates.length > 0) {
        await tx.storyPlan.updateMany({
          where: { novelId, level: "chapter", chapterId: { in: plan.updates.map((item) => item.chapterId) } },
          data: { status: "stale" },
        });
      }
      for (const item of plan.deletes) {
        const expectedContent = expectedContentByChapterId.get(item.chapterId);
        const deleted = await tx.chapter.deleteMany({
          where: {
            id: item.chapterId,
            novelId,
            proseLocked: false,
            ...(expectedContent !== undefined ? { content: expectedContent } : {}),
          },
        });
        if (!deleted.count) await rejectChangedChapter(tx, novelId, item.chapterId);
        jobsToSupersede.push({ chapterId: item.chapterId, reason: "chapter_deleted" });
        const deletedOrder = existingOrderByChapterId.get(item.chapterId);
        if (typeof deletedOrder === "number") {
          trackHistoryImpact(null, deletedOrder, "chapter_deleted");
        }
      }
      // Phase 3: Mutate NovelSideEffectJob AFTER all Chapter writes complete.
      for (const item of jobsToSupersede) {
        await supersedePendingChapterProjectionJobs(tx, novelId, item.chapterId, item.reason);
      }
      const recordedHistoryImpact = historyImpact as { chapterId: string | null; order: number; reason: HistoryEditReason } | null;
      if (recordedHistoryImpact) {
        await recordHistoricalBoundaryInTransaction(tx as unknown as Record<string, any>, {
          novelId,
          editedChapterId: recordedHistoryImpact.chapterId,
          editedChapterOrder: recordedHistoryImpact.order,
          editReason: recordedHistoryImpact.reason,
          immediateVerdict: "changed",
          immediateReason: recordedHistoryImpact.reason === "chapter_reordered"
            ? "卷同步调整了历史章节顺序，下游状态已隔离。"
            : recordedHistoryImpact.reason === "chapter_deleted"
              ? "卷同步删除了历史章节，下游状态已隔离。"
              : "卷同步清空了历史章节正文，下游状态已隔离。",
        });
      }
      const linkedDocument = {
        ...mergedDocument,
        volumes: this.applyChapterLinks(mergedDocument.volumes, linkUpdates),
        activeVersionId: versionId,
        source: "volume" as const,
      };
      await tx.volumePlanVersion.update({
        where: { id: versionId },
        data: {
          contentJson: serializeVolumeWorkspaceDocument(linkedDocument),
        },
      });
      await persistActiveVolumeWorkspace(tx, novelId, linkedDocument, versionId);
    });

    if (options.emitEvent !== false) {
      this.deps.emitVolumeUpdated(novelId, options.volumeUpdateReason ?? "chapter_sync");
    }
    if (options.syncPayoffLedger ?? shouldSyncPayoffLedger) {
      this.deps.syncPayoffLedger(novelId);
    }
    return plan.preview;
  }

  private assertSyncableChapterExecutionContracts(
    document: VolumePlanDocument,
    chapterRange?: VolumeSyncInput["executionContractChapterRange"],
  ): void {
    for (const volume of document.volumes) {
      for (const chapter of volume.chapters) {
        if (
          chapterRange
          && (chapter.chapterOrder < chapterRange.startOrder || chapter.chapterOrder > chapterRange.endOrder)
        ) {
          continue;
        }
        const hasExecutionArtifact = Boolean(chapter.taskSheet?.trim() || chapter.sceneCards?.trim());
        if (!hasExecutionArtifact) {
          continue;
        }
        const result = assessChapterExecutionContractShape({
          novelId: document.novelId,
          volumeId: volume.id,
          chapterId: chapter.id,
          chapterOrder: chapter.chapterOrder,
          title: chapter.title,
          summary: chapter.summary,
          purpose: chapter.purpose,
          exclusiveEvent: chapter.exclusiveEvent,
          endingState: chapter.endingState,
          nextChapterEntryState: chapter.nextChapterEntryState,
          conflictLevel: chapter.conflictLevel,
          revealLevel: chapter.revealLevel,
          targetWordCount: chapter.targetWordCount,
          mustAvoid: chapter.mustAvoid,
          payoffRefs: chapter.payoffRefs,
          taskSheet: chapter.taskSheet,
          sceneCards: chapter.sceneCards,
        });
        if (!result.canEnterExecution) {
          throw new Error(`第 ${chapter.chapterOrder} 章执行合同未通过质量门禁，不能连接到章节执行区。${formatChapterTaskSheetQualityFailure(result)}`);
        }
      }
    }
  }
}
