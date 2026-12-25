import { prisma } from "../../db/prisma";
import { buildContentHash, resolveProvenanceFromCheckpoints } from "./artifacts/manualPersistence";
import { restoreSnapshotContent } from "./coreCrud/infrastructure/SnapshotRestorePersistence";
import { normalizeNovelOutput } from "./novelCoreShared";

const DEFAULT_NOVEL_SNAPSHOT_RETENTION_COUNT = 10;
const AUTOMATIC_SNAPSHOT_TRIGGERS = ["auto_milestone", "before_pipeline"] as const;

type AutomaticSnapshotTrigger = typeof AUTOMATIC_SNAPSHOT_TRIGGERS[number];

interface SnapshotRetentionCandidate {
  id: string;
  createdAt: Date | string;
  triggerType: string;
}

function isAutomaticSnapshotTrigger(triggerType: string): triggerType is AutomaticSnapshotTrigger {
  return (AUTOMATIC_SNAPSHOT_TRIGGERS as readonly string[]).includes(triggerType);
}

function snapshotCreatedAtMs(value: Date | string): number {
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

export function resolveNovelSnapshotRetentionCount(
  env: { NOVEL_SNAPSHOT_RETENTION_COUNT?: string } = process.env,
): number {
  const rawValue = env.NOVEL_SNAPSHOT_RETENTION_COUNT?.trim();
  if (!rawValue) {
    return DEFAULT_NOVEL_SNAPSHOT_RETENTION_COUNT;
  }

  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_NOVEL_SNAPSHOT_RETENTION_COUNT;
  }

  return parsed;
}

export function selectPrunableAutoSnapshotIds(
  snapshots: SnapshotRetentionCandidate[],
  retentionCount: number,
): string[] {
  if (!Number.isInteger(retentionCount) || retentionCount < 1) {
    retentionCount = DEFAULT_NOVEL_SNAPSHOT_RETENTION_COUNT;
  }

  return snapshots
    .filter((snapshot) => isAutomaticSnapshotTrigger(snapshot.triggerType))
    .sort((left, right) => {
      const timeDelta = snapshotCreatedAtMs(right.createdAt) - snapshotCreatedAtMs(left.createdAt);
      if (timeDelta !== 0) {
        return timeDelta;
      }
      return right.id.localeCompare(left.id);
    })
    .slice(retentionCount)
    .map((snapshot) => snapshot.id);
}

