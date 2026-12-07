import { Router } from "express";
import { Pool } from "pg";
import { asyncHandler } from "../middleware/asyncHandler";
import { createWalletSchema } from "../schemas/validation";
import { verifyLedgerIntegrity } from "../services/ledgerService";
import { createWallet, getWallet, getWalletLedger } from "../services/walletService";

export function createWalletRouter(pool?: Pool): Router {
  const router = Router();

  router.post(
    "/wallets",
    asyncHandler(async (req, res) => {
      const parsed = createWalletSchema.parse(req.body);
      const wallet = await createWallet(
        {
          userId: parsed.user_id,
          currency: parsed.currency,
          initialBalance: parsed.initial_balance,
        },
        pool
      );
      res.status(201).json(wallet);
    })
  );

  router.get(
    "/wallets/:userId",
    asyncHandler(async (req, res) => {
      const userId = req.params.userId ?? "";
      const wallet = await getWallet(userId, pool);
      res.status(200).json(wallet);
    })
  );

  router.get(
    "/wallets/:userId/ledger",
    asyncHandler(async (req, res) => {
      const userId = req.params.userId ?? "";
      const entries = await getWalletLedger(userId, pool);
      res.status(200).json({ user_id: userId, entries });
    })
  );

  router.get(
    "/ledger/verify",
    asyncHandler(async (_req, res) => {
      const integrity = await verifyLedgerIntegrity(pool);
      res.status(200).json(integrity);
    })
  );

  return router;
}
