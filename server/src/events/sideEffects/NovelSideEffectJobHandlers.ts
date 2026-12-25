import type { NovelSideEffectJob } from "@prisma/client";
import { getSharedNovelServices } from "../../services/novel/application/sharedNovelServices";
import { buildContentHash } from "../../services/novel/artifacts/domain/ChapterSourceIdentity";
import { characterDynamicsService } from "../../services/novel/dynamics/CharacterDynamicsService";
import {
  chapterArtifactBackgroundSyncService,
  type ChapterArtifactBackgroundSyncOptions,
} from "../../services/novel/runtime/ChapterArtifactBackgroundSyncService";
import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import { payoffLedgerSyncService } from "../../services/payoff/PayoffLedgerSyncService";
import { historyEarlyCutoffService } from "../../services/state/history";
import { prisma } from "../../db/prisma";
import {
  type BookContractPayoffSyncPayload,
  type ChapterProjectionSyncPayload,
  type HistoryEarlyCutoffPayload,
  NOVEL_SIDE_EFFECT_PAYLOAD_VERSION,
  type NovelSideEffectExecutionContext,
  type CharacterPostDraftEnrichmentPayload,
  type CharacterVolumeRebuildPayload,
  type PipelineSnapshotPayload,
  SideEffectLeaseLostError,
} from "./NovelSideEffectJobTypes";

export class UnsupportedNovelSideEffectPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedNovelSideEffectPayloadError";
  }
}

function parsePayload<T>(job: NovelSideEffectJob): T {
  if (job.payloadVersion !== NOVEL_SIDE_EFFECT_PAYLOAD_VERSION) {
    throw new UnsupportedNovelSideEffectPayloadError(
      `Unsupported novel side effect payload version ${job.payloadVersion}.`,
    );
  }
  const parsed = JSON.parse(job.payloadJson) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UnsupportedNovelSideEffectPayloadError("Novel side effect payload must be an object.");
  }
  return parsed as T;
}

function parseChapterProjectionSyncPayload(job: NovelSideEffectJob): ChapterProjectionSyncPayload {
  const payload = parsePayload<Partial<ChapterProjectionSyncPayload>>(job);
  if (
    typeof payload.novelId !== "string" || !payload.novelId.trim()
    || typeof payload.chapterId !== "string" || !payload.chapterId.trim()
    || typeof payload.saveEventId !== "string" || !payload.saveEventId.trim()
    || typeof payload.contentHash !== "string" || !payload.contentHash.trim()
  ) {
    throw new UnsupportedNovelSideEffectPayloadError(
      "Chapter projection sync payload is missing required fields.",
    );
  }
  const artifactSyncMode = payload.artifactSyncMode === "strict"
    || payload.artifactSyncMode === "deferred"
    || payload.artifactSyncMode === "adaptive"
    ? payload.artifactSyncMode
    : "adaptive";
  const contentProvenance = payload.contentProvenance === "debt" || payload.contentProvenance === "confirmed"
    ? payload.contentProvenance
    : undefined;
  return {
    novelId: payload.novelId,
    chapterId: payload.chapterId,
    saveEventId: payload.saveEventId,
    contentHash: payload.contentHash,
    artifactSyncMode,
    ...(contentProvenance ? { contentProvenance } : {}),
    ...(typeof payload.provider === "string" && payload.provider.trim() ? { provider: payload.provider } : {}),
    ...(typeof payload.model === "string" && payload.model.trim() ? { model: payload.model } : {}),
    ...(typeof payload.temperature === "number" && Number.isFinite(payload.temperature)
      ? { temperature: payload.temperature }
      : {}),
  };
}

export class NovelSideEffectJobHandlers {
  constructor(
    private readonly dependencies: {
      syncPayoffLedger?: (novelId: string) => Promise<unknown>;
      runChapterProjectionSync?: (
        novelId: string,
        chapterId: string,
        content: string,
        options: ChapterArtifactBackgroundSyncOptions,
      ) => Promise<void>;
      loadChapterContent?: (novelId: string, chapterId: string) => Promise<string | null>;
      evaluateHistoryBoundary?: (
        payload: HistoryEarlyCutoffPayload,
        context?: { jobId: string; leaseOwner: string; signal?: AbortSignal; now?: () => Date },
      ) => Promise<unknown>;
    } = {},
  ) {}

