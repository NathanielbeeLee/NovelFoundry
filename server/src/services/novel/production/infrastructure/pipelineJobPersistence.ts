import type { PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "../../../../db/prisma";
import { logPipelineWarn } from "../../novelCoreShared";
import { selectPrimaryPipelineJob } from "../../pipelineJobDedup";
import { findOrphanCancelledPipelineJobIdsByIds } from "../orphanPipelineGuard";

type PipelineDb = Pick<PrismaClient, "generationJob">;

export async function listActivePipelineJobsForRange(
  novelId: string,
  startOrder: number,
  endOrder: number,
  db: PipelineDb = defaultPrisma,
) {
  return db.generationJob.findMany({
    where: {
      novelId,
      startOrder,
      endOrder,
      status: { in: ["queued", "running"] },
      pendingManualRecovery: false,
    },
    orderBy: [
      { completedCount: "desc" },
      { progress: "desc" },
      { updatedAt: "desc" },
      { createdAt: "asc" },
    ],
  });
}

export async function reconcileActivePipelineJobsForRange(input: {
  novelId: string;
  startOrder: number;
  endOrder: number;
  preferredJobId?: string | null;
}, db: PipelineDb = defaultPrisma) {
  const rawJobs = await listActivePipelineJobsForRange(
    input.novelId,
    input.startOrder,
    input.endOrder,
    db,
  );
  if (rawJobs.length === 0) {
    return null;
  }

  const orphanIds = await findOrphanCancelledPipelineJobIdsByIds(rawJobs.map((job) => job.id));
  if (orphanIds.size > 0) {
    await db.generationJob.updateMany({
      where: {
        id: { in: [...orphanIds] },
        status: { in: ["queued", "running"] },
        finishedAt: null,
      },
      data: {
        status: "cancelled",
        pendingManualRecovery: false,
        heartbeatAt: null,
        currentStage: null,
        currentItemKey: null,
        currentItemLabel: null,
        cancelRequestedAt: null,
        finishedAt: new Date(),
      },
    });
  }

  const jobs = rawJobs.filter((job) => !orphanIds.has(job.id));
  if (jobs.length === 0) {
    return null;
  }

  const primaryJob = selectPrimaryPipelineJob(jobs, input.preferredJobId);
  const duplicateJobs = jobs.filter((job) => job.id !== primaryJob.id);

  if (duplicateJobs.length > 0) {
    const cancelledAt = new Date();
    await db.generationJob.updateMany({
      where: {
        id: { in: duplicateJobs.map((job) => job.id) },
        status: { in: ["queued", "running"] },
      },
      data: {
        status: "cancelled",
        error: `检测到同一本书相同章节区间存在重复流水线，已切换为主任务 ${primaryJob.id}。`,
        cancelRequestedAt: cancelledAt,
        heartbeatAt: cancelledAt,
        finishedAt: cancelledAt,
      },
    });
    logPipelineWarn("发现重复活跃批量任务，已取消重复项", {
      novelId: input.novelId,
      range: `${input.startOrder}-${input.endOrder}`,
      primaryJobId: primaryJob.id,
      cancelledJobIds: duplicateJobs.map((job) => job.id),
    });
  }

  return primaryJob;
}

export async function listRecoverablePipelineJobs(db: PipelineDb = defaultPrisma): Promise<Array<{ id: string; status: string }>> {
  const rows = await db.generationJob.findMany({
    where: {
      status: { in: ["queued", "running"] },
      pendingManualRecovery: false,
      finishedAt: null,
      cancelRequestedAt: null,
    },
    select: {
      id: true,
      status: true,
    },
    orderBy: [{ updatedAt: "asc" }, { createdAt: "asc" }],
  });
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
  }));
}

export async function listPendingCancellationPipelineJobs(db: PipelineDb = defaultPrisma): Promise<Array<{ id: string; status: string }>> {
  const rows = await db.generationJob.findMany({
    where: {
      finishedAt: null,
      cancelRequestedAt: { not: null },
    },
    select: {
      id: true,
      status: true,
    },
    orderBy: [{ updatedAt: "asc" }, { createdAt: "asc" }],
  });
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
  }));
}

export async function listStalePendingCancellationPipelineJobs(
  cutoff: Date,
  db: PipelineDb = defaultPrisma,
): Promise<Array<{ id: string; status: string }>> {
  const rows = await db.generationJob.findMany({
    where: {
      finishedAt: null,
      cancelRequestedAt: { not: null },
      OR: [
        { heartbeatAt: { lt: cutoff } },
        { heartbeatAt: null, updatedAt: { lt: cutoff } },
      ],
    },
    select: {
      id: true,
      status: true,
    },
    orderBy: [{ updatedAt: "asc" }, { createdAt: "asc" }],
  });
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
  }));
}

