import type { ContentProvenance } from "@novelfoundry/shared/types/canonicalState";
import { prisma } from "../../../../db/prisma";
import { lockProjectionSourceRow } from "../../../../modules/novel/quality/sourceRowLock";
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

    for (const chapter of chapters) {
      const hasContentUpdate = chapter.content !== undefined;
      const previous = hasContentUpdate
        ? await tx.chapter.findFirst({ where: { id: chapter.id, novelId }, select: { id: true, content: true } })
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
            saveEventId: saveEventIdByChapterId.get(chapter.id) ?? createChapterSaveEventId(),
            content: restoredContent,
            contentProvenance,
          });
        }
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
  });

  if (enqueuedAny) {
    notifyChapterProjectionOutbox();
  }
}
