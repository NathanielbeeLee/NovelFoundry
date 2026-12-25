import { ChapterProseLockedError } from "../../../../../services/novel/coreCrud/ChapterProseLock";
import { lockProjectionSourceRow } from "../../sourceRowLock";
import {
  applyEarlyCutoffVerdictInTransaction,
  captureChapterEvidenceInTransaction,
  parseHistoryEvidence,
  recordHistoricalBoundaryInTransaction,
} from "../../../../../services/state/history";
import {
  buildContentHash,
  createChapterSaveEventId,
  enqueueChapterProjectionSyncInTransaction,
  findLatestChapterProjectionOutboxJob,
  notifyChapterProjectionOutbox,
  resolveProvenanceFromCheckpoints,
  supersedePendingChapterProjectionJobs,
} from "../../../../../services/novel/artifacts/manualPersistence";
import {
  ARTIFACT_SYNC_RUNNING_STALE_MS,
  SOURCE_FRESHNESS_VERSION,
} from "../../../../../services/novel/artifacts/sourcePolicy";
import { polishRelations } from "../../domain/polish/PolishRelations";
import { Prisma } from "@prisma/client";
import { prisma } from "../../../../../db/prisma";
import { snapshotPolishImage } from "./PolishPersistence";
import { AppError } from "../../../../../middleware/errorHandler";
import { polishEntities, decodeRow, rowJson, type StoredRow, type JournalChange, type PolishEntity } from "../../domain/polish/PolishJournal";

type Db = Record<string, any>;
export function undoConflict(code: string): never { throw new AppError("正文或相关记录已有后续修改，无法安全撤销。请查看润色前后差异。", 409, { code }); }
export const captureComplete = (raw: string | null) => { try { return JSON.parse(raw ?? "{}").captureComplete === true; } catch { return false; } };
export async function hasActivePolishWork(novelId: string, client: Db = prisma as unknown as Db): Promise<boolean> {
  if (
    await client.generationJob.findFirst({ where: { novelId, status: { in: ["queued", "running"] } }, select: { id: true } })
    || await client.novelWorkflowTask.findFirst({ where: { novelId, lane: "auto_director", status: { in: ["queued", "running"] } }, select: { id: true } })
    || await client.chapter.findFirst({ where: { novelId, chapterStatus: "generating" }, select: { id: true } })
  ) {
    return true;
  }
  const now = new Date();
  if (client.novelSideEffectJob) {
    const runningJobs = await client.novelSideEffectJob.findMany({
      where: { novelId, jobType: "chapter.projectionSync", status: "running" },
      select: { id: true, leaseExpiresAt: true },
    });
    if (runningJobs.some((job: { leaseExpiresAt?: Date | null }) => (
      !job.leaseExpiresAt || job.leaseExpiresAt.getTime() > now.getTime()
    ))) {
      return true;
    }
  }
  const runningCheckpoints = await client.chapterArtifactSyncCheckpoint.findMany({
    where: { novelId, status: "running" },
    select: { id: true, updatedAt: true, metadataJson: true },
  });
  const staleCutoffMs = now.getTime() - ARTIFACT_SYNC_RUNNING_STALE_MS;
  for (const ckpt of runningCheckpoints) {
    let leaseJobId: string | null = null;
    try {
      const parsed = JSON.parse(ckpt.metadataJson ?? "{}") as { leaseJobId?: unknown };
      if (typeof parsed?.leaseJobId === "string" && parsed.leaseJobId.trim()) {
        leaseJobId = parsed.leaseJobId;
      }
    } catch {
      leaseJobId = null;
    }
    if (leaseJobId && client.novelSideEffectJob) {
      const holder = await client.novelSideEffectJob.findFirst({
        where: { id: leaseJobId, status: "running" },
        select: { id: true, leaseExpiresAt: true },
      });
      if (holder && (!holder.leaseExpiresAt || holder.leaseExpiresAt.getTime() > now.getTime())) {
        return true;
      }
      continue;
    }
    if (!ckpt.updatedAt || ckpt.updatedAt.getTime() > staleCutoffMs) {
      return true;
    }
  }
  return false;
}
export async function journalMatchesCurrent(changes: JournalChange[], client: Db = prisma as unknown as Db): Promise<boolean> {
  const latest = new Map<string, JournalChange>();
  for (const change of changes) latest.set(`${change.entityType}:${change.entityId}`, change);
  for (const change of latest.values()) {
    if (!polishEntities.includes(change.entityType as PolishEntity)) return false;
    const row = await client[change.entityType].findUnique({ where: { id: change.entityId } });
    if ((row ? rowJson(row) : null) !== change.afterJson) return false;
  }
  return true;
}

