import type { ConfirmedChapterContract } from "@novelfoundry/shared/types/chapterRuntime";
import type { VolumeChapterPlan } from "@novelfoundry/shared/types/novel";
import type { Prisma } from "@prisma/client";
import { normalizeVolumeWorkspaceDocument } from "../volumeWorkspaceDocument";

export type PageContractReadDb = {
  volumePlanVersion?: Pick<Prisma.TransactionClient["volumePlanVersion"], "findFirst">;
};

function cleanField(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function extractPageChapterContract(
  plan: Pick<VolumeChapterPlan, "purpose" | "summary" | "exclusiveEvent" | "endingState"> | null | undefined,
): ConfirmedChapterContract | null {
  if (!plan) {
    return null;
  }
  const purpose = cleanField(plan.purpose);
  const summary = cleanField(plan.summary);
  const exclusiveEvent = cleanField(plan.exclusiveEvent);
  const endingState = cleanField(plan.endingState);
  if (!purpose && !summary && !exclusiveEvent && !endingState) {
    return null;
  }
  return {
    purpose,
    summary,
    exclusiveEvent,
    endingState,
  };
}

export async function readActiveLinkedPageChapter(
  db: PageContractReadDb,
  novelId: string,
  chapterId: string,
): Promise<VolumeChapterPlan | null> {
  if (!db.volumePlanVersion?.findFirst) {
    return null;
  }
  const activeVersion = await db.volumePlanVersion.findFirst({
    where: { novelId, status: "active" },
    orderBy: [{ version: "desc" }, { updatedAt: "desc" }],
    select: { id: true, version: true, contentJson: true },
  });
  if (!activeVersion?.contentJson) {
    return null;
  }
  const workspace = normalizeVolumeWorkspaceDocument(novelId, activeVersion.contentJson, {
    activeVersionId: activeVersion.id,
  });
  for (const volume of workspace.volumes) {
    const matched = volume.chapters.find((chapter) => chapter.chapterId === chapterId);
    if (matched) {
      return matched;
    }
  }
  return null;
}
