import { createHash } from "node:crypto";
import type { VolumeChapterPlan, VolumePlanDocument } from "@novelfoundry/shared/types/novel";
import type { Prisma } from "@prisma/client";
import { AppError } from "../../../../middleware/errorHandler";

export const PAGE_CONTRACT_SYNC_ARTIFACT_TYPE = "page_chapter_contract";
export const PAGE_CONTRACT_SYNC_MODE = "planning";

export type PageContractSyncDb = {
  chapterArtifactSyncCheckpoint?: Pick<
    Prisma.TransactionClient["chapterArtifactSyncCheckpoint"],
    "findFirst" | "upsert"
  >;
};

export interface PageContractExecutionText {
  taskSheet?: string | null;
  sceneCards?: string | null;
}

interface StaleMetadata {
  taskSheetHash?: string;
  sceneCardsHash?: string;
  executionHash?: string;
}

function hashText(value: string | null | undefined): string {
  return createHash("sha256").update((value ?? "").trim()).digest("hex");
}

export function pageContractHash(
  plan: Pick<VolumeChapterPlan, "purpose" | "summary" | "exclusiveEvent" | "endingState">,
): string {
  return createHash("sha256")
    .update(JSON.stringify([
      (plan.purpose ?? "").trim(),
      (plan.summary ?? "").trim(),
      (plan.exclusiveEvent ?? "").trim(),
      (plan.endingState ?? "").trim(),
    ]))
    .digest("hex");
}

export function executionTextHash(execution: PageContractExecutionText): string {
  return createHash("sha256")
    .update(JSON.stringify([
      (execution.taskSheet ?? "").trim(),
      (execution.sceneCards ?? "").trim(),
    ]))
    .digest("hex");
}

function parseMetadata(raw: string | null | undefined): StaleMetadata {
  if (!raw?.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as StaleMetadata
      : {};
  } catch {
    return {};
  }
}

function nextReceiptTimestamp(previous: { updatedAt: Date } | null): Date {
  const now = Date.now();
  const prevMs = previous?.updatedAt ? previous.updatedAt.getTime() : 0;
  return new Date(Math.max(now, prevMs + 1));
}

