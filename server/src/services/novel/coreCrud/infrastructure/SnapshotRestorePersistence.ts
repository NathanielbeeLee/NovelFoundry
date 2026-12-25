import type { ContentProvenance } from "@novelfoundry/shared/types/canonicalState";
import { prisma } from "../../../../db/prisma";
import { lockProjectionSourceRow } from "../../../../modules/novel/quality/sourceRowLock";
import {
  captureChapterEvidenceInTransaction,
  recordHistoricalBoundaryInTransaction,
  type HistoryEvidenceSnapshot,
} from "../../../state/history";
import {
  buildContentHash,
  createChapterSaveEventId,
  enqueueChapterProjectionSyncInTransaction,
  invalidateManualChapterProjections,
  notifyChapterProjectionOutbox,
  resolveProvenanceFromCheckpoints,
} from "../../artifacts/manualPersistence";
import { ChapterProseLockedError } from "../ChapterProseLock";

type SnapshotChapterInput = {
  id: string;
  title?: string;
  order?: number;
  content?: string | null;
  contentProvenance?: ContentProvenance;
};

async function resolveRestoredChapterProvenance(
  tx: Record<string, any>,
  novelId: string,
  chapter: SnapshotChapterInput,
  contentHash: string,
): Promise<ContentProvenance> {
  if (chapter.contentProvenance === "debt" || chapter.contentProvenance === "confirmed") {
    return chapter.contentProvenance;
  }
  if (typeof tx.chapterArtifactSyncCheckpoint?.findMany === "function") {
    const checkpoints = await tx.chapterArtifactSyncCheckpoint.findMany({
      where: {
        novelId,
        chapterId: chapter.id,
        contentHash,
        artifactType: "artifact_delta",
      },
      orderBy: { updatedAt: "desc" },
      select: { status: true, updatedAt: true, metadataJson: true },
    });
    const resolved = resolveProvenanceFromCheckpoints(checkpoints);
    if (resolved) {
      return resolved;
    }
  }
  // Legacy snapshots or chapters without a succeeded checkpoint endorsement default
  // conservatively to "debt" so unverified text routes canonical state to pending_review.
  return "debt";
}

