import type { GenerationContextPackage } from "@novelfoundry/shared/types/chapterRuntime";
import { normalizeChapterPayoffPlans } from "@novelfoundry/shared/types/canonicalState";
import type { AuditReport, ReplanResult } from "@novelfoundry/shared/types/novel";
import type { PayoffLedgerSummary } from "@novelfoundry/shared/types/payoffLedger";
import { prisma } from "../../db/prisma";
import { StyleBindingService } from "../styleEngine/StyleBindingService";
import {
  generateArcPlanDocument,
  generateBookPlanDocument,
  type PlannerOptions,
} from "./book/bookAndArcPlanGenerator";
import {
  generateChapterPlanDocument,
  type GenerateChapterPlanOptions,
} from "./chapter/chapterPlanGenerator";
import { buildPlannerStyleEngineSummary } from "./plannerContextHelpers";
import {
  buildChapterExecutionContractHash,
  readPlanExecutionContractHash,
  readPlanPayoffPlans,
} from "./plannerPersistence";
import { readActiveLinkedPageChapter } from "../novel/volume/pageContract";
import { plannerPlanQueryService } from "./query";
import { plannerReplanService, type ReplanInput } from "./replan";
import { buildReplanDecision } from "./replanDecision";

export { normalizePlannerOutput } from "./plannerOutputNormalization";

export class PlannerService {
  private readonly styleBindingService = new StyleBindingService();

  async getChapterPlan(novelId: string, chapterId: string) {
    return plannerPlanQueryService.getChapterPlan(novelId, chapterId);
  }

  async getBookPlan(novelId: string) {
    return plannerPlanQueryService.getBookPlan(novelId);
  }

  async listArcPlans(novelId: string) {
    return plannerPlanQueryService.listArcPlans(novelId);
  }

  async buildPlanPromptBlock(novelId: string, chapterId: string): Promise<string> {
    return plannerPlanQueryService.buildPlanPromptBlock(novelId, chapterId);
  }

  async ensureChapterPlan(novelId: string, chapterId: string, options: PlannerOptions = {}) {
    const existing = await this.getChapterPlan(novelId, chapterId);
    if (existing && existing.scenes.length > 0) {
      const [chapter, linkedPageChapter] = await Promise.all([
        prisma.chapter.findFirst({
          where: { id: chapterId, novelId },
          select: {
            order: true,
            expectation: true,
            targetWordCount: true,
            conflictLevel: true,
            revealLevel: true,
            mustAvoid: true,
            taskSheet: true,
            sceneCards: true,
            hook: true,
          },
        }),
        readActiveLinkedPageChapter(prisma, novelId, chapterId).catch(() => null),
      ]);
      const volumePayoffPlans = normalizeChapterPayoffPlans(linkedPageChapter?.payoffPlans ?? []);
      const existingPayoffPlans = readPlanPayoffPlans(existing.rawPlanJson);
      // Hash strictly against the current volume/page contract input (`volumePayoffPlans`),
      // NEVER falling back to cached planner `existingPayoffPlans`:
      // - clearing volume authorizations to `[]` reliably invalidates the cached plan
      // - planner-added `output.payoffPlans` do not cause spurious cache thrash
      const currentContractHash = chapter
        ? buildChapterExecutionContractHash({
            ...chapter,
            payoffPlans: volumePayoffPlans,
          })
        : null;
      const plannedContractHash = readPlanExecutionContractHash(existing.rawPlanJson);
      if (currentContractHash && plannedContractHash === currentContractHash) {
        // For legacy cached plans lacking any payoff authorization decision, re-evaluate once
        // ONLY when a due/overdue payoff exists for this chapter window.
        let needsLegacyPayoffDecision = false;
        if (
          chapter
          && volumePayoffPlans.length === 0
          && existingPayoffPlans.length === 0
          && !this.hasEvaluatedPayoffDecision(existing.rawPlanJson)
          && typeof prisma.payoffLedgerItem?.count === "function"
        ) {
          const dueCount = await prisma.payoffLedgerItem.count({
            where: {
              novelId,
              currentStatus: { in: ["overdue", "pending_payoff"] },
              OR: [
                { targetEndChapterOrder: { lte: chapter.order } },
                { currentStatus: "overdue" },
              ],
            },
          }).catch(() => 0);
          needsLegacyPayoffDecision = dueCount > 0;
        }
        if (!needsLegacyPayoffDecision) {
          return existing;
        }
      }
    }
    return this.generateChapterPlan(novelId, chapterId, options);
  }

