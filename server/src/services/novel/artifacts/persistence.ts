export { artifactPrisma, currentChapterSource, runWithChapterSource, StaleChapterSourceError } from "./infrastructure/ChapterSourceTransaction";
export { buildContentHash } from "./domain/ChapterSourceIdentity";
export { invalidateManualChapterProjections } from "./infrastructure/ManualChapterProjectionInvalidation";
export { readRecentChapterSummaries } from "./infrastructure/ChapterSummaryReadStore";
export {
  createChapterSaveEventId,
  enqueueChapterProjectionSyncInTransaction,
  findLatestActiveChapterProjectionOutboxJob,
  findLatestChapterProjectionOutboxJob,
  hasCoveredChapterProjectionOutboxJob,
  notifyChapterProjectionOutbox,
  projectionSyncModeCovers,
  supersedePendingChapterProjectionJobs,
  type ChapterProjectionOutboxInput,
  type ChapterProjectionOutboxJobRecord,
  type ChapterProjectionSideEffectFence,
} from "./infrastructure/ChapterProjectionOutbox";
