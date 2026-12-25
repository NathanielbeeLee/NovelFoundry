import type { Router } from "express";
import type { ApiResponse } from "@novelfoundry/shared/types/api";
import { z } from "zod";
import { validate } from "../../../../middleware/validate";
import type { NovelApplicationServices } from "../../../../services/novel/application/NovelApplicationContracts";

interface RegisterNovelPlanningRoutesInput {
  router: Router;
  novelService: Pick<NovelApplicationServices,
    | "getNovelState"
    | "getLatestStateSnapshot"
    | "getChapterStateSnapshot"
    | "rebuildNovelState"
    | "generateBookPlan"
    | "generateArcPlan"
    | "generateChapterPlan"
    | "getChapterPlan"
    | "replanNovel"
    | "getPayoffLedger"
    | "retirePayoffLedgerItem"
    | "restorePayoffLedgerItem"
  >;
  idParamsSchema: z.ZodType<{ id: string }>;
  chapterParamsSchema: z.ZodType<{ id: string; chapterId: string }>;
  arcPlanParamsSchema: z.ZodType<{ id: string; arcId: string }>;
  llmGenerateSchema: z.ZodTypeAny;
  replanSchema: z.ZodTypeAny;
}

export function registerNovelPlanningRoutes(input: RegisterNovelPlanningRoutesInput): void {
  const {
    router,
    novelService,
    idParamsSchema,
    chapterParamsSchema,
    arcPlanParamsSchema,
    llmGenerateSchema,
    replanSchema,
  } = input;
  const payoffLedgerQuerySchema = z.object({
    chapterOrder: z.coerce.number().int().positive().optional(),
  });
  const retirePayoffBodySchema = z.object({
    ledgerKey: z.string().trim().min(1).max(200),
    reason: z.string().trim().max(300).optional(),
  });
  const restorePayoffBodySchema = z.object({
    ledgerKey: z.string().trim().min(1).max(200),
    restoreStatus: z.enum(["setup", "hinted", "pending_payoff"]).optional(),
  });

  router.get("/:id/state", validate({ params: idParamsSchema }), async (req, res, next) => {
    try {
      const { id } = req.params as z.infer<typeof idParamsSchema>;
      const data = await novelService.getNovelState(id);
      res.status(200).json({
        success: true,
        data,
        message: "Story state loaded.",
      } satisfies ApiResponse<typeof data>);
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id/state-snapshots/latest", validate({ params: idParamsSchema }), async (req, res, next) => {
    try {
      const { id } = req.params as z.infer<typeof idParamsSchema>;
      const data = await novelService.getLatestStateSnapshot(id);
      res.status(200).json({
        success: true,
        data,
        message: "Latest state snapshot loaded.",
      } satisfies ApiResponse<typeof data>);
    } catch (error) {
      next(error);
    }
  });

  router.get(
    "/:id/payoff-ledger",
    validate({ params: idParamsSchema, query: payoffLedgerQuerySchema }),
    async (req, res, next) => {
      try {
        const { id } = idParamsSchema.parse(req.params);
        const { chapterOrder } = payoffLedgerQuerySchema.parse(req.query);
        const data = await novelService.getPayoffLedger(id, chapterOrder);
        res.status(200).json({
          success: true,
          data,
          message: "Payoff ledger loaded.",
        } satisfies ApiResponse<typeof data>);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/:id/payoff-ledger/retire",
    validate({ params: idParamsSchema, body: retirePayoffBodySchema }),
    async (req, res, next) => {
      try {
        const { id } = idParamsSchema.parse(req.params);
        const body = retirePayoffBodySchema.parse(req.body);
        const data = await novelService.retirePayoffLedgerItem(id, body.ledgerKey, body.reason);
        res.status(200).json({
          success: true,
          data,
          message: "Payoff ledger item retired.",
        } satisfies ApiResponse<typeof data>);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/:id/payoff-ledger/restore",
    validate({ params: idParamsSchema, body: restorePayoffBodySchema }),
    async (req, res, next) => {
      try {
        const { id } = idParamsSchema.parse(req.params);
        const body = restorePayoffBodySchema.parse(req.body);
        const data = await novelService.restorePayoffLedgerItem(id, body.ledgerKey, body.restoreStatus);
        res.status(200).json({
          success: true,
          data,
          message: "Payoff ledger item restored.",
        } satisfies ApiResponse<typeof data>);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    "/:id/chapters/:chapterId/state-snapshot",
    validate({ params: chapterParamsSchema }),
    async (req, res, next) => {
      try {
        const { id, chapterId } = req.params as z.infer<typeof chapterParamsSchema>;
        const data = await novelService.getChapterStateSnapshot(id, chapterId);
        res.status(200).json({
          success: true,
          data,
          message: "Chapter state snapshot loaded.",
        } satisfies ApiResponse<typeof data>);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/:id/state/rebuild",
    validate({ params: idParamsSchema, body: llmGenerateSchema }),
    async (req, res, next) => {
      try {
        const { id } = req.params as z.infer<typeof idParamsSchema>;
        const data = await novelService.rebuildNovelState(id, req.body as any);
        res.status(200).json({
          success: true,
          data,
          message: "Story state rebuild completed.",
        } satisfies ApiResponse<typeof data>);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/:id/plans/book/generate",
    validate({ params: idParamsSchema, body: llmGenerateSchema }),
    async (req, res, next) => {
      try {
        const { id } = req.params as z.infer<typeof idParamsSchema>;
        const data = await novelService.generateBookPlan(id, req.body as any);
        res.status(200).json({
          success: true,
          data,
          message: "Book plan generated.",
        } satisfies ApiResponse<typeof data>);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/:id/plans/arcs/:arcId/generate",
    validate({ params: arcPlanParamsSchema, body: llmGenerateSchema }),
    async (req, res, next) => {
      try {
        const { id, arcId } = req.params as z.infer<typeof arcPlanParamsSchema>;
        const data = await novelService.generateArcPlan(id, arcId, req.body as any);
        res.status(200).json({
          success: true,
          data,
          message: "Arc plan generated.",
        } satisfies ApiResponse<typeof data>);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/:id/chapters/:chapterId/plan/generate",
    validate({ params: chapterParamsSchema, body: llmGenerateSchema }),
    async (req, res, next) => {
      try {
        const { id, chapterId } = req.params as z.infer<typeof chapterParamsSchema>;
        const data = await novelService.generateChapterPlan(
          id,
          chapterId,
          req.body as any,
        );
        res.status(200).json({
          success: true,
          data,
          message: "Chapter plan generated.",
        } satisfies ApiResponse<typeof data>);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    "/:id/chapters/:chapterId/plan",
    validate({ params: chapterParamsSchema }),
    async (req, res, next) => {
      try {
        const { id, chapterId } = req.params as z.infer<typeof chapterParamsSchema>;
        const data = await novelService.getChapterPlan(id, chapterId);
        res.status(200).json({
          success: true,
          data,
          message: "Chapter plan loaded.",
        } satisfies ApiResponse<typeof data>);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/:id/replan",
    validate({ params: idParamsSchema, body: replanSchema }),
    async (req, res, next) => {
      try {
        const { id } = req.params as z.infer<typeof idParamsSchema>;
        const data = await novelService.replanNovel(id, req.body as any);
        res.status(200).json({
          success: true,
          data,
          message: "Replan completed.",
        } satisfies ApiResponse<typeof data>);
      } catch (error) {
        next(error);
      }
    },
  );
}