  private hasEvaluatedPayoffDecision(rawPlanJson: string | null | undefined): boolean {
    if (!rawPlanJson?.trim()) {
      return false;
    }
    try {
      const parsed = JSON.parse(rawPlanJson) as { payoffDecisionEvaluated?: unknown };
      return parsed.payoffDecisionEvaluated === true;
    } catch {
      return false;
    }
  }

  async generateBookPlan(novelId: string, options: PlannerOptions = {}) {
    return generateBookPlanDocument(
      novelId,
      options,
      (id, chapterId, taskStyleProfileId) => this.resolvePlannerStyleEngineSummary(id, chapterId, taskStyleProfileId),
    );
  }

  async generateArcPlan(novelId: string, arcId: string, options: PlannerOptions = {}) {
    return generateArcPlanDocument(
      novelId,
      arcId,
      options,
      (id, chapterId, taskStyleProfileId) => this.resolvePlannerStyleEngineSummary(id, chapterId, taskStyleProfileId),
    );
  }

  async generateChapterPlan(novelId: string, chapterId: string, options: GenerateChapterPlanOptions = {}) {
    return generateChapterPlanDocument(
      novelId,
      chapterId,
      options,
      (id, targetChapterId, taskStyleProfileId) => this.resolvePlannerStyleEngineSummary(id, targetChapterId, taskStyleProfileId),
    );
  }

  async replan(novelId: string, input: ReplanInput): Promise<ReplanResult> {
    return plannerReplanService.replan(novelId, input, this);
  }

  shouldTriggerReplanFromAudit(auditReports: AuditReport[], ledgerSummary?: PayoffLedgerSummary | null): boolean {
    return buildReplanDecision({
      auditReports,
      ledgerSummary,
    }).action === "stop_for_replan";
  }

  buildReplanRecommendation(input: {
    auditReports?: AuditReport[];
    ledgerSummary?: PayoffLedgerSummary | null;
    contextPackage?: GenerationContextPackage | null;
    targetChapterOrder?: number | null;
    requestedWindowSize?: number | null;
    blockingLedgerKeys?: string[];
    forceRecommended?: boolean;
    reason?: string | null;
    triggerType?: string | null;
  }) {
    return buildReplanDecision({
      auditReports: input.auditReports ?? [],
      ledgerSummary: input.ledgerSummary ?? null,
      snapshot: input.contextPackage?.canonicalState ?? null,
      nextAction: input.contextPackage?.nextAction ?? null,
      chapterStateGoal: input.contextPackage?.chapterStateGoal ?? null,
      protectedSecrets: input.contextPackage?.protectedSecrets ?? [],
      targetChapterOrder: input.targetChapterOrder ?? input.contextPackage?.chapter?.order ?? null,
      requestedWindowSize: input.requestedWindowSize ?? null,
      blockingLedgerKeys: input.blockingLedgerKeys ?? [],
      forceRecommended: input.forceRecommended,
      reason: input.reason,
      triggerType: input.triggerType,
    });
  }

  private async resolvePlannerStyleEngineSummary(
    novelId: string,
    chapterId?: string,
    taskStyleProfileId?: string,
  ): Promise<string> {
    try {
      const styleContext = await this.styleBindingService.resolveForGeneration({
        novelId,
        chapterId,
        taskStyleProfileId,
      });
      return buildPlannerStyleEngineSummary(styleContext);
    } catch {
      return "无";
    }
  }
}

export const plannerService = new PlannerService();
