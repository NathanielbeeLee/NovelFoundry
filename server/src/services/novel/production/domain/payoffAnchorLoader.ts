import { prisma as defaultPrisma } from "../../../../db/prisma";
import {
  isUserRetiredPayoff,
  readVerifiedSetupAnchorExcerpt,
  splitPayoffEvidenceAndHostMetadata,
} from "../../../payoff/domain/payoffHostMetadata";

export interface LoadedPayoffHostRuntimeState {
  retiredLedgerKeys: Set<string>;
  setupAnchorsByLedgerKey: Map<string, { chapterOrder: number | null; excerpt: string }>;
}

/**
 * Loads user-retired payoff keys and re-verified UTF-16 setup anchors strictly from
 * persisted chapters `< chapterOrder`. Never returns unverified or future-chapter quotes.
 */
export async function loadPayoffHostRuntimeState(input: {
  novelId: string;
  chapterOrder: number;
  db?: typeof defaultPrisma;
}): Promise<LoadedPayoffHostRuntimeState> {
  const db = input.db ?? defaultPrisma;
  const retiredLedgerKeys = new Set<string>();
  const setupAnchorsByLedgerKey = new Map<string, { chapterOrder: number | null; excerpt: string }>();

  if (typeof db.payoffLedgerItem?.findMany !== "function") {
    return { retiredLedgerKeys, setupAnchorsByLedgerKey };
  }

  const rows = await db.payoffLedgerItem.findMany({
    where: { novelId: input.novelId },
    select: {
      ledgerKey: true,
      currentStatus: true,
      evidenceJson: true,
    },
  });

  const candidateAnchors: Array<{
    ledgerKey: string;
    anchor: ReturnType<typeof splitPayoffEvidenceAndHostMetadata>["setupAnchors"][number];
  }> = [];
  const chapterIdsToFetch = new Set<string>();

  for (const row of rows) {
    if (isUserRetiredPayoff(row.evidenceJson)) {
      retiredLedgerKeys.add(row.ledgerKey);
      continue;
    }
    if (row.currentStatus === "paid_off" || row.currentStatus === "failed") {
      continue;
    }
    const { setupAnchors } = splitPayoffEvidenceAndHostMetadata(row.evidenceJson);
    const eligible = setupAnchors.find((anchor) => (
      anchor.chapterOrder === null || anchor.chapterOrder < input.chapterOrder
    ));
    if (eligible) {
      candidateAnchors.push({ ledgerKey: row.ledgerKey, anchor: eligible });
      chapterIdsToFetch.add(eligible.chapterId);
    }
  }

  if (candidateAnchors.length === 0 || typeof db.chapter?.findMany !== "function") {
    return { retiredLedgerKeys, setupAnchorsByLedgerKey };
  }

  const chapters = await db.chapter.findMany({
    where: {
      novelId: input.novelId,
      id: { in: Array.from(chapterIdsToFetch) },
    },
    select: {
      id: true,
      order: true,
      content: true,
    },
  });
  const chapterById = new Map(chapters.map((ch) => [ch.id, ch]));

  for (const { ledgerKey, anchor } of candidateAnchors) {
    const chapter = chapterById.get(anchor.chapterId);
    if (!chapter || chapter.order >= input.chapterOrder) {
      continue;
    }
    const verifiedExcerpt = readVerifiedSetupAnchorExcerpt({
      anchor,
      chapterContent: chapter.content,
      maxChars: 120,
    });
    if (verifiedExcerpt) {
      setupAnchorsByLedgerKey.set(ledgerKey, {
        chapterOrder: chapter.order,
        excerpt: verifiedExcerpt,
      });
    }
  }

  return { retiredLedgerKeys, setupAnchorsByLedgerKey };
}