export async function readPageContractSync(
  db: PageContractSyncDb,
  novelId: string,
  chapterId: string,
) {
  if (!db.chapterArtifactSyncCheckpoint?.findFirst) {
    return null;
  }
  return db.chapterArtifactSyncCheckpoint.findFirst({
    where: {
      novelId,
      chapterId,
      artifactType: PAGE_CONTRACT_SYNC_ARTIFACT_TYPE,
      syncMode: PAGE_CONTRACT_SYNC_MODE,
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
  });
}

export async function isPageContractStale(
  db: PageContractSyncDb,
  novelId: string,
  chapterId: string,
  plan?: VolumeChapterPlan | null,
  execution?: PageContractExecutionText | null,
): Promise<boolean> {
  const receipt = await readPageContractSync(db, novelId, chapterId);
  if (!receipt) {
    return false;
  }
  if (receipt.status !== "succeeded") {
    return true;
  }
  if (plan && receipt.contentHash !== pageContractHash(plan)) {
    return true;
  }
  if (execution) {
    const metadata = parseMetadata(receipt.metadataJson);
    if (metadata.executionHash && metadata.executionHash !== executionTextHash(execution)) {
      return true;
    }
  }
  return false;
}

export async function assertPageContractSynchronized(
  db: PageContractSyncDb,
  novelId: string,
  chapterId: string,
  plan?: VolumeChapterPlan | null,
  execution?: PageContractExecutionText | null,
): Promise<void> {
  if (await isPageContractStale(db, novelId, chapterId, plan, execution)) {
    throw new AppError(
      "本章的剧情目标、概要、核心事件或结尾状态已修改，任务单与场景卡尚未按新细纲重新同步。请先重新准备本章任务单和场景卡并同步后再写作。",
      409,
      { code: "PAGE_CONTRACT_STALE", chapterId },
    );
  }
}

export async function invalidateChangedPageContracts(
  db: PageContractSyncDb,
  novelId: string,
  before: VolumePlanDocument,
  after: VolumePlanDocument,
): Promise<void> {
  if (!db.chapterArtifactSyncCheckpoint?.upsert) {
    return;
  }
  const previousById = new Map(
    before.volumes.flatMap((volume) => volume.chapters).map((chapter) => [chapter.id, chapter] as const),
  );

  for (const nextPlan of after.volumes.flatMap((volume) => volume.chapters)) {
    const oldPlan = previousById.get(nextPlan.id);
    if (!oldPlan?.chapterId || oldPlan.chapterId !== nextPlan.chapterId) {
      continue;
    }
    if (pageContractHash(oldPlan) === pageContractHash(nextPlan)) {
      continue;
    }
    // Only invalidate chapters that already had derived execution contracts (taskSheet or sceneCards).
    const hadDerivedExecution = Boolean(oldPlan.taskSheet?.trim() || oldPlan.sceneCards?.trim());
    if (!hadDerivedExecution) {
      continue;
    }

    const current = await readPageContractSync(db, novelId, oldPlan.chapterId);
    const oldTaskSheetHash = hashText(oldPlan.taskSheet);
    const oldSceneCardsHash = hashText(oldPlan.sceneCards);
    const nextTaskSheetHash = hashText(nextPlan.taskSheet);
    const nextSceneCardsHash = hashText(nextPlan.sceneCards);
    const bothFreshlyUpdated = Boolean(nextPlan.taskSheet?.trim() && nextPlan.sceneCards?.trim())
      && nextTaskSheetHash !== oldTaskSheetHash
      && nextSceneCardsHash !== oldSceneCardsHash;

    const key = {
      novelId,
      chapterId: oldPlan.chapterId,
      contentHash: pageContractHash(nextPlan),
      artifactType: PAGE_CONTRACT_SYNC_ARTIFACT_TYPE,
      syncMode: PAGE_CONTRACT_SYNC_MODE,
    };
    const updatedAt = nextReceiptTimestamp(current);

    if (bothFreshlyUpdated) {
      const metadataJson = JSON.stringify({ executionHash: executionTextHash(nextPlan) });
      await db.chapterArtifactSyncCheckpoint.upsert({
        where: { novelId_chapterId_contentHash_artifactType_syncMode: key },
        create: { ...key, status: "succeeded", metadataJson, updatedAt },
        update: { status: "succeeded", metadataJson, updatedAt },
      });
      continue;
    }

    const metadataJson = current?.status === "stale" && current.metadataJson
      ? current.metadataJson
      : JSON.stringify({
        taskSheetHash: oldTaskSheetHash,
        sceneCardsHash: oldSceneCardsHash,
      });

    await db.chapterArtifactSyncCheckpoint.upsert({
      where: { novelId_chapterId_contentHash_artifactType_syncMode: key },
      create: { ...key, status: "stale", metadataJson, updatedAt },
      update: { status: "stale", metadataJson, updatedAt },
    });
  }
}

export async function completePageContractSync(
  db: PageContractSyncDb,
  novelId: string,
  plan: VolumeChapterPlan,
  options: { preparedFromCurrentContract?: boolean } = {},
): Promise<void> {
  if (!plan.chapterId || !db.chapterArtifactSyncCheckpoint?.upsert) {
    return;
  }
  const receipt = await readPageContractSync(db, novelId, plan.chapterId);
  if (!receipt) {
    return;
  }
  if (receipt.status === "stale") {
    const old = parseMetadata(receipt.metadataJson);
    const hasTaskSheet = Boolean(plan.taskSheet?.trim());
    const hasSceneCards = Boolean(plan.sceneCards?.trim());
    const reusedOldText = !options.preparedFromCurrentContract && (
      (old.taskSheetHash && old.taskSheetHash === hashText(plan.taskSheet))
      || (old.sceneCardsHash && old.sceneCardsHash === hashText(plan.sceneCards))
    );
    if (!hasTaskSheet || !hasSceneCards || reusedOldText) {
      throw new AppError(
        "本章细纲合同有修改，任务单与场景卡需依据新细纲重新准备，不能沿用旧执行稿完成同步。",
        409,
        { code: "PAGE_CONTRACT_STALE", chapterId: plan.chapterId },
      );
    }
  }
  const key = {
    novelId,
    chapterId: plan.chapterId,
    contentHash: pageContractHash(plan),
    artifactType: PAGE_CONTRACT_SYNC_ARTIFACT_TYPE,
    syncMode: PAGE_CONTRACT_SYNC_MODE,
  };
  const metadataJson = JSON.stringify({ executionHash: executionTextHash(plan) });
  const updatedAt = nextReceiptTimestamp(receipt);
  await db.chapterArtifactSyncCheckpoint.upsert({
    where: { novelId_chapterId_contentHash_artifactType_syncMode: key },
    create: { ...key, status: "succeeded", metadataJson, updatedAt },
    update: { status: "succeeded", metadataJson, updatedAt },
  });
}

/** Used during general volume sync: acknowledges freshly edited taskSheet+sceneCards without breaking metadata-only saves. */
export async function tryCompletePageContractSyncIfRefreshed(
  db: PageContractSyncDb,
  novelId: string,
  plan: VolumeChapterPlan,
): Promise<boolean> {
  if (!plan.chapterId || !db.chapterArtifactSyncCheckpoint?.upsert) {
    return false;
  }
  const receipt = await readPageContractSync(db, novelId, plan.chapterId);
  if (!receipt || receipt.status !== "stale") {
    return false;
  }
  const old = parseMetadata(receipt.metadataJson);
  const hasBoth = Boolean(plan.taskSheet?.trim() && plan.sceneCards?.trim());
  const refreshedBoth = hasBoth
    && (!old.taskSheetHash || old.taskSheetHash !== hashText(plan.taskSheet))
    && (!old.sceneCardsHash || old.sceneCardsHash !== hashText(plan.sceneCards));
  if (!refreshedBoth) {
    return false;
  }
  await completePageContractSync(db, novelId, plan);
  return true;
}