async function forbidInboundReferences(tx: Db, entity: string, row: StoredRow): Promise<void> {
  for (const relation of polishRelations().filter((relation) => relation.target === entity)) {
    const where = Object.fromEntries(relation.fields.map((field, index) => [field, row[relation.references[index]]]));
    if (await tx[relation.owner].count({ where })) undoConflict("derived_state_changed");
  }
  // These persisted references deliberately have no database FK.
  const softReferences = [
    { entity: "stateChangeProposal", field: "sourceSnapshotId", target: "storyStateSnapshot" },
    { entity: "openConflict", field: "sourceIssueId", target: "auditIssue" },
  ];
  for (const ref of softReferences.filter((ref) => ref.target === entity)) {
    if (await tx[ref.entity].count({ where: { [ref.field]: row.id } })) undoConflict("derived_state_changed");
  }
  for (const model of Prisma.dmmf.datamodel.models.filter((model) => model.fields.some((field) => field.name === "sourceRefId"))) {
    const delegate = model.name[0].toLowerCase() + model.name.slice(1);
    if (await tx[delegate].count({ where: { sourceRefId: row.id } })) undoConflict("derived_state_changed");
  }
  const jsonReferences: Record<string, Array<[string, string]>> = {
    auditIssue: [["storyPlan", "sourceIssueIdsJson"]],
    storyTimelineEvent: [["storyTimelineEvent", "prerequisiteIdsJson"], ["storyTimelineEvent", "consequenceIdsJson"], ["chapterTimeAnchor", "startsAfterIdsJson"], ["chapterTimeAnchor", "plannedEventIdsJson"], ["chapterTimeAnchor", "endedWithIdsJson"], ["chapterTimeAnchor", "forbiddenEventIdsJson"], ["timelineHook", "relatedEventIdsJson"], ["timelineConstraint", "relatedEventIdsJson"]],
    timelineHook: [["chapterTimeAnchor", "previousHookIdsJson"], ["chapterTimeAnchor", "nextHookIdsJson"], ["timelineConstraint", "relatedHookIdsJson"]],
  };
  for (const [owner, field] of jsonReferences[entity] ?? []) {
    const rows = await tx[owner].findMany({ where: { novelId: row.novelId } });
    for (const item of rows) {
      let refs: unknown; try { refs = JSON.parse(item[field] ?? "[]"); } catch { undoConflict("derived_state_changed"); }
      if (Array.isArray(refs) && refs.includes(row.id)) undoConflict("derived_state_changed");
    }
  }
}

const ragOwner = (entity: string): string | null => ({ chapter: "chapter", chapterSummary: "chapter_summary", character: "character", consistencyFact: "consistency_fact", characterTimeline: "character_timeline" }[entity] ?? null);

