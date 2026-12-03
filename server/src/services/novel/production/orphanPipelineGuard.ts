import { prisma } from "../../../db/prisma";

export interface PipelineJobParentCheckRow {
  id: string;
  novelId: string;
  payload: string | null;
}

export function extractWorkflowTaskIdFromPipelinePayload(payload: string | null | undefined): string | null {
  if (!payload?.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    return typeof parsed.workflowTaskId === "string" && parsed.workflowTaskId.trim()
      ? parsed.workflowTaskId.trim()
      : null;
  } catch {
    return null;
  }
}

/**
 * Identifies pipeline jobs whose owning auto-director workflow task was cancelled
 * or deleted (e.g., server restart between cancelling parent task and child job).
 * Standalone manual jobs (no workflowTaskId) and jobs with retryable/active/paused
 * parent workflows are preserved.
 */
export async function findOrphanCancelledPipelineJobIds(
  jobs: PipelineJobParentCheckRow[],
): Promise<Set<string>> {
  const boundJobs = jobs
    .map((job) => ({
      jobId: job.id,
      novelId: job.novelId,
      workflowTaskId: extractWorkflowTaskIdFromPipelinePayload(job.payload),
    }))
    .filter((entry): entry is { jobId: string; novelId: string; workflowTaskId: string } => Boolean(entry.workflowTaskId));

  if (boundJobs.length === 0) {
    return new Set();
  }

  const workflowTaskIds = Array.from(new Set(boundJobs.map((entry) => entry.workflowTaskId)));
  const parentTasks = await prisma.novelWorkflowTask.findMany({
    where: { id: { in: workflowTaskIds } },
    select: { id: true, novelId: true, status: true },
  });
  const parentById = new Map(parentTasks.map((task) => [task.id, task]));

  const orphanIds = new Set<string>();
  for (const entry of boundJobs) {
    const parent = parentById.get(entry.workflowTaskId);
    if (!parent || parent.status === "cancelled" || (parent.novelId && parent.novelId !== entry.novelId)) {
      orphanIds.add(entry.jobId);
    }
  }
  return orphanIds;
}

export async function findOrphanCancelledPipelineJobIdsByIds(jobIds: string[]): Promise<Set<string>> {
  if (jobIds.length === 0) {
    return new Set();
  }
  const rows = await prisma.generationJob.findMany({
    where: { id: { in: jobIds } },
    select: { id: true, novelId: true, payload: true },
  });
  return findOrphanCancelledPipelineJobIds(rows);
}
