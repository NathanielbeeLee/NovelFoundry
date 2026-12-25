import { currentPolishScope } from "../../../modules/novel/quality/polishPersistence";
import type { RagOwnerType } from "../../rag/types";
import {
  artifactPrisma as prisma,
  runWithChapterSource,
  StaleChapterSourceError,
  buildContentHash,
  createChapterSaveEventId,
  enqueueChapterProjectionSyncInTransaction,
  findLatestChapterProjectionOutboxJob,
  hasCoveredChapterProjectionOutboxJob,
  notifyChapterProjectionOutbox,
  projectionSyncModeCovers,
  supersedePendingChapterProjectionJobs,
} from "../artifacts/persistence";
import { ragServices } from "../../rag";
import { briefSummary, extractFacts } from "../novelP0Utils";
import { chapterArtifactBackgroundSyncService } from "./ChapterArtifactBackgroundSyncService";
import type { ArtifactSyncMode } from "../novelCoreShared";
import type { ContentProvenance } from "@novelfoundry/shared/types/canonicalState";
import {
  chapterLifecycleService,
  type ChapterLifecycleService,
} from "./lifecycle";

export interface ChapterArtifactSyncOptions {
  signal?: AbortSignal;
  scheduleBackgroundSync?: boolean;
  artifactSyncMode?: ArtifactSyncMode;
  syncArtifacts?: boolean;
  awaitArtifactDelta?: boolean;
  skipLegacySummaryAndFacts?: boolean;
  provider?: string;
  model?: string;
  temperature?: number;
  contentProvenance?: ContentProvenance;
  expectedContent?: string | null;
  durableOutboxAlreadyEnqueued?: boolean;
}

export class ChapterArtifactSyncService {
  constructor(
    private readonly lifecycleService: Pick<ChapterLifecycleService, "saveWorkingContent"> = chapterLifecycleService,
  ) { }

  async saveDraftAndArtifacts(
    novelId: string,
    chapterId: string,
    content: string,
    generationState: "drafted" | "repaired",
    options: ChapterArtifactSyncOptions = {},
  ): Promise<void> {
    const artifactSyncMode = options.artifactSyncMode ?? "adaptive";
    const shouldQueueAsyncOutboxInSave = options.syncArtifacts !== false
      && options.scheduleBackgroundSync !== false
      && !options.awaitArtifactDelta
      && artifactSyncMode !== "strict"
      && !currentPolishScope();
    const saveEventId = createChapterSaveEventId();
    const safeContent = await this.lifecycleService.saveWorkingContent({
      novelId,
      chapterId,
      content,
      generationState,
      ...(options.expectedContent !== undefined ? { expectedContent: options.expectedContent } : {}),
      outboxProjection: shouldQueueAsyncOutboxInSave
        ? {
            saveEventId,
            artifactSyncMode,
            contentProvenance: options.contentProvenance,
            provider: options.provider,
            model: options.model,
            temperature: options.temperature,
          }
        : "supersede_only",
    });
    if (options.syncArtifacts === false) {
      return;
    }
    await this.syncChapterArtifacts(novelId, chapterId, safeContent, {
      ...options,
      durableOutboxAlreadyEnqueued: shouldQueueAsyncOutboxInSave,
    });
  }

