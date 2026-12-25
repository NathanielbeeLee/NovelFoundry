export { buildSummarySourceHash } from "./domain/RagSummarySourceIdentity";
export { buildChapterProjectionSourceRevision } from "./domain/ChapterProjectionSourceRevision";
export {
  buildActiveVectorConfigFingerprint,
  buildActiveVectorConfigIdentity,
  buildVectorConfigFingerprint,
  classifyVectorErrorCode,
  isChunkNeedsVectorBackfill,
  isVectorChunkReadyForConfig,
  LOCAL_EMBED_MODEL,
  LOCAL_EMBED_PROVIDER,
  LOCAL_EMBED_VERSION,
  mergeChunkVectorMetadata,
  parseChunkMetadataRecord,
  readChunkVectorMetadata,
  type ChunkVectorMetadata,
  type RagVectorConfigIdentity,
  type RagVectorStatus,
} from "./domain/RagVectorMetadata";
