import { prisma as defaultPrisma } from "../../../../db/prisma";
import { lockProjectionSourceRow } from "../../../../modules/novel/quality/sourceRowLock";
import { buildContentHash } from "../../../novel/artifacts/domain/ChapterSourceIdentity";
import { NOVEL_SIDE_EFFECT_PAYLOAD_VERSION } from "../../../../events/sideEffects/NovelSideEffectJobTypes";
import {
  computeNextValidatedThroughOrder,
  type HistoryBoundaryLike,
  type HistoryCutoffVerdict,
  type HistoryEditReason,
  type HistoryEvidenceSnapshot,
} from "../domain/HistoryBoundaryPolicy";

type DbLike = Record<string, any>;

async function hasLaterWrittenChapterOrSnapshot(
  tx: DbLike,
  novelId: string,
  chapterOrder: number,
): Promise<boolean> {
  if (!Number.isFinite(chapterOrder)) {
    return false;
  }
  if (typeof tx.chapter?.findMany === "function") {
    let cursor: { order: number; id: string } | null = null;
    for (let page = 0; page < 40; page += 1) {
      const rows: Array<{ id: string; order: number; content: string | null }> = await tx.chapter.findMany({
        where: {
          novelId,
          order: { gt: chapterOrder },
          NOT: [{ content: null }, { content: "" }],
          ...(cursor
            ? {
                OR: [
                  { order: { gt: cursor.order } },
                  { AND: [{ order: cursor.order }, { id: { gt: cursor.id } }] },
                ],
              }
            : {}),
        },
        orderBy: [{ order: "asc" }, { id: "asc" }],
        select: { id: true, order: true, content: true },
        take: 50,
      });
      if (rows.some((row) => Boolean(row.content?.trim()))) {
        return true;
      }
      if (rows.length < 50) {
        break;
      }
      const last = rows[rows.length - 1];
      if (!last?.id || typeof last.order !== "number") {
        break;
      }
      cursor = { order: last.order, id: last.id };
    }
  }
  if (typeof tx.storyStateSnapshot?.findFirst === "function") {
    const laterSnap = await tx.storyStateSnapshot.findFirst({
      where: {
        novelId,
        sourceChapter: { is: { order: { gt: chapterOrder } } },
      },
      select: { id: true },
    });
    if (laterSnap) {
      return true;
    }
  }
  if (typeof tx.chapterSummary?.findFirst === "function") {
    const laterSummary = await tx.chapterSummary.findFirst({
      where: {
        novelId,
        chapter: { is: { order: { gt: chapterOrder } } },
      },
      select: { id: true },
    });
    if (laterSummary) {
      return true;
    }
  }
  return false;
}