  async syncChapterArtifacts(
    novelId: string,
    chapterId: string,
    content: string,
    options: ChapterArtifactSyncOptions = {},
  ): Promise<void> {
    options.signal?.throwIfAborted();
    const contentHash = buildContentHash(content);
    const artifactSyncMode = options.artifactSyncMode ?? "adaptive";
    const shouldRunInline = Boolean(
      options.awaitArtifactDelta || artifactSyncMode === "strict" || currentPolishScope(),
    );
    const shouldEnqueueDurableOutbox = options.scheduleBackgroundSync !== false
      && !shouldRunInline
      && !options.durableOutboxAlreadyEnqueued
      && Boolean(content.trim());
    const saveEventId = createChapterSaveEventId();
    let outboxEnqueued = Boolean(options.durableOutboxAlreadyEnqueued);
    let yieldedToNewerOutbox = false;
    let priorLatestJobId: string | null = null;

    const timelineIds = await runWithChapterSource({ novelId, chapterId, contentHash, signal: options.signal }, async () => {
      if (!options.skipLegacySummaryAndFacts) {
        const facts = extractFacts(content);
        const summary = briefSummary(content, facts);

        await prisma.$transaction(async (tx) => {
          await tx.chapterSummary.upsert({
            where: { chapterId },
            update: {
              summary,
              sourceContentHash: contentHash,
              keyEvents: facts.map((item) => item.content).slice(0, 3).join(""),
              characterStates: facts.filter((item) => item.category === "character").map((item) => item.content).slice(0, 3).join(""),
            },
            create: {
              novelId,
              chapterId,
              summary,
              sourceContentHash: contentHash,
              keyEvents: facts.map((item) => item.content).slice(0, 3).join(""),
              characterStates: facts.filter((item) => item.category === "character").map((item) => item.content).slice(0, 3).join(""),
            },
          });

          await tx.consistencyFact.deleteMany({ where: { novelId, chapterId, source: "chapter_auto_extract" } });
          if (facts.length > 0) {
            await tx.consistencyFact.createMany({
              data: facts.map((item) => ({
                novelId,
                chapterId,
                category: item.category,
                content: item.content,
                source: "chapter_auto_extract",
              })),
            });
          }
        });
      }

      const ids = await this.syncCharacterTimelineForChapter(novelId, chapterId, content);
      if (shouldEnqueueDurableOutbox) {
        const queued = await enqueueChapterProjectionSyncInTransaction(prisma, {
          novelId,
          chapterId,
          saveEventId,
          content,
          artifactSyncMode,
          contentProvenance: options.contentProvenance,
          provider: options.provider,
          model: options.model,
          temperature: options.temperature,
        });
        outboxEnqueued = Boolean(queued);
      } else if (options.scheduleBackgroundSync !== false && shouldRunInline) {
        const polishScope = currentPolishScope();
        if (polishScope) {
          await supersedePendingChapterProjectionJobs(
            prisma,
            novelId,
            chapterId,
            `superseded_by_polish_revision:${polishScope.revisionId}`,
          );
        } else {
          // If a newer save event already enqueued an active outbox job for this exact
          // contentHash covering at least this sync mode (e.g. A1 -> B2 -> A3 while A1 was reviewing),
          // yield to that newer durable owner instead of cancelling it and walking away with zero projections.
          const coverage = await hasCoveredChapterProjectionOutboxJob(prisma, novelId, chapterId, contentHash, {
            requiredSyncMode: artifactSyncMode,
            activeOnly: true,
          });
          if (coverage === "active") {
            yieldedToNewerOutbox = true;
          } else {
            await supersedePendingChapterProjectionJobs(
              prisma,
              novelId,
              chapterId,
              "superseded_by_inline_sync",
              { excludeContentHash: contentHash },
            );
            priorLatestJobId = (await findLatestChapterProjectionOutboxJob(prisma, novelId, chapterId, {
              excludeSuperseded: true,
            }))?.id ?? null;
          }
        }
      }
      return ids;
    });
    options.signal?.throwIfAborted();
    for (const id of timelineIds) this.queueRagUpsert("character_timeline", id);
    if (options.scheduleBackgroundSync !== false) {
      if (yieldedToNewerOutbox) {
        notifyChapterProjectionOutbox();
      } else if (shouldRunInline) {
        try {
          await chapterArtifactBackgroundSyncService.runChapterSyncNow(novelId, chapterId, content, {
            artifactSyncMode,
            provider: options.provider,
            model: options.model,
            temperature: options.temperature,
            contentProvenance: options.contentProvenance,
            signal: options.signal,
            rethrowErrors: !currentPolishScope(),
          });
        } catch (error) {
          options.signal?.throwIfAborted();
          if (currentPolishScope()) {
            throw error;
          }
          // Preserve durability when an inline sync encounters transient AI or metadata-stale errors.
          await this.enqueueInlineFallbackProjectionJob(novelId, chapterId, content, {
            artifactSyncMode,
            contentProvenance: options.contentProvenance,
            provider: options.provider,
            model: options.model,
            temperature: options.temperature,
            priorLatestJobId,
          });
        }
      } else if (outboxEnqueued) {
        notifyChapterProjectionOutbox();
      } else {
        chapterArtifactBackgroundSyncService.scheduleChapterSync(novelId, chapterId, content, {
          artifactSyncMode,
          provider: options.provider,
          model: options.model,
          temperature: options.temperature,
          contentProvenance: options.contentProvenance,
          signal: options.signal,
        });
      }
    }
    options.signal?.throwIfAborted();
    this.queueRagUpsert("chapter", chapterId);
    this.queueRagUpsert("chapter_summary", chapterId);
    this.queueRagUpsert("novel", novelId);

    const factRows = await prisma.consistencyFact.findMany({
      where: { novelId, chapterId },
      select: { id: true },
    });
    for (const fact of factRows) {
      this.queueRagUpsert("consistency_fact", fact.id);
    }

  }

