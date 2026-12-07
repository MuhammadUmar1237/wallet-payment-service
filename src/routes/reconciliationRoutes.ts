import { Router } from "express";
import { Pool } from "pg";
import { asyncHandler } from "../middleware/asyncHandler";
import { providerReportSchema } from "../schemas/validation";
import {
  loadProviderReport,
  reconcilePayments,
} from "../services/reconciliationService";

export function createReconciliationRouter(pool?: Pool): Router {
  const router = Router();

  router.post(
    "/reconciliation",
    asyncHandler(async (req, res) => {
      const hasBody =
        req.body &&
        typeof req.body === "object" &&
        Object.keys(req.body as Record<string, unknown>).length > 0;

      const report = hasBody
        ? providerReportSchema.parse(req.body)
        : loadProviderReport();

      const result = await reconcilePayments(report, pool);
      res.status(200).json(result);
    })
  );

  return router;
}
