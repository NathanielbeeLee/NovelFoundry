import { prisma } from "../../../db/prisma";
import type { BookAnalysisProgressUpdate } from "../shared/bookAnalysis.types";

const BOOK_ANALYSIS_HEARTBEAT_INTERVAL_MS = 20_000;
const DEFAULT_BOOK_ANALYSIS_TOTAL_TIMEOUT_MS = 20 * 60 * 1000;

export class AnalysisCancelledError extends Error {
  constructor() {
    super("BOOK_ANALYSIS_CANCELLED");
  }
}

export class AnalysisTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`拆书任务已超过总运行超时（${Math.round(timeoutMs / 1000)} 秒），已完成小节已保留，可继续续跑。`);
    this.name = "AnalysisTimeoutError";
  }
}

export function resolveBookAnalysisTotalTimeoutMs(): number {
  const raw = Number(process.env.BOOK_ANALYSIS_TOTAL_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  return DEFAULT_BOOK_ANALYSIS_TOTAL_TIMEOUT_MS;
}

export function ensureWithinDeadline(deadlineMs: number, timeoutMs: number): void {
  if (Date.now() > deadlineMs) {
    throw new AnalysisTimeoutError(timeoutMs);
  }
}

export async function isAnalysisStillRunning(analysisId: string): Promise<boolean> {
  const row = await prisma.bookAnalysis.findUnique({
    where: { id: analysisId },
    select: { status: true, cancelRequestedAt: true },
  });
  return Boolean(
    row
    && row.status !== "cancelled"
    && row.status !== "archived"
    && !row.cancelRequestedAt,
  );
}

export async function updateAnalysisProgress(
  analysisId: string,
  update: BookAnalysisProgressUpdate,
): Promise<boolean> {
  if (!(await isAnalysisStillRunning(analysisId))) {
    return false;
  }
  await prisma.bookAnalysis.update({
    where: { id: analysisId },
    data: {
      status: "running",
      progress: update.progress,
      heartbeatAt: new Date(),
      currentStage: update.stage,
      currentItemKey: update.itemKey ?? null,
      currentItemLabel: update.itemLabel ?? null,
    },
  });
  return true;
}

async function touchAnalysisHeartbeat(analysisId: string): Promise<void> {
  await prisma.bookAnalysis.updateMany({
    where: {
      id: analysisId,
      status: {
        in: ["queued", "running"],
      },
      cancelRequestedAt: null,
    },
    data: {
      status: "running",
      heartbeatAt: new Date(),
    },
  });
}

export async function withAnalysisHeartbeat<T>(analysisId: string, run: () => Promise<T>): Promise<T> {
  const timer = setInterval(() => {
    void touchAnalysisHeartbeat(analysisId).catch(() => {});
  }, BOOK_ANALYSIS_HEARTBEAT_INTERVAL_MS);
  timer.unref?.();

  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

export async function ensureNotCancelled(analysisId: string): Promise<void> {
  const row = await prisma.bookAnalysis.findUnique({
    where: { id: analysisId },
    select: {
      status: true,
      cancelRequestedAt: true,
    },
  });
  if (!row || row.status === "cancelled" || row.status === "archived" || row.cancelRequestedAt) {
    throw new AnalysisCancelledError();
  }
}

export async function markSucceeded(analysisId: string, summary?: string | null): Promise<boolean> {
  if (!(await isAnalysisStillRunning(analysisId))) {
    return false;
  }
  await prisma.bookAnalysis.update({
    where: { id: analysisId },
    data: {
      status: "succeeded",
      progress: 1,
      summary: summary ?? undefined,
      heartbeatAt: null,
      currentStage: null,
      currentItemKey: null,
      currentItemLabel: null,
      cancelRequestedAt: null,
    },
  });
  return true;
}

export async function markFailed(analysisId: string, lastError: string): Promise<boolean> {
  if (!(await isAnalysisStillRunning(analysisId))) {
    return false;
  }
  await prisma.bookAnalysis.update({
    where: { id: analysisId },
    data: {
      status: "failed",
      progress: 1,
      lastError,
      heartbeatAt: null,
      currentStage: null,
      currentItemKey: null,
      currentItemLabel: null,
      cancelRequestedAt: null,
    },
  });
  return true;
}

export async function markCancelled(analysisId: string, progress?: number): Promise<boolean> {
  const row = await prisma.bookAnalysis.findUnique({
    where: { id: analysisId },
    select: { status: true },
  });
  if (row?.status === "archived") {
    return false;
  }
  await prisma.bookAnalysis.update({
    where: { id: analysisId },
    data: {
      status: "cancelled",
      progress: progress ?? undefined,
      lastError: null,
      heartbeatAt: null,
      currentStage: null,
      currentItemKey: null,
      currentItemLabel: null,
      cancelRequestedAt: null,
    },
  });
  return true;
}
