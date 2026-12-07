import { Router } from "express";
import { Pool } from "pg";
import { asyncHandler } from "../middleware/asyncHandler";
import { createTopupSchema } from "../schemas/validation";
import { createTopup } from "../services/topupService";

export function createTopupRouter(pool?: Pool): Router {
  const router = Router();

  router.post(
    "/topups",
    asyncHandler(async (req, res) => {
      const parsed = createTopupSchema.parse(req.body);
      const topup = await createTopup(
        {
          userId: parsed.user_id,
          amount: parsed.amount,
          currency: parsed.currency,
        },
        pool
      );
      res.status(201).json(topup);
    })
  );

  return router;
}
