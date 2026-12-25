import type { LLMProvider } from "@novelfoundry/shared/types/llm";
import { prisma } from "../../../../db/prisma";
import { runStructuredPrompt } from "../../../../prompting/core/promptRunner";
import {
  historyEarlyCutoffPrompt,
  type HistoryEarlyCutoffOutput,
} from "../../../../prompting/prompts/state/historyEarlyCutoff.prompts";
import { buildContentHash } from "../../../novel/artifacts/domain/ChapterSourceIdentity";
import { assertSideEffectJobLeaseInTransaction } from "../../../novel/artifacts/infrastructure/ChapterProjectionOutbox";
import {
  formatHistoryEvidenceForPrompt,
  parseHistoryEvidence,
  type HistoryCutoffVerdict,
} from "../domain/HistoryBoundaryPolicy";
import {
  applyEarlyCutoffVerdictInTransaction,
  captureChapterEvidenceInTransaction,
} from "../infrastructure/HistoryBoundaryStore";

export interface EvaluateHistoryBoundaryInput {
  novelId: string;
  boundaryId: string;
  expectedAfterContentHash?: string;
  expectedSaveEventId?: string;
  provider?: LLMProvider;
  model?: string;
  temperature?: number;
  signal?: AbortSignal;
  sideEffectFence?: {
    jobId: string;
    leaseOwner: string;
    now?: () => Date;
  };
}

export interface EvaluateHistoryBoundaryResult {
  applied: boolean;
  verdict?: HistoryCutoffVerdict;
  status?: string;
  reason?: string;
}

type EarlyCutoffPromptRunner = (input: {
  asset: typeof historyEarlyCutoffPrompt;
  promptInput: {
    novelId: string;
    editedChapterOrder: number;
    editReason: string;
    beforeEvidenceText: string;
    afterEvidenceText: string;
  };
  options?: {
    provider?: LLMProvider;
    model?: string;
    temperature?: number;
    signal?: AbortSignal;
    entrypoint?: string;
    scope?: string;
    triggerReason?: string;
  };
}) => Promise<{ output: HistoryEarlyCutoffOutput }>;

export class HistoryEarlyCutoffService {
  constructor(
    private readonly promptRunner: EarlyCutoffPromptRunner = (args) => runStructuredPrompt(args),
  ) {}

  async evaluateBoundary(input: EvaluateHistoryBoundaryInput): Promise<EvaluateHistoryBoundaryResult> {
    const boundary = await prisma.novelHistoryBoundary.findFirst({
      where: { id: input.boundaryId, novelId: input.novelId },
    });
    if (!boundary || boundary.status !== "active") {
      return { applied: false, reason: "boundary_not_active" };
    }
    if (input.expectedSaveEventId && boundary.saveEventId && boundary.saveEventId !== input.expectedSaveEventId) {
      return { applied: false, reason: "save_event_superseded" };
    }

    const beforeEvidence = parseHistoryEvidence(boundary.beforeEvidenceJson);
    const liveChapter = boundary.editedChapterId
      ? await prisma.chapter.findFirst({
        where: { id: boundary.editedChapterId, novelId: input.novelId },
        select: { id: true, order: true, content: true },
      })
      : null;

    if (!liveChapter || !liveChapter.content?.trim()) {
      const committed = await prisma.$transaction(async (tx) => {
        if (input.sideEffectFence) {
          await assertSideEffectJobLeaseInTransaction(
            tx as unknown as Record<string, any>,
            input.sideEffectFence,
          );
        }
        return applyEarlyCutoffVerdictInTransaction(tx as unknown as Record<string, any>, {
          novelId: input.novelId,
          boundaryId: boundary.id,
          verdict: "changed",
          reason: "历史章节已被清空或删除，下游状态必须隔离。",
          editedChapterSynced: false,
        });
      });
      return { applied: committed.applied, verdict: "changed", status: committed.status };
    }

    const liveContentHash = buildContentHash(liveChapter.content);
    if (input.expectedAfterContentHash && liveContentHash !== input.expectedAfterContentHash) {
      return { applied: false, reason: "chapter_prose_changed" };
    }

    const afterEvidence = await captureChapterEvidenceInTransaction(
      prisma as unknown as Record<string, any>,
      input.novelId,
      liveChapter.id,
      { chapterOrder: liveChapter.order, content: liveChapter.content },
    );

    let verdict: HistoryCutoffVerdict;
    let reason: string;

    // Deterministic safety guard: exact same canonical content hash as pre-edit baseline
    // (e.g. A -> B -> A revert) is guaranteed equivalent with zero model cost.
    if (beforeEvidence && beforeEvidence.hasContent && beforeEvidence.contentHash === liveContentHash) {
      verdict = "equivalent";
      reason = "修改后的章节正文与修改前历史基线完全一致，自动恢复下游状态信任。";
    } else if (!beforeEvidence || !afterEvidence || (!afterEvidence.summary && !afterEvidence.snapshotSummary && afterEvidence.facts.length === 0)) {
      // Missing structured evidence conservatively stays uncertain rather than falsely releasing isolation.
      verdict = "uncertain";
      reason = "修改前后缺少足够的结构化摘要或状态证据，保守保持下游历史隔离。";
    } else {
      try {
        input.signal?.throwIfAborted();
        const result = await this.promptRunner({
          asset: historyEarlyCutoffPrompt,
          promptInput: {
            novelId: input.novelId,
            editedChapterOrder: boundary.editedChapterOrder,
            editReason: boundary.editReason,
            beforeEvidenceText: formatHistoryEvidenceForPrompt(beforeEvidence),
            afterEvidenceText: formatHistoryEvidenceForPrompt(afterEvidence),
          },
          options: {
            provider: input.provider,
            model: input.model,
            temperature: input.temperature ?? 0.1,
            signal: input.signal,
            entrypoint: "history_early_cutoff",
            scope: "chapter",
            triggerReason: boundary.editReason,
          },
        });
        verdict = result.output.verdict;
        reason = result.output.reason;
      } catch (error) {
        if (input.signal?.aborted) {
          throw error;
        }
        verdict = "uncertain";
        reason = "AI 历史影响判定暂不可用，保守保持下游历史隔离而不触发全书雪崩重算。";
      }
    }

    const committed = await prisma.$transaction(async (tx) => {
      if (input.sideEffectFence) {
        await assertSideEffectJobLeaseInTransaction(
          tx as unknown as Record<string, any>,
          input.sideEffectFence,
        );
      }
      return applyEarlyCutoffVerdictInTransaction(tx as unknown as Record<string, any>, {
        novelId: input.novelId,
        boundaryId: boundary.id,
        verdict,
        reason,
        afterEvidence,
        expectedAfterContentHash: liveContentHash,
        expectedSaveEventId: input.expectedSaveEventId,
        editedChapterSynced: Boolean(afterEvidence?.summary || afterEvidence?.snapshotSummary),
      });
    });

    return {
      applied: committed.applied,
      verdict,
      status: committed.status,
      reason,
    };
  }
}

export const historyEarlyCutoffService = new HistoryEarlyCutoffService();
