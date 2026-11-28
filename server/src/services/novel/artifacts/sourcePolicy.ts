/** Shared freshness contract for artifact production and read-only diagnostics. */
export const SOURCE_FRESHNESS_VERSION = 1;
export const ARTIFACT_SYNC_RUNNING_STALE_MS = 15 * 60 * 1000;
export { currentChapterSummary, buildContentHash } from "./domain/ChapterSourceIdentity";
