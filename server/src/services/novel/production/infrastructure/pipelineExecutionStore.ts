import type { PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "../../../../db/prisma";
import { logPipelineWarn } from "../../novelCoreShared";

type PipelineStoreDb = Pick<PrismaClient, "generationJob">;

export interface PipelineJobSafeUpdateData {
  status?: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  progress?: number;
  completedCount?: number;
  totalCount?: number;
  endOrder?: number;
  retryCount?: number;
  pendingManualRecovery?: boolean;
  heartbeatAt?: Date | null;
  currentStage?: string | null;
  currentItemKey?: string | null;
  currentItemLabel?: string | null;
  cancelRequestedAt?: Date | null;
  error?: string | null;
  startedAt?: Date | null;
  finishedAt?: Date | null;
  payload?: string | null;
}

export async function ensurePipelineJobNotCancelled(
  jobId: string,
  db: PipelineStoreDb = defaultPrisma,
): Promise<void> {
  const job = await db.generationJob.findUnique({
    where: { id: jobId },
    select: { status: true, cancelRequestedAt: true, finishedAt: true },
  });
  if (!job || job.status === "cancelled" || job.cancelRequestedAt || job.finishedAt) {
    throw new Error("PIPELINE_CANCELLED");
  }
}

export async function transitionActivePipelineJobStatus(
  jobId: string,
  data: {
    status: "running" | "succeeded" | "failed";
    pendingManualRecovery?: boolean;
    startedAt?: Date | null;
    heartbeatAt?: Date | null;
    currentStage?: string | null;
    currentItemKey?: string | null;
    currentItemLabel?: string | null;
    cancelRequestedAt?: Date | null;
    error?: string | null;
    finishedAt?: Date | null;
    payload?: string | null;
  },
  allowedFromStatuses: Array<"queued" | "running"> = ["queued", "running"],
  db: PipelineStoreDb = defaultPrisma,
): Promise<boolean> {
  const updated = await db.generationJob.updateMany({
    where: {
      id: jobId,
      status: { in: allowedFromStatuses },
      cancelRequestedAt: null,
      finishedAt: null,
    },
    data,
  });
  return updated.count === 1;
}

export async function updatePipelineJobSafe(
  jobId: string,
  data: PipelineJobSafeUpdateData,
  db: PipelineStoreDb = defaultPrisma,
): Promise<void> {
  try {
    await db.generationJob.update({ where: { id: jobId }, data });
  } catch (error) {
    // Heartbeats are telemetry; durable status/progress/payload are recovery facts.
    if (
      data.status
      || data.payload
      || data.completedCount !== undefined
      || data.retryCount !== undefined
    ) {
      throw error;
    }
    logPipelineWarn("任务心跳更新失败", { jobId, error: String(error) });
  }
}

export async function finalizeCancelledPipelineJob(
  jobId: string,
  serializedPayload: string,
  db: PipelineStoreDb = defaultPrisma,
): Promise<void> {
  await db.generationJob.updateMany({
    where: { id: jobId, finishedAt: null },
    data: {
      status: "cancelled",
      pendingManualRecovery: false,
      heartbeatAt: null,
      currentStage: null,
      currentItemKey: null,
      currentItemLabel: null,
      cancelRequestedAt: null,
      finishedAt: new Date(),
      payload: serializedPayload,
    },
  });
}