export async function undoJournal(input: { novelId: string; revisionId: string; expectedAfterHash: string; backup: unknown }): Promise<{ chapterId: string; status: "undone"; artifactRefreshStatus: "queued" }> {
  const recoverySaveEventId = createChapterSaveEventId();
  let enqueuedRecoveryOutbox = false;
  const result = await prisma.$transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const tracksHistory = Boolean(tx.novelHistoryBoundary);
    if (tracksHistory) {
      await lockProjectionSourceRow(tx as any, "novel", input.novelId, input.novelId);
    }
    if (await hasActivePolishWork(input.novelId, tx)) undoConflict("active_task");
    const revision = await tx.chapterPolishRevision.findFirst({ where: { id: input.revisionId, novelId: input.novelId }, include: { mutations: { orderBy: { sequence: "asc" } } } });
    if (!revision || !captureComplete(revision.afterChapterStateJson)) undoConflict("incomplete_revision");
    if (revision.status === "undone") {
      return { chapterId: revision.chapterId, status: "undone" as const, artifactRefreshStatus: "queued" as const };
    }
    if (revision.afterRawHash !== input.expectedAfterHash || !["applied", "failed"].includes(revision.status)) undoConflict("content_changed");
    const chapter = await tx.chapter.findFirst({ where: { id: revision.chapterId, novelId: input.novelId } });
    if (chapter?.proseLocked) throw new ChapterProseLockedError(chapter.id);
    if (!chapter || chapter.content !== revision.afterContent) undoConflict("content_changed");
    const beforeUndoEvidence = tracksHistory
      ? await captureChapterEvidenceInTransaction(tx, input.novelId, chapter.id, {
        chapterOrder: chapter.order,
        content: chapter.content,
      })
      : null;
    const lock = await tx.chapter.updateMany({ where: { id: chapter.id, content: chapter.content, updatedAt: chapter.updatedAt, proseLocked: false }, data: { updatedAt: chapter.updatedAt } });
    if (lock.count !== 1) undoConflict("content_changed");
    const changes = revision.mutations as JournalChange[];
    const expectedImage = await snapshotPolishImage(tx, input.novelId);
    const owners = new Map<string, { ownerType: string; ownerId: string }>();
    owners.set(`novel:${input.novelId}`, { ownerType: "novel", ownerId: input.novelId });
    for (const change of changes) {
      const ownerType = ragOwner(change.entityType); if (!ownerType) continue;
      const row = JSON.parse(change.afterJson ?? change.beforeJson ?? "{}");
      const ownerId = ownerType === "chapter_summary" ? row.chapterId : change.entityId;
      owners.set(`${ownerType}:${ownerId}`, { ownerType, ownerId });
    }
    const ownerPredicates = [...owners.values()];
    const jobs = await tx.ragIndexJob.findMany({ where: { OR: ownerPredicates, status: { in: ["queued", "running"] } } });
    if (jobs.some((job: { status: string }) => job.status === "running")) undoConflict("active_task");
    for (const job of jobs) {
      const cancelled = await tx.ragIndexJob.updateMany({ where: { id: job.id, status: "queued", updatedAt: job.updatedAt }, data: { status: "cancelled" } });
      if (cancelled.count !== 1) undoConflict("active_task");
    }
    for (const change of [...changes].reverse()) {
      if (!polishEntities.includes(change.entityType as PolishEntity)) undoConflict("incomplete_revision");
      const delegate = tx[change.entityType];
      const current = await delegate.findUnique({ where: { id: change.entityId } });
      if ((current ? rowJson(current) : null) !== change.afterJson) undoConflict("derived_state_changed");
      const entityRows = expectedImage.get(change.entityType)!;
      if (change.beforeJson === null) entityRows.delete(change.entityId);
      else entityRows.set(change.entityId, decodeRow(change.entityType, change.beforeJson));
      if (change.beforeJson === null) {
        await forbidInboundReferences(tx, change.entityType, current);
        const removed = await delegate.deleteMany({ where: current });
        if (removed.count !== 1) undoConflict("derived_state_changed");
      } else {
        const before = decodeRow(change.entityType, change.beforeJson);
        if (current) {
          const restored = await delegate.updateMany({ where: current, data: before });
          if (restored.count !== 1) undoConflict("derived_state_changed");
        } else await delegate.create({ data: before });
      }
    }
    const restoredImage = await snapshotPolishImage(tx, input.novelId);
    for (const entity of polishEntities) {
      const expected = expectedImage.get(entity)!; const actual = restoredImage.get(entity)!;
      if (expected.size !== actual.size || [...expected].some(([id, row]) => !actual.has(id) || rowJson(row) !== rowJson(actual.get(id)!))) undoConflict("derived_state_changed");
    }
    // Local metadata is the read authority. Old remote vectors become unobservable immediately.
    await tx.knowledgeChunk.deleteMany({ where: { OR: ownerPredicates } });
    for (const owner of ownerPredicates) await tx.ragIndexJob.create({ data: { ...owner, tenantId: "default", jobType: "upsert" } });

    const restoredChapter = restoredImage.get("chapter")?.get(revision.chapterId);
    const restoredContent = typeof restoredChapter?.content === "string" ? restoredChapter.content : "";
    if (restoredContent.trim()) {
      const restoredHash = buildContentHash(restoredContent);
      const restoredSummary = [...(restoredImage.get("chapterSummary")?.values() ?? [])]
        .find((row) => row.chapterId === revision.chapterId);
      const deltaCheckpoints = await tx.chapterArtifactSyncCheckpoint.findMany({
        where: {
          novelId: input.novelId,
          chapterId: revision.chapterId,
          contentHash: restoredHash,
          artifactType: "artifact_delta",
        },
        orderBy: { updatedAt: "desc" },
        select: { id: true, status: true, syncMode: true, updatedAt: true, metadataJson: true },
      });
      // Base completeness on the newest succeeded checkpoint (a later failed attempt on
      // another mode, such as a stale strict/confirmed failure after adaptive/debt succeeded,
      // must not invalidate pre-polish completion or vouch for confirmed).
      const latestSucceededDelta = deltaCheckpoints.find(
        (ckpt: { status: string }) => ckpt.status === "succeeded",
      ) ?? null;
      const primaryDelta = latestSucceededDelta ?? deltaCheckpoints[0] ?? null;
      let deltaMeta: Record<string, unknown> = {};
      if (latestSucceededDelta?.metadataJson) {
        try {
          const parsed = JSON.parse(latestSucceededDelta.metadataJson) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            deltaMeta = parsed as Record<string, unknown>;
          }
        } catch {
          deltaMeta = {};
        }
      }
      const syncMode: "adaptive" | "strict" | "deferred" = primaryDelta?.syncMode === "strict"
        || primaryDelta?.syncMode === "deferred"
        || primaryDelta?.syncMode === "adaptive"
        ? primaryDelta.syncMode
        : "adaptive";
      const summaryUpdatedAt = restoredSummary?.updatedAt instanceof Date
        ? restoredSummary.updatedAt
        : restoredSummary?.updatedAt ? new Date(String(restoredSummary.updatedAt)) : null;
      const deltaUpdatedAt = latestSucceededDelta?.updatedAt instanceof Date
        ? latestSucceededDelta.updatedAt
        : latestSucceededDelta?.updatedAt ? new Date(String(latestSucceededDelta.updatedAt)) : null;
      const stage1Complete = Boolean(
        restoredSummary
        && restoredSummary.sourceContentHash === restoredHash
        && latestSucceededDelta
        && deltaMeta.sourceFreshnessVersion === SOURCE_FRESHNESS_VERSION
        && (!summaryUpdatedAt || !deltaUpdatedAt || summaryUpdatedAt.getTime() <= deltaUpdatedAt.getTime()),
      );
      // Only inspect outbox jobs actually superseded by THIS polish revision (never resurrect
      // older historical jobs superseded before this polish revision started).
      const prePolishOutboxJob = await findLatestChapterProjectionOutboxJob(
        tx,
        input.novelId,
        revision.chapterId,
        {
          matchingContentHash: restoredHash,
          lastErrorPrefix: `superseded_by_polish_revision:${revision.id}`,
        },
      );
      const prePolishJobWasIncomplete = Boolean(prePolishOutboxJob);
      const deltaSaveEventId = typeof deltaMeta.saveEventId === "string" && deltaMeta.saveEventId.trim()
        ? deltaMeta.saveEventId.trim()
        : null;
      let stage2Complete = true;
      let requiresStage2 = false;
      if (stage1Complete) {
        const chapterOrder = typeof restoredChapter?.order === "number" ? restoredChapter.order : 0;
        let isVolumeTail = false;
        if (syncMode !== "deferred" && chapterOrder > 0 && tx.volumePlan?.findFirst) {
          const volume = await tx.volumePlan.findFirst({
            where: { novelId: input.novelId, chapters: { some: { chapterOrder } } },
            include: { chapters: { select: { chapterOrder: true } } },
          }).catch(() => null);
          if (volume?.chapters?.length) {
            const maxOrder = Math.max(...volume.chapters.map((item: { chapterOrder: number }) => item.chapterOrder));
            isVolumeTail = chapterOrder === maxOrder;
          }
        }
        requiresStage2 = syncMode === "strict"
          || Boolean(deltaMeta.requiresFullReconcile)
          || (syncMode !== "deferred" && ((chapterOrder > 0 && chapterOrder % 3 === 0) || isVolumeTail));
        if (requiresStage2) {
          const payoffCheckpoint = await tx.chapterArtifactSyncCheckpoint.findFirst({
            where: {
              novelId: input.novelId,
              chapterId: revision.chapterId,
              contentHash: restoredHash,
              artifactType: "payoff_ledger_full_reconcile",
              syncMode,
              status: "succeeded",
            },
            orderBy: { updatedAt: "desc" },
            select: { metadataJson: true, updatedAt: true },
          });
          let payoffFresh = false;
          let payoffMatchesSaveEvent = false;
          if (payoffCheckpoint?.metadataJson) {
            try {
              const parsed = JSON.parse(payoffCheckpoint.metadataJson) as {
                sourceFreshnessVersion?: unknown;
                saveEventId?: unknown;
              };
              payoffFresh = parsed?.sourceFreshnessVersion === SOURCE_FRESHNESS_VERSION;
              const payoffSaveEventId = typeof parsed?.saveEventId === "string" && parsed.saveEventId.trim()
                ? parsed.saveEventId.trim()
                : null;
              // Symmetric saveEventId check: one-sided presence cannot prove both stages belong to the same save.
              payoffMatchesSaveEvent = deltaSaveEventId === payoffSaveEventId;
            } catch {
              payoffFresh = false;
              payoffMatchesSaveEvent = false;
            }
          }
          stage2Complete = Boolean(
            payoffCheckpoint
            && payoffFresh
            && payoffMatchesSaveEvent
            && (!summaryUpdatedAt || !payoffCheckpoint.updatedAt
              || summaryUpdatedAt.getTime() <= payoffCheckpoint.updatedAt.getTime()),
          );
        }
      }
      const hasCompletePrePolishProjection = stage1Complete && stage2Complete && !prePolishJobWasIncomplete;
      if (hasCompletePrePolishProjection) {
        await supersedePendingChapterProjectionJobs(tx, input.novelId, revision.chapterId, "superseded_by_polish_undo");
      } else {
        const prePolishJobProvenance = prePolishOutboxJob?.payload.contentProvenance === "debt"
          || prePolishOutboxJob?.payload.contentProvenance === "confirmed"
          ? prePolishOutboxJob.payload.contentProvenance
          : undefined;
        const prePolishJobSyncMode = prePolishOutboxJob?.payload.artifactSyncMode === "strict"
          || prePolishOutboxJob?.payload.artifactSyncMode === "deferred"
          || prePolishOutboxJob?.payload.artifactSyncMode === "adaptive"
          ? prePolishOutboxJob.payload.artifactSyncMode
          : undefined;
        const prePolishJobSaveEventId = typeof prePolishOutboxJob?.payload.saveEventId === "string"
          && prePolishOutboxJob.payload.saveEventId.trim()
          ? prePolishOutboxJob.payload.saveEventId.trim()
          : null;
        const prePolishJobHadFailed = Boolean(
          prePolishOutboxJob
          && (prePolishOutboxJob.attempts > 0
            || prePolishOutboxJob.lastError?.endsWith(":failed")
            || (prePolishJobSaveEventId && deltaCheckpoints.some((ckpt: { status: string; metadataJson: string | null }) => {
              if (ckpt.status !== "failed" || !ckpt.metadataJson) return false;
              try {
                return (JSON.parse(ckpt.metadataJson) as { saveEventId?: unknown }).saveEventId === prePolishJobSaveEventId;
              } catch {
                return false;
              }
            }))),
        );
        const resolvedCheckpointProvenance = resolveProvenanceFromCheckpoints(deltaCheckpoints);
        // Strict monotonic debt preservation:
        // 1. needs_repair, pre-polish debt job, or debt checkpoint ALWAYS stays debt.
        // 2. Only a succeeded confirmed checkpoint (with no conflicting debt) endorses confirmed
        //    when checkpoints already exist for this hash.
        // 3. Any prior checkpoint set lacking succeeded/confirmed OR any previously failed/attempted
        //    pre-polish job (including zero-attempt deferRetry failed jobs) conservatively stays debt.
        // 4. Only a fresh chapter with zero prior checkpoints and zero failure history keeps confirmed.
        let contentProvenance: "confirmed" | "debt";
        if (
          restoredChapter?.chapterStatus === "needs_repair"
          || prePolishJobProvenance === "debt"
          || resolvedCheckpointProvenance === "debt"
        ) {
          contentProvenance = "debt";
        } else if (resolvedCheckpointProvenance === "confirmed") {
          contentProvenance = "confirmed";
        } else if (deltaCheckpoints.length > 0 || prePolishJobHadFailed) {
          contentProvenance = "debt";
        } else {
          contentProvenance = "confirmed";
        }
        // Escalate to "strict" when Stage 2 was explicitly required and incomplete, or preserve
        // pre-polish job's strict mode, so replay guarantees payoff_ledger_full_reconcile runs.
        const recoverySyncMode: "adaptive" | "strict" | "deferred" = (
          (requiresStage2 && !stage2Complete) || prePolishJobSyncMode === "strict"
        )
          ? "strict"
          : (prePolishJobSyncMode ?? syncMode);
        const queued = await enqueueChapterProjectionSyncInTransaction(tx, {
          novelId: input.novelId,
          chapterId: revision.chapterId,
          saveEventId: recoverySaveEventId,
          content: restoredContent,
          artifactSyncMode: recoverySyncMode,
          contentProvenance,
        });
        enqueuedRecoveryOutbox = Boolean(queued);
      }
    } else {
      await supersedePendingChapterProjectionJobs(tx, input.novelId, revision.chapterId, "superseded_by_polish_undo");
    }

    if (tracksHistory) {
      const restoredOrder = typeof restoredChapter?.order === "number" ? restoredChapter.order : chapter.order;
      const undoBoundary = await recordHistoricalBoundaryInTransaction(tx, {
        novelId: input.novelId,
        editedChapterId: revision.chapterId,
        editedChapterOrder: Math.min(chapter.order, restoredOrder),
        editReason: "polish_undo",
        saveEventId: recoverySaveEventId,
        beforeEvidence: beforeUndoEvidence,
        ...(!restoredContent.trim()
          ? { immediateVerdict: "changed" as const, immediateReason: "润色撤销恢复为空正文，下游状态已隔离。" }
          : {}),
      });
      if (undoBoundary && restoredContent.trim()) {
        const baselineEvidence = parseHistoryEvidence(undoBoundary.beforeEvidenceJson);
        if (baselineEvidence && baselineEvidence.hasContent && baselineEvidence.contentHash === buildContentHash(restoredContent)) {
          await applyEarlyCutoffVerdictInTransaction(tx, {
            novelId: input.novelId,
            boundaryId: undoBoundary.id,
            verdict: "equivalent",
            reason: "润色撤销完整恢复了修改前的历史基线正文，自动解除本次隔离。",
            expectedAfterContentHash: buildContentHash(restoredContent),
          });
        }
      }
    }

    await tx.chapterPolishRevision.update({ where: { id: revision.id }, data: { status: "undone", undoneAt: new Date(), backupVerified: true, afterChapterStateJson: JSON.stringify({ version: 1, captureComplete: true, backup: input.backup }) } });
    return { chapterId: revision.chapterId, status: "undone" as const, artifactRefreshStatus: "queued" as const };
  }, { isolationLevel: "Serializable", timeout: 30000 });
  if (enqueuedRecoveryOutbox) {
    notifyChapterProjectionOutbox();
  }
  return result;
}
