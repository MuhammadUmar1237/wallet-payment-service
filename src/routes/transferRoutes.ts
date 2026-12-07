import { Router } from "express";
import { Pool } from "pg";
import { asyncHandler } from "../middleware/asyncHandler";
import { transferSchema } from "../schemas/validation";
import { transferFunds } from "../services/transferService";

export function createTransferRouter(pool?: Pool): Router {
  const router = Router();

  router.post(
    "/transfers",
    asyncHandler(async (req, res) => {
      const parsed = transferSchema.parse(req.body);
      const idempotencyKey = req.header("idempotency-key");

      const outcome = await transferFunds(
        {
          senderId: parsed.sender_id,
          receiverId: parsed.receiver_id,
          amount: parsed.amount,
          currency: parsed.currency,
          idempotencyKey,
        },
        pool
      );

      res.status(outcome.statusCode).json(outcome.body);
    })
  );

  return router;
}