  private async syncCharacterTimelineForChapter(novelId: string, chapterId: string, content: string): Promise<string[]> {
    const [chapter, characters] = await Promise.all([
      prisma.chapter.findFirst({
        where: { id: chapterId, novelId },
        select: { order: true, title: true },
      }),
      prisma.character.findMany({
        where: { novelId },
        select: { id: true, name: true },
      }),
    ]);

    if (!chapter || characters.length === 0) {
      return [];
    }

    const events: Array<{
      novelId: string;
      characterId: string;
      chapterId: string;
      chapterOrder: number;
      title: string;
      content: string;
      source: string;
    }> = [];

    for (const character of characters) {
      const lines = content
        .split(/[\n。！？!?]/)
        .map((item) => item.trim())
        .filter((item) => item.length >= 8 && item.includes(character.name))
        .slice(0, 3);
      for (const line of lines) {
        events.push({
          novelId,
          characterId: character.id,
          chapterId,
          chapterOrder: chapter.order,
          title: `${chapter.order} - ${chapter.title}`,
          content: line,
          source: "chapter_extract",
        });
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.characterTimeline.deleteMany({
        where: {
          novelId,
          chapterId,
          source: "chapter_extract",
        },
      });
      if (events.length > 0) {
        await tx.characterTimeline.createMany({ data: events });
      }
    });

    const timelines = await prisma.characterTimeline.findMany({
      where: {
        novelId,
        chapterId,
        source: "chapter_extract",
      },
      select: { id: true },
    });
    return timelines.map((timeline) => timeline.id);
  }

  private async enqueueInlineFallbackProjectionJob(
    novelId: string,
    chapterId: string,
    content: string,
    options: Pick<ChapterArtifactSyncOptions, "artifactSyncMode" | "contentProvenance" | "provider" | "model" | "temperature"> & {
      priorLatestJobId: string | null;
    },
  ): Promise<void> {
    if (!content.trim()) {
      return;
    }
    const contentHash = buildContentHash(content);
    const artifactSyncMode = options.artifactSyncMode ?? "adaptive";
    const fallbackSaveEventId = createChapterSaveEventId();
    try {
      let queued = false;
      await runWithChapterSource({ novelId, chapterId, contentHash }, async () => {
        // Inspect the newest non-superseded outbox job (active OR cleanly succeeded) for this
        // chapter by exact job ID rather than millisecond timestamps. If a DIFFERENT newer job
        // arrived after inline sync started, never reclaim projection ownership or enqueue a
        // stale confirmed fallback over a newer debt save.
        const latestJob = await findLatestChapterProjectionOutboxJob(prisma, novelId, chapterId, {
          excludeSuperseded: true,
        });
        const latestIsActive = Boolean(
          latestJob && (latestJob.status === "pending" || latestJob.status === "running" || latestJob.status === "failed"),
        );
        if (latestJob && latestJob.payload.contentHash === contentHash) {
          if (latestJob.id !== options.priorLatestJobId) {
            queued = latestIsActive;
            return;
          }
          if (latestIsActive && projectionSyncModeCovers(latestJob.payload.artifactSyncMode, artifactSyncMode)) {
            queued = true;
            return;
          }
        }
        const currentChapter = await prisma.chapter.findFirst({
          where: { id: chapterId, novelId },
          select: { chapterStatus: true },
        });
        const effectiveProvenance: ContentProvenance | undefined = (
          currentChapter?.chapterStatus === "needs_repair"
          || (latestJob?.payload.contentHash === contentHash && latestJob.payload.contentProvenance === "debt")
          || options.contentProvenance === "debt"
        )
          ? "debt"
          : options.contentProvenance;
        const created = await enqueueChapterProjectionSyncInTransaction(prisma, {
          novelId,
          chapterId,
          saveEventId: fallbackSaveEventId,
          content,
          artifactSyncMode,
          contentProvenance: effectiveProvenance,
          provider: options.provider,
          model: options.model,
          temperature: options.temperature,
        });
        queued = Boolean(created);
      });
      if (queued) {
        notifyChapterProjectionOutbox();
      }
    } catch (fallbackError) {
      if (fallbackError instanceof StaleChapterSourceError) {
        // Prose already changed; the newer save event owns projection.
        return;
      }
      console.warn("[chapter-artifact-sync] failed to enqueue durable fallback projection job", {
        novelId,
        chapterId,
        artifactSyncMode,
        error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
      });
      throw fallbackError;
    }
  }

  private queueRagUpsert(ownerType: RagOwnerType, ownerId: string): void {
    void ragServices.ragIndexService.enqueueUpsert(ownerType, ownerId).catch(() => { });
  }
}