  async execute(job: NovelSideEffectJob, context?: NovelSideEffectExecutionContext): Promise<void> {
    switch (job.jobType) {
      case "character.volumeRebuild": {
        const payload = parsePayload<CharacterVolumeRebuildPayload>(job);
        await characterDynamicsService.rebuildDynamics(payload.novelId, {
          sourceType: payload.sourceType,
        });
        return;
      }
      case "character.postDraftEnrichment": {
        const payload = parsePayload<CharacterPostDraftEnrichmentPayload>(job);
        const activeProduction = await prisma.generationJob.findFirst({
          where: {
            novelId: payload.novelId,
            status: { in: ["queued", "running"] },
          },
          select: { id: true },
        });
        if (activeProduction) {
          throw new Error("正文生产仍在运行，延迟角色增强等待低优先级重试。");
        }
        await getSharedNovelServices().runDeferredCharacterEnhancements(payload.novelId);
        return;
      }
      case "novel.pipelineSnapshot": {
        const payload = parsePayload<PipelineSnapshotPayload>(job);
        await getSharedNovelServices().createNovelSnapshot(
          payload.novelId,
          "auto_milestone",
          payload.label,
        );
        return;
      }
      case "payoff.bookContractSync": {
        const payload = parsePayload<BookContractPayoffSyncPayload>(job);
        await (this.dependencies.syncPayoffLedger ?? ((novelId: string) => (
          payoffLedgerSyncService.syncLedger(novelId)
        )))(payload.novelId);
        return;
      }
      case "chapter.projectionSync": {
        const payload = parseChapterProjectionSyncPayload(job);
        if (!job.leaseOwner) {
          throw new SideEffectLeaseLostError(`Chapter projection job ${job.id} has no active lease owner.`);
        }
        const content = this.dependencies.loadChapterContent
          ? await this.dependencies.loadChapterContent(payload.novelId, payload.chapterId)
          : (await prisma.chapter.findFirst({
              where: { id: payload.chapterId, novelId: payload.novelId },
              select: { content: true },
            }))?.content ?? null;
        if (content === null || !content.trim() || buildContentHash(content) !== payload.contentHash) {
          // Chapter was deleted, cleared, or superseded by newer prose; close cleanly.
          return;
        }
        const runSync = this.dependencies.runChapterProjectionSync
          ?? ((novelId, chapterId, text, options) => (
            chapterArtifactBackgroundSyncService.runChapterSyncNow(novelId, chapterId, text, options)
          ));
        await runSync(payload.novelId, payload.chapterId, content, {
          artifactSyncMode: payload.artifactSyncMode,
          contentProvenance: payload.contentProvenance,
          provider: payload.provider,
          model: payload.model,
          temperature: payload.temperature,
          saveEventId: payload.saveEventId,
          expectedContentHash: payload.contentHash,
          sideEffectFence: {
            jobId: job.id,
            leaseOwner: job.leaseOwner,
            now: context?.now,
          },
          signal: context?.signal,
          rethrowErrors: true,
        });
        return;
      }
      case "history.earlyCutoff": {
        const payload = parsePayload<Partial<HistoryEarlyCutoffPayload>>(job);
        if (
          typeof payload.novelId !== "string" || !payload.novelId.trim()
          || typeof payload.boundaryId !== "string" || !payload.boundaryId.trim()
          || typeof payload.chapterId !== "string" || !payload.chapterId.trim()
          || typeof payload.afterContentHash !== "string" || !payload.afterContentHash.trim()
        ) {
          throw new UnsupportedNovelSideEffectPayloadError(
            "History early-cutoff payload is missing required fields.",
          );
        }
        if (!job.leaseOwner) {
          throw new SideEffectLeaseLostError(`History early-cutoff job ${job.id} has no active lease owner.`);
        }
        const typedPayload: HistoryEarlyCutoffPayload = {
          novelId: payload.novelId,
          boundaryId: payload.boundaryId,
          chapterId: payload.chapterId,
          afterContentHash: payload.afterContentHash,
          ...(typeof payload.saveEventId === "string" && payload.saveEventId.trim()
            ? { saveEventId: payload.saveEventId }
            : {}),
          ...(typeof payload.provider === "string" && payload.provider.trim() ? { provider: payload.provider } : {}),
          ...(typeof payload.model === "string" && payload.model.trim() ? { model: payload.model } : {}),
          ...(typeof payload.temperature === "number" && Number.isFinite(payload.temperature)
            ? { temperature: payload.temperature }
            : {}),
        };
        if (this.dependencies.evaluateHistoryBoundary) {
          await this.dependencies.evaluateHistoryBoundary(typedPayload, {
            jobId: job.id,
            leaseOwner: job.leaseOwner,
            signal: context?.signal,
            now: context?.now,
          });
          return;
        }
        await historyEarlyCutoffService.evaluateBoundary({
          novelId: typedPayload.novelId,
          boundaryId: typedPayload.boundaryId,
          expectedAfterContentHash: typedPayload.afterContentHash,
          expectedSaveEventId: typedPayload.saveEventId,
          provider: typedPayload.provider as LLMProvider | undefined,
          model: typedPayload.model,
          temperature: typedPayload.temperature,
          signal: context?.signal,
          sideEffectFence: {
            jobId: job.id,
            leaseOwner: job.leaseOwner,
            now: context?.now,
          },
        });
        return;
      }
      default:
        throw new UnsupportedNovelSideEffectPayloadError(`Unsupported novel side effect job type ${job.jobType}.`);
    }
  }
}
