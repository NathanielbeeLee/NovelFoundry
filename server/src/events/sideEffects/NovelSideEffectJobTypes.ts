export const NOVEL_SIDE_EFFECT_PAYLOAD_VERSION = 1;

export const NOVEL_SIDE_EFFECT_JOB_TYPES = [
  "character.volumeRebuild",
  "character.postDraftEnrichment",
  "novel.pipelineSnapshot",
  "payoff.bookContractSync",
  "chapter.projectionSync",
  "history.earlyCutoff",
] as const;

export type NovelSideEffectJobType = (typeof NOVEL_SIDE_EFFECT_JOB_TYPES)[number];

export type NovelSideEffectJobStatus = "pending" | "running" | "succeeded" | "failed" | "dead";

export class SideEffectLeaseLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SideEffectLeaseLostError";
  }
}

/** Signals transient contention (e.g. another active inline sync) that should defer without burning maxAttempts. */
export class SideEffectDeferRetryError extends Error {
  constructor(
    message: string,
    readonly delayMs = 15_000,
  ) {
    super(message);
    this.name = "SideEffectDeferRetryError";
  }
}

export interface CharacterVolumeRebuildPayload {
  novelId: string;
  sourceType: "volume_projection";
}

export interface CharacterPostDraftEnrichmentPayload {
  novelId: string;
}

export interface PipelineSnapshotPayload {
  novelId: string;
  jobId: string;
  label: string;
}

export interface BookContractPayoffSyncPayload {
  novelId: string;
}

export interface ChapterProjectionSyncPayload {
  novelId: string;
  chapterId: string;
  saveEventId: string;
  contentHash: string;
  artifactSyncMode: "adaptive" | "strict" | "deferred";
  contentProvenance?: "confirmed" | "debt";
  provider?: string;
  model?: string;
  temperature?: number;
}

export interface HistoryEarlyCutoffPayload {
  novelId: string;
  boundaryId: string;
  chapterId: string;
  saveEventId?: string;
  afterContentHash: string;
  provider?: string;
  model?: string;
  temperature?: number;
}

export type NovelSideEffectPayload =
  | CharacterVolumeRebuildPayload
  | CharacterPostDraftEnrichmentPayload
  | PipelineSnapshotPayload
  | BookContractPayoffSyncPayload
  | ChapterProjectionSyncPayload
  | HistoryEarlyCutoffPayload;

export interface EnqueueNovelSideEffectJobInput {
  novelId?: string | null;
  jobType: NovelSideEffectJobType;
  idempotencyKey: string;
  payload: NovelSideEffectPayload;
  payloadVersion?: number;
  runAfter?: Date;
  maxAttempts?: number;
}

export interface NovelSideEffectLeaseOptions {
  workerId: string;
  leaseMs: number;
  now?: Date;
}

export interface NovelSideEffectExecutionContext {
  signal?: AbortSignal;
  now?: () => Date;
}