export class NovelCoreSnapshotService {
  private async pruneAutomaticSnapshots(novelId: string): Promise<void> {
    const retentionCount = resolveNovelSnapshotRetentionCount();
    const automaticSnapshots = await prisma.novelSnapshot.findMany({
      where: {
        novelId,
        triggerType: { in: [...AUTOMATIC_SNAPSHOT_TRIGGERS] },
      },
      select: {
        id: true,
        createdAt: true,
        triggerType: true,
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    const prunableIds = selectPrunableAutoSnapshotIds(automaticSnapshots, retentionCount);
    if (prunableIds.length === 0) {
      return;
    }

    await prisma.novelSnapshot.deleteMany({
      where: {
        novelId,
        id: { in: prunableIds },
      },
    });
  }

  async createNovelSnapshot(
    novelId: string,
    triggerType: "manual" | "auto_milestone" | "before_pipeline",
    label?: string,
  ) {
    const novel = await prisma.novel.findUnique({
      where: { id: novelId },
      include: {
        chapters: {
          orderBy: { order: "asc" },
          select: { id: true, title: true, order: true, content: true, chapterStatus: true },
        },
      },
    });
    if (!novel) {
      throw new Error("Novel not found.");
    }

    let provenanceQueryFailed = false;
    const [checkpoints, activeProjectionJobs] = await Promise.all([
      typeof prisma.chapterArtifactSyncCheckpoint?.findMany === "function"
        ? prisma.chapterArtifactSyncCheckpoint.findMany({
            where: {
              novelId,
              artifactType: "artifact_delta",
            },
            orderBy: { updatedAt: "desc" },
            select: { chapterId: true, contentHash: true, status: true, updatedAt: true, metadataJson: true },
          }).catch(() => {
            provenanceQueryFailed = true;
            return [];
          })
        : Promise.resolve([]),
      typeof prisma.novelSideEffectJob?.findMany === "function"
        ? prisma.novelSideEffectJob.findMany({
            where: {
              novelId,
              jobType: "chapter.projectionSync",
              status: { in: ["pending", "running", "failed"] },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: { status: true, payloadJson: true },
          }).catch(() => {
            provenanceQueryFailed = true;
            return [];
          })
        : Promise.resolve([]),
    ]);
    // Active jobs may always assert "debt" (including failed debt jobs), while a "failed"
    // job may NEVER vouch for "confirmed" over missing or debt checkpoint evidence.
    const activeJobProvenanceByChapterHash = new Map<string, { status: string; provenance: "confirmed" | "debt" }>();
    for (const job of activeProjectionJobs) {
      if (!job.payloadJson) continue;
      try {
        const parsed = JSON.parse(job.payloadJson) as {
          chapterId?: unknown;
          contentHash?: unknown;
          contentProvenance?: unknown;
        };
        if (
          typeof parsed?.chapterId === "string"
          && typeof parsed?.contentHash === "string"
          && (parsed.contentProvenance === "debt" || parsed.contentProvenance === "confirmed")
        ) {
          const key = `${parsed.chapterId}:${parsed.contentHash}`;
          if (!activeJobProvenanceByChapterHash.has(key)) {
            activeJobProvenanceByChapterHash.set(key, {
              status: job.status,
              provenance: parsed.contentProvenance,
            });
          }
        }
      } catch {
        // Ignore malformed payload.
      }
    }
    const checkpointsByChapterHash = new Map<string, Array<{ status: string; updatedAt: Date; metadataJson: string | null }>>();
    for (const checkpoint of checkpoints) {
      const key = `${checkpoint.chapterId}:${checkpoint.contentHash}`;
      const list = checkpointsByChapterHash.get(key);
      if (list) {
        list.push(checkpoint);
      } else {
        checkpointsByChapterHash.set(key, [checkpoint]);
      }
    }

    const snapshotData = JSON.stringify({
      outline: novel.outline,
      structuredOutline: novel.structuredOutline,
      chapters: novel.chapters.map((chapter) => {
        const contentHash = buildContentHash(chapter.content ?? "");
        const chapterHashKey = `${chapter.id}:${contentHash}`;
        const activeOutbox = activeJobProvenanceByChapterHash.get(chapterHashKey);
        const recordedProvenance = resolveProvenanceFromCheckpoints(
          checkpointsByChapterHash.get(chapterHashKey) ?? [],
        );
        // Unfinished outbox jobs (pending/running/failed) may ONLY assert "debt" — they can
        // NEVER vouch for "confirmed". Only a succeeded checkpoint may endorse "confirmed".
        const activeOutboxDebt: "debt" | undefined = activeOutbox?.provenance === "debt" ? "debt" : undefined;
        // Priority: current needs_repair status > conservative debt when provenance lookup failed
        // > active outbox debt > newest succeeded checkpoint endorsement.
        const contentProvenance: "confirmed" | "debt" | undefined = chapter.chapterStatus === "needs_repair"
          ? "debt"
          : (provenanceQueryFailed && Boolean(chapter.content?.trim())
            ? "debt"
            : (activeOutboxDebt ?? recordedProvenance));
        return {
          id: chapter.id,
          title: chapter.title,
          order: chapter.order,
          content: chapter.content,
          ...(contentProvenance ? { contentProvenance } : {}),
        };
      }),
    });

    const snapshot = await prisma.novelSnapshot.create({
      data: { novelId, label: label ?? null, snapshotData, triggerType },
    });

    if (isAutomaticSnapshotTrigger(triggerType)) {
      try {
        await this.pruneAutomaticSnapshots(novelId);
      } catch (error) {
        console.warn("[novel.snapshot] automatic snapshot retention skipped.", {
          novelId,
          snapshotId: snapshot.id,
          error,
        });
      }
    }

    return snapshot;
  }

  async listNovelSnapshots(novelId: string) {
    return prisma.novelSnapshot.findMany({
      where: { novelId },
      select: {
        id: true,
        novelId: true,
        label: true,
        triggerType: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
  }

  async restoreFromSnapshot(novelId: string, snapshotId: string) {
    const snapshot = await prisma.novelSnapshot.findFirst({
      where: { id: snapshotId, novelId },
    });
    if (!snapshot) {
      throw new Error("Snapshot not found.");
    }

    const data = JSON.parse(snapshot.snapshotData) as {
      outline?: string | null;
      structuredOutline?: string | null;
      chapters?: Array<{ id: string; title?: string; order?: number; content?: string | null }>;
    };

    await this.createNovelSnapshot(novelId, "manual", `before-restore-${snapshotId.slice(0, 8)}`);
    await restoreSnapshotContent(novelId, data);
    const restored = await prisma.novel.findUnique({ where: { id: novelId } });
    return restored ? normalizeNovelOutput(restored) : null;
  }
}