export async function captureChapterEvidenceInTransaction(
  tx: DbLike,
  novelId: string,
  chapterId: string,
  options?: {
    chapterOrder?: number;
    content?: string | null;
  },
): Promise<HistoryEvidenceSnapshot | null> {
  if (typeof tx.chapter?.findFirst !== "function" && options?.content === undefined) {
    return null;
  }
  const chapter = options?.content !== undefined && typeof options.chapterOrder === "number"
    ? { id: chapterId, order: options.chapterOrder, content: options.content }
    : await tx.chapter?.findFirst?.({
      where: { id: chapterId, novelId },
      select: { id: true, order: true, content: true },
    });
  if (!chapter) {
    return null;
  }
  const content = chapter.content ?? "";
  const contentHash = buildContentHash(content);
  const hasContent = Boolean(content.trim());

  const [summary, snapshot, facts] = await Promise.all([
    typeof tx.chapterSummary?.findFirst === "function"
      ? tx.chapterSummary.findFirst({
        where: { novelId, chapterId },
        select: { summary: true, keyEvents: true, characterStates: true, hook: true, sourceContentHash: true },
      })
      : null,
    typeof tx.storyStateSnapshot?.findFirst === "function"
      ? tx.storyStateSnapshot.findFirst({
        where: { novelId, sourceChapterId: chapterId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        include: {
          characterStates: { select: { characterId: true, summary: true, currentGoal: true, emotion: true } },
          relationStates: { select: { sourceCharacterId: true, targetCharacterId: true, summary: true } },
          informationStates: { select: { holderType: true, holderRefId: true, fact: true, status: true } },
          foreshadowStates: { select: { title: true, status: true, summary: true } },
        },
      })
      : null,
    typeof tx.consistencyFact?.findMany === "function"
      ? tx.consistencyFact.findMany({
        where: { novelId, chapterId },
        orderBy: [{ createdAt: "asc" }],
        select: { content: true },
        take: 16,
      })
      : [],
  ]);

  const matchingSummary = summary && (!summary.sourceContentHash || summary.sourceContentHash === contentHash)
    ? summary
    : null;
  const matchingSnapshot = snapshot && (!snapshot.sourceContentHash || snapshot.sourceContentHash === contentHash)
    ? snapshot
    : null;

  return {
    chapterId,
    chapterOrder: chapter.order,
    contentHash,
    hasContent,
    summary: matchingSummary?.summary ?? null,
    keyEvents: matchingSummary?.keyEvents ?? null,
    characterStatesSummary: matchingSummary?.characterStates ?? null,
    hook: matchingSummary?.hook ?? null,
    snapshotSummary: matchingSnapshot?.summary ?? null,
    characterStates: (matchingSnapshot?.characterStates ?? []).slice(0, 16),
    relationStates: (matchingSnapshot?.relationStates ?? []).slice(0, 12),
    informationStates: (matchingSnapshot?.informationStates ?? []).slice(0, 16),
    foreshadowStates: (matchingSnapshot?.foreshadowStates ?? []).slice(0, 12),
    facts: (facts ?? []).map((item: { content?: string }) => String(item.content ?? "").trim()).filter(Boolean),
  };
}

export async function recordHistoricalBoundaryInTransaction(
  tx: DbLike,
  input: {
    novelId: string;
    editedChapterId: string | null;
    editedChapterOrder: number;
    editReason: HistoryEditReason;
    saveEventId?: string | null;
    beforeEvidence?: HistoryEvidenceSnapshot | null;
    immediateVerdict?: HistoryCutoffVerdict | null;
    immediateReason?: string | null;
    forceRecord?: boolean;
  },
): Promise<HistoryBoundaryLike | null> {
  if (
    !tx.novelHistoryBoundary
    || typeof tx.novelHistoryBoundary.create !== "function"
    || !tx.novel
    || typeof tx.novel.update !== "function"
  ) {
    return null;
  }
  if (!Number.isFinite(input.editedChapterOrder) || input.editedChapterOrder < 0) {
    return null;
  }
  if (!input.forceRecord) {
    const hasDownstream = await hasLaterWrittenChapterOrSnapshot(tx, input.novelId, input.editedChapterOrder);
    if (!hasDownstream) {
      return null;
    }
  }

  let inheritedBeforeEvidenceJson: string | null = input.beforeEvidence
    ? JSON.stringify(input.beforeEvidence)
    : null;

  // If this exact chapter already has an active un-reconciled boundary (e.g., A -> B -> C or A -> B -> A),
  // inherit its original baseline beforeEvidenceJson and supersede the older boundary so a late verdict
  // from Edit 1 can never release Edit 2.
  if (input.editedChapterId && typeof tx.novelHistoryBoundary.findMany === "function") {
    const existingForChapter = await tx.novelHistoryBoundary.findMany({
      where: {
        novelId: input.novelId,
        editedChapterId: input.editedChapterId,
        status: "active",
      },
      orderBy: [{ boundaryRevision: "asc" }],
    });
    if (existingForChapter.length > 0) {
      const oldestWithBaseline = existingForChapter.find((row: HistoryBoundaryLike) => Boolean(row.beforeEvidenceJson));
      if (oldestWithBaseline?.beforeEvidenceJson) {
        inheritedBeforeEvidenceJson = oldestWithBaseline.beforeEvidenceJson;
      }
      const supersededIds = existingForChapter.map((row: HistoryBoundaryLike) => row.id);
      const supersededAt = new Date();
      await tx.novelHistoryBoundary.updateMany({
        where: {
          id: { in: supersededIds },
          status: "active",
        },
        data: {
          status: "superseded",
          resolvedAt: supersededAt,
        },
      });
      // Close any pending/failed history.earlyCutoff outbox jobs belonging to superseded boundaries
      // so stale cutoff jobs never block newer chapter.projectionSync jobs in NovelSideEffectWorker.
      if (tx.novelSideEffectJob && typeof tx.novelSideEffectJob.findMany === "function") {
        const pendingCutoffs = await tx.novelSideEffectJob.findMany({
          where: {
            novelId: input.novelId,
            jobType: "history.earlyCutoff",
            status: { in: ["pending", "failed"] },
          },
          select: { id: true, idempotencyKey: true },
        });
        const staleJobIds = pendingCutoffs
          .filter((job: { id: string; idempotencyKey: string }) =>
            supersededIds.some((boundaryId: string) => job.idempotencyKey.startsWith(`history.earlyCutoff:${boundaryId}:`)),
          )
          .map((job: { id: string }) => job.id);
        if (staleJobIds.length > 0) {
          await tx.novelSideEffectJob.updateMany({
            where: { id: { in: staleJobIds }, status: { in: ["pending", "failed"] } },
            data: {
              status: "succeeded",
              lastError: "superseded_by_newer_history_boundary",
              finishedAt: supersededAt,
            },
          });
        }
      }
    }
  }

  const updatedNovel = await tx.novel.update({
    where: { id: input.novelId },
    data: { historyRevision: { increment: 1 } },
    select: { historyRevision: true },
  });

  return tx.novelHistoryBoundary.create({
    data: {
      novelId: input.novelId,
      boundaryRevision: updatedNovel.historyRevision,
      editedChapterId: input.editedChapterId,
      editedChapterOrder: input.editedChapterOrder,
      editReason: input.editReason,
      saveEventId: input.saveEventId ?? null,
      status: "active",
      cutoffVerdict: input.immediateVerdict ?? null,
      cutoffReason: input.immediateReason ?? null,
      validatedThroughOrder: null,
      beforeEvidenceJson: inheritedBeforeEvidenceJson,
    },
  });
}

export async function listActiveHistoryBoundaries(
  novelId: string,
  db: DbLike = defaultPrisma as unknown as DbLike,
): Promise<HistoryBoundaryLike[]> {
  if (!db?.novelHistoryBoundary || typeof db.novelHistoryBoundary.findMany !== "function") {
    return [];
  }
  return db.novelHistoryBoundary.findMany({
    where: { novelId, status: "active" },
    orderBy: [{ editedChapterOrder: "asc" }, { boundaryRevision: "asc" }],
  });
}

export async function enqueueHistoryEarlyCutoffInTransaction(
  tx: DbLike,
  input: {
    novelId: string;
    boundaryId: string;
    chapterId: string;
    saveEventId?: string | null;
    afterContentHash: string;
    provider?: string;
    model?: string;
    temperature?: number;
    runAfter?: Date;
  },
): Promise<boolean> {
  if (!tx.novelSideEffectJob || typeof tx.novelSideEffectJob.upsert !== "function") {
    return false;
  }
  const runAfter = input.runAfter ?? new Date();
  const idempotencyKey = `history.earlyCutoff:${input.boundaryId}:${input.afterContentHash}`;
  const payload = {
    novelId: input.novelId,
    boundaryId: input.boundaryId,
    chapterId: input.chapterId,
    ...(input.saveEventId ? { saveEventId: input.saveEventId } : {}),
    afterContentHash: input.afterContentHash,
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(typeof input.temperature === "number" ? { temperature: input.temperature } : {}),
  };
  await tx.novelSideEffectJob.upsert({
    where: { idempotencyKey },
    create: {
      novelId: input.novelId,
      jobType: "history.earlyCutoff",
      status: "pending",
      idempotencyKey,
      payloadVersion: NOVEL_SIDE_EFFECT_PAYLOAD_VERSION,
      payloadJson: JSON.stringify(payload),
      runAfter,
      maxAttempts: 4,
    },
    update: {
      status: "pending",
      payloadJson: JSON.stringify(payload),
      runAfter,
      lastError: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      finishedAt: null,
    },
  });
  return true;
}

export async function applyEarlyCutoffVerdictInTransaction(
  tx: DbLike,
  input: {
    novelId: string;
    boundaryId: string;
    verdict: HistoryCutoffVerdict;
    reason: string;
    afterEvidence?: HistoryEvidenceSnapshot | null;
    expectedAfterContentHash?: string | null;
    expectedSaveEventId?: string | null;
    editedChapterSynced?: boolean;
  },
): Promise<{ applied: boolean; status?: string }> {
  await lockProjectionSourceRow(tx as any, "novel", input.novelId, input.novelId);
  const boundary = await tx.novelHistoryBoundary.findFirst({
    where: { id: input.boundaryId, novelId: input.novelId },
  });
  if (!boundary || boundary.status !== "active") {
    return { applied: false };
  }
  if (input.expectedSaveEventId && boundary.saveEventId && boundary.saveEventId !== input.expectedSaveEventId) {
    return { applied: false };
  }
  if (boundary.editedChapterId && input.expectedAfterContentHash) {
    await lockProjectionSourceRow(tx as any, "chapter", boundary.editedChapterId, input.novelId);
    const chapter = await tx.chapter.findFirst({
      where: { id: boundary.editedChapterId, novelId: input.novelId },
      select: { content: true },
    });
    if (!chapter || buildContentHash(chapter.content ?? "") !== input.expectedAfterContentHash) {
      return { applied: false };
    }
  }

  const now = new Date();
  const afterEvidenceJson = input.afterEvidence ? JSON.stringify(input.afterEvidence) : boundary.afterEvidenceJson;

  // Note: multi-boundary out-of-order safety! We intentionally do NOT require
  // novel.historyRevision === boundary.boundaryRevision so an unrelated edit at Ch 60
  // never blocks an equivalent verdict at Ch 15 from releasing Ch 15's own boundary.
  if (input.verdict === "equivalent") {
    await tx.novelHistoryBoundary.update({
      where: { id: boundary.id },
      data: {
        status: "resolved_equivalent",
        cutoffVerdict: "equivalent",
        cutoffReason: input.reason,
        afterEvidenceJson,
        resolvedAt: now,
      },
    });
    return { applied: true, status: "resolved_equivalent" };
  }

  const nextValidated = input.editedChapterSynced
    ? Math.max(boundary.validatedThroughOrder ?? boundary.editedChapterOrder, boundary.editedChapterOrder)
    : boundary.validatedThroughOrder;

  await tx.novelHistoryBoundary.update({
    where: { id: boundary.id },
    data: {
      status: "active",
      cutoffVerdict: input.verdict,
      cutoffReason: input.reason,
      afterEvidenceJson,
      validatedThroughOrder: nextValidated,
    },
  });
  return { applied: true, status: "active" };
}

async function findHighestWrittenChapterOrder(tx: DbLike, novelId: string): Promise<number> {
  if (typeof tx.chapter?.findMany !== "function") {
    return 0;
  }
  let cursor: { order: number; id: string } | null = null;
  for (let page = 0; page < 40; page += 1) {
    const rows: Array<{ id: string; order: number; content: string | null }> = await tx.chapter.findMany({
      where: {
        novelId,
        NOT: [{ content: null }, { content: "" }],
        ...(cursor
          ? {
              OR: [
                { order: { lt: cursor.order } },
                { AND: [{ order: cursor.order }, { id: { lt: cursor.id } }] },
              ],
            }
          : {}),
      },
      orderBy: [{ order: "desc" }, { id: "desc" }],
      select: { id: true, order: true, content: true },
      take: 50,
    });
    const nonBlank = rows.find((row) => Boolean(row.content?.trim()));
    if (nonBlank) {
      return nonBlank.order;
    }
    if (rows.length < 50) {
      break;
    }
    const last = rows[rows.length - 1];
    if (!last?.id || typeof last.order !== "number") {
      break;
    }
    cursor = { order: last.order, id: last.id };
  }
  return 0;
}

export async function advanceHistoryBoundariesAfterChapterSync(
  tx: DbLike,
  input: {
    novelId: string;
    chapterId: string;
    chapterOrder: number;
    contentHash: string;
    saveEventId?: string | null;
    provider?: string;
    model?: string;
    temperature?: number;
    now?: Date;
  },
): Promise<{ queuedEarlyCutoff: boolean; advancedCount: number }> {
  if (!tx.novelHistoryBoundary || typeof tx.novelHistoryBoundary.findMany !== "function") {
    return { queuedEarlyCutoff: false, advancedCount: 0 };
  }
  const activeBoundaries = await tx.novelHistoryBoundary.findMany({
    where: {
      novelId: input.novelId,
      status: "active",
      editedChapterOrder: { lte: input.chapterOrder },
    },
    orderBy: [{ editedChapterOrder: "asc" }, { boundaryRevision: "asc" }],
  }) as HistoryBoundaryLike[];

  if (activeBoundaries.length === 0) {
    return { queuedEarlyCutoff: false, advancedCount: 0 };
  }

  let queuedEarlyCutoff = false;
  let advancedCount = 0;
  let highestWrittenOrder: number | null = null;

  for (const boundary of activeBoundaries) {
    // Trigger async Early-Cutoff for a pending boundary belonging to this edited chapter.
    if (
      boundary.editedChapterId === input.chapterId
      && boundary.cutoffVerdict === null
      && (!boundary.afterContentHash || boundary.afterContentHash === input.contentHash)
    ) {
      const enqueued = await enqueueHistoryEarlyCutoffInTransaction(tx, {
        novelId: input.novelId,
        boundaryId: boundary.id,
        chapterId: input.chapterId,
        saveEventId: boundary.saveEventId ?? input.saveEventId ?? null,
        afterContentHash: input.contentHash,
        provider: input.provider,
        model: input.model,
        temperature: input.temperature,
        runAfter: input.now,
      });
      if (enqueued) {
        queuedEarlyCutoff = true;
      }
      if (boundary.validatedThroughOrder === null) {
        await tx.novelHistoryBoundary.update({
          where: { id: boundary.id },
          data: { validatedThroughOrder: boundary.editedChapterOrder },
        });
        advancedCount += 1;
      }
      continue;
    }

    const nextValidated = computeNextValidatedThroughOrder(boundary, input.chapterOrder);
    if (nextValidated === null || nextValidated === boundary.validatedThroughOrder) {
      continue;
    }
    if (highestWrittenOrder === null) {
      highestWrittenOrder = await findHighestWrittenChapterOrder(tx, input.novelId);
    }
    const fullyReconciled = nextValidated >= highestWrittenOrder && boundary.cutoffVerdict !== null;
    await tx.novelHistoryBoundary.update({
      where: { id: boundary.id },
      data: {
        validatedThroughOrder: nextValidated,
        ...(fullyReconciled ? { status: "resolved_reconciled", resolvedAt: new Date() } : {}),
      },
    });
    advancedCount += 1;
  }

  return { queuedEarlyCutoff, advancedCount };
}