export async function restoreSnapshotContent(novelId: string, snapshot: {
  outline?: string | null;
  structuredOutline?: string | null;
  chapters?: SnapshotChapterInput[];
}): Promise<void> {
  const chapters = (Array.isArray(snapshot.chapters) ? snapshot.chapters : [])
    .filter((chapter): chapter is SnapshotChapterInput => Boolean(chapter?.id))
    .slice()
    // Lock all chapters in the exact global ascending chapterId order used by runWithChapterSource
    // to prevent AB/BA deadlocks under PostgreSQL Read Committed.
    .sort((left, right) => left.id.localeCompare(right.id));
  const saveEventIdByChapterId = new Map(
    chapters.map((chapter) => [chapter.id, createChapterSaveEventId()]),
  );
  let enqueuedAny = false;

  await prisma.$transaction(async (tx) => {
    // Phase 0 & 1: Global lock order: Novel FIRST -> Chapter ASC -> NovelSideEffectJob.
    await lockProjectionSourceRow(tx, "novel", novelId, novelId);
    for (const chapter of chapters) {
      await lockProjectionSourceRow(tx, "chapter", chapter.id, novelId);
    }

    const novelData: { outline?: string | null; structuredOutline?: string | null } = {};
    if (snapshot.outline !== undefined) {
      novelData.outline = snapshot.outline;
    }
    if (snapshot.structuredOutline !== undefined) {
      novelData.structuredOutline = snapshot.structuredOutline;
    }
    if (Object.keys(novelData).length > 0) {
      await tx.novel.update({
        where: { id: novelId },
        data: novelData,
      });
    }

    // Phase 2: Update all locked chapters and invalidate stale derived projections.
    const outboxToEnqueue: Array<{
      chapterId: string;
      saveEventId: string;
      content: string;
      contentProvenance: ContentProvenance;
    }> = [];
    const tracksHistory = Boolean((tx as unknown as Record<string, unknown>).novelHistoryBoundary);
    let lowestChangedBoundary: {
      chapterId: string;
      order: number;
      saveEventId: string;
      beforeEvidence: HistoryEvidenceSnapshot | null;
      changedCount: number;
      clearedOrReordered: boolean;
    } | null = null;
    const recordChangedBoundary = (entry: {
      chapterId: string;
      order: number;
      saveEventId: string;
      beforeEvidence: HistoryEvidenceSnapshot | null;
      clearedOrReordered: boolean;
    }) => {
      if (!lowestChangedBoundary) {
        lowestChangedBoundary = { ...entry, changedCount: 1 };
        return;
      }
      lowestChangedBoundary.changedCount += 1;
      if (entry.clearedOrReordered) {
        lowestChangedBoundary.clearedOrReordered = true;
      }
      if (entry.order < lowestChangedBoundary.order) {
        lowestChangedBoundary.chapterId = entry.chapterId;
        lowestChangedBoundary.order = entry.order;
        lowestChangedBoundary.saveEventId = entry.saveEventId;
        lowestChangedBoundary.beforeEvidence = entry.beforeEvidence;
      }
    };

    for (const chapter of chapters) {
      const hasContentUpdate = chapter.content !== undefined;
      const previous = (hasContentUpdate || chapter.order !== undefined)
        ? await tx.chapter.findFirst({ where: { id: chapter.id, novelId }, select: { id: true, order: true, content: true } })
        : null;
      const beforeEvidence = tracksHistory && previous && (hasContentUpdate || chapter.order !== undefined)
        ? await captureChapterEvidenceInTransaction(tx as unknown as Record<string, any>, novelId, chapter.id, {
          chapterOrder: previous.order,
          content: previous.content,
        })
        : null;
      const result = await tx.chapter.updateMany({
        where: {
          id: chapter.id,
          novelId,
          ...(hasContentUpdate ? { OR: [{ proseLocked: false }, { content: chapter.content }] } : {}),
        },
        data: {
          ...(chapter.title !== undefined ? { title: chapter.title } : {}),
          ...(chapter.order !== undefined ? { order: chapter.order } : {}),
          ...(hasContentUpdate ? { content: chapter.content } : {}),
        },
      });
      if (!result.count) {
        const exists = previous ?? await tx.chapter.findFirst({ where: { id: chapter.id, novelId }, select: { id: true } });
        if (exists) {
          throw new ChapterProseLockedError(chapter.id);
        }
        continue;
      }
      const orderChanged = Boolean(previous && typeof chapter.order === "number" && previous.order !== chapter.order);
      if (hasContentUpdate) {
        const restoredContent = chapter.content ?? "";
        const restoredHash = buildContentHash(restoredContent);
        const hashChanged = restoredHash !== buildContentHash(previous?.content ?? "");
        const isBlank = !restoredContent.trim();
        const contentProvenance = isBlank
          ? "confirmed"
          : await resolveRestoredChapterProvenance(tx, novelId, chapter, restoredHash);
        const requiresProvenanceReconcile = !isBlank && (
          chapter.contentProvenance === "debt" || contentProvenance === "debt"
        );
        const chapterSaveEventId = saveEventIdByChapterId.get(chapter.id) ?? createChapterSaveEventId();
        if (hashChanged || isBlank || requiresProvenanceReconcile) {
          if (
            tx.chapterSummary
            && tx.consistencyFact
            && tx.characterTimeline
            && tx.characterCandidate
            && tx.knowledgeChunk
          ) {
            await invalidateManualChapterProjections(tx, novelId, chapter.id);
          }
          outboxToEnqueue.push({
            chapterId: chapter.id,
            saveEventId: chapterSaveEventId,
            content: restoredContent,
            contentProvenance,
          });
        }
        if (tracksHistory && (hashChanged || orderChanged)) {
          const affectedOrder = Math.min(
            previous?.order ?? chapter.order ?? 0,
            typeof chapter.order === "number" ? chapter.order : (previous?.order ?? 0),
          );
          recordChangedBoundary({
            chapterId: chapter.id,
            order: affectedOrder,
            saveEventId: chapterSaveEventId,
            beforeEvidence,
            clearedOrReordered: isBlank || orderChanged,
          });
        }
      } else if (tracksHistory && orderChanged && previous) {
        recordChangedBoundary({
          chapterId: chapter.id,
          order: Math.min(previous.order, chapter.order!),
          saveEventId: saveEventIdByChapterId.get(chapter.id) ?? createChapterSaveEventId(),
          beforeEvidence,
          clearedOrReordered: true,
        });
      }
    }

    // Phase 3: Mutate NovelSideEffectJob AFTER all Chapter locks and writes complete.
    for (const item of outboxToEnqueue) {
      const queued = await enqueueChapterProjectionSyncInTransaction(tx, {
        novelId,
        chapterId: item.chapterId,
        saveEventId: item.saveEventId,
        content: item.content,
        artifactSyncMode: "adaptive",
        contentProvenance: item.contentProvenance,
      });
      if (queued) {
        enqueuedAny = true;
      }
    }

    const finalBoundary = lowestChangedBoundary as {
      chapterId: string;
      order: number;
      saveEventId: string;
      beforeEvidence: HistoryEvidenceSnapshot | null;
      changedCount: number;
      clearedOrReordered: boolean;
    } | null;
    if (tracksHistory && finalBoundary) {
      const immediateChanged = finalBoundary.clearedOrReordered || finalBoundary.changedCount > 1;
      await recordHistoricalBoundaryInTransaction(tx as unknown as Record<string, any>, {
        novelId,
        editedChapterId: finalBoundary.chapterId,
        editedChapterOrder: finalBoundary.order,
        editReason: "snapshot_restore",
        saveEventId: finalBoundary.saveEventId,
        beforeEvidence: finalBoundary.beforeEvidence,
        ...(immediateChanged
          ? { immediateVerdict: "changed" as const, immediateReason: "全书快照恢复改写了历史章节，下游状态已隔离。" }
          : {}),
      });
    }
  });

  if (enqueuedAny) {
    notifyChapterProjectionOutbox();
  }
}
