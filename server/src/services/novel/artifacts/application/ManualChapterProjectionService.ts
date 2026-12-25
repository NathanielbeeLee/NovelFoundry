import { chapterArtifactBackgroundSyncService } from "../../runtime/ChapterArtifactBackgroundSyncService";
import { buildContentHash } from "../domain/ChapterSourceIdentity";
import {
  hasCoveredChapterProjectionOutboxJob,
  notifyChapterProjectionOutbox,
  resolveProvenanceFromCheckpoints,
} from "../infrastructure/ChapterProjectionOutbox";
import { artifactPrisma, runWithChapterSource, StaleChapterSourceError } from "../infrastructure/ChapterSourceTransaction";
import { queueChapterProjectionIndexes } from "../infrastructure/ChapterProjectionIndexQueue";

/** A committed manual save succeeds independently of AI/index follow-up work. */
export async function scheduleManualChapterProjections(novelId: string, chapterId: string, content: string): Promise<void> {
  try {
    const contentHash = buildContentHash(content);
    const current = await artifactPrisma.chapter.findFirst({
      where: { id: chapterId, novelId }, select: { content: true, updatedAt: true, chapterStatus: true },
    });
    if (!current || buildContentHash(current.content ?? "") !== contentHash) return;
    try {
      await runWithChapterSource({ novelId, chapterId, contentHash }, queueChapterProjectionIndexes);
    } catch (error) {
      if (error instanceof StaleChapterSourceError) return;
      console.warn("[manual-chapter-projections] index scheduling failed; AI sync remains scheduled", {
        novelId, chapterId, error: error instanceof Error ? error.message : String(error),
      });
    }
    // Blank prose has already invalidated automatic projections in the save transaction.
    if (!current.content?.trim()) return;
    const outboxCoverage = await hasCoveredChapterProjectionOutboxJob(
      artifactPrisma,
      novelId,
      chapterId,
      contentHash,
      current.updatedAt,
    );
    if (outboxCoverage === "active") {
      notifyChapterProjectionOutbox();
      return;
    }
    if (outboxCoverage === "completed") {
      return;
    }
    let preservedProvenance: "confirmed" | "debt" | undefined = current.chapterStatus === "needs_repair"
      ? "debt"
      : undefined;
    if (!preservedProvenance && typeof artifactPrisma.chapterArtifactSyncCheckpoint?.findMany === "function") {
      const checkpoints = await artifactPrisma.chapterArtifactSyncCheckpoint.findMany({
        where: {
          novelId,
          chapterId,
          contentHash,
          artifactType: "artifact_delta",
        },
        orderBy: { updatedAt: "desc" },
        select: { status: true, updatedAt: true, metadataJson: true },
      }).catch(() => []);
      preservedProvenance = resolveProvenanceFromCheckpoints(checkpoints);
    }
    if (!preservedProvenance && typeof artifactPrisma.chapterArtifactSyncCheckpoint?.findFirst === "function") {
      chapterArtifactBackgroundSyncService.scheduleChapterSync(novelId, chapterId, current.content);
      return;
    }
    chapterArtifactBackgroundSyncService.scheduleChapterSync(
      novelId,
      chapterId,
      current.content,
      ...(preservedProvenance ? [{ contentProvenance: preservedProvenance }] : []),
    );
  } catch (error) {
    if (error instanceof StaleChapterSourceError) return;
    console.warn("[manual-chapter-projections] saved prose; follow-up scheduling failed", {
      novelId, chapterId, error: error instanceof Error ? error.message : String(error),
    });
  }
}