export async function listStaleRecoverablePipelineJobs(
  cutoff: Date,
  db: PipelineDb = defaultPrisma,
): Promise<Array<{ id: string; status: string }>> {
  const rows = await db.generationJob.findMany({
    where: {
      status: { in: ["queued", "running"] },
      pendingManualRecovery: false,
      finishedAt: null,
      cancelRequestedAt: null,
      OR: [
        { heartbeatAt: { lt: cutoff } },
        { heartbeatAt: null, updatedAt: { lt: cutoff } },
      ],
    },
    select: {
      id: true,
      status: true,
    },
    orderBy: [{ updatedAt: "asc" }, { createdAt: "asc" }],
  });
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
  }));
}

export async function markPipelineJobFailedRow(
  jobId: string,
  message: string,
  options?: { staleCutoff?: Date },
  db: PipelineDb = defaultPrisma,
): Promise<void> {
  await db.generationJob.updateMany({
    where: {
      id: jobId,
      status: { in: ["queued", "running"] },
      cancelRequestedAt: null,
      finishedAt: null,
      ...(options?.staleCutoff
        ? {
          pendingManualRecovery: false,
          OR: [
            { heartbeatAt: { lt: options.staleCutoff } },
            { heartbeatAt: null, updatedAt: { lt: options.staleCutoff } },
          ],
        }
        : {}),
    },
    data: {
      status: "failed",
      pendingManualRecovery: false,
      error: message.trim(),
      heartbeatAt: null,
      currentStage: null,
      currentItemKey: null,
      currentItemLabel: null,
      cancelRequestedAt: null,
      finishedAt: new Date(),
    },
  });
}

export async function markPipelineJobCancelledRow(jobId: string, db: PipelineDb = defaultPrisma): Promise<void> {
  await db.generationJob.updateMany({
    where: {
      id: jobId,
      finishedAt: null,
      OR: [
        { status: { in: ["queued", "running"] } },
        { cancelRequestedAt: { not: null } },
      ],
    },
    data: {
      status: "cancelled",
      pendingManualRecovery: false,
      heartbeatAt: null,
      currentStage: null,
      currentItemKey: null,
      currentItemLabel: null,
      cancelRequestedAt: null,
      finishedAt: new Date(),
    },
  });
}

export async function markPipelineJobPendingManualRecoveryRow(
  jobId: string,
  message: string,
  db: PipelineDb = defaultPrisma,
): Promise<void> {
  await db.generationJob.updateMany({
    where: {
      id: jobId,
      status: { in: ["queued", "running"] },
      cancelRequestedAt: null,
      finishedAt: null,
    },
    data: {
      status: "queued",
      error: message.trim(),
      pendingManualRecovery: true,
      heartbeatAt: null,
      currentStage: "queued",
      currentItemKey: null,
      currentItemLabel: null,
      finishedAt: null,
    },
  });
}

export async function cancelPipelineJobRow(jobId: string, db: PipelineDb = defaultPrisma) {
  const job = await db.generationJob.findUnique({
    where: { id: jobId },
  });
  if (!job) {
    throw new Error("任务不存在。");
  }
  if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
    throw new Error("仅排队中或运行中的任务可取消。");
  }
  if (job.status === "queued") {
    const updated = await db.generationJob.updateMany({
      where: { id: jobId, status: "queued", finishedAt: null },
      data: {
        status: "cancelled",
        pendingManualRecovery: false,
        cancelRequestedAt: null,
        heartbeatAt: null,
        error: null,
        currentStage: null,
        currentItemKey: null,
        currentItemLabel: null,
        finishedAt: new Date(),
      },
    });
    if (updated.count === 1) {
      return (await db.generationJob.findUnique({ where: { id: jobId } }))!;
    }
  }
  const updatedRunning = await db.generationJob.updateMany({
    where: { id: jobId, status: { in: ["queued", "running"] }, finishedAt: null },
    data: {
      status: "cancelled",
      pendingManualRecovery: false,
      cancelRequestedAt: new Date(),
      heartbeatAt: new Date(),
      finishedAt: null,
    },
  });
  if (updatedRunning.count !== 1) {
    throw new Error("仅排队中或运行中的任务可取消。");
  }
  return (await db.generationJob.findUnique({ where: { id: jobId } }))!;
}
