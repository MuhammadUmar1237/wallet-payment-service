import { Request, Router } from "express";
import { Pool } from "pg";
import { asyncHandler } from "../middleware/asyncHandler";
import { processProviderWebhook } from "../services/topupService";

export interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

export function createWebhookRouter(pool?: Pool): Router {
  const router = Router();

  router.post(
    "/webhooks/provider",
    asyncHandler(async (req: RawBodyRequest, res) => {
      const rawBody =
        req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), "utf-8");
      const signatureHeader = req.header("x-provider-signature");

      const result = await processProviderWebhook(
        {
          rawBody,
          signatureHeader,
        },
        pool
      );

      res.status(200).json(result);
    })
  );

  return router;
}
