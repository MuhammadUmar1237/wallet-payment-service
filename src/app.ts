import express, { Express } from "express";
import { Pool } from "pg";
import { getPool } from "./db/pool";
import { errorHandler } from "./middleware/errorHandler";
import { createReconciliationRouter } from "./routes/reconciliationRoutes";
import { createTopupRouter } from "./routes/topupRoutes";
import { createTransferRouter } from "./routes/transferRoutes";
import { createWalletRouter } from "./routes/walletRoutes";
import { createWebhookRouter, RawBodyRequest } from "./routes/webhookRoutes";

export function createApp(pool: Pool = getPool()): Express {
  const app = express();

  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    })
  );

  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  app.use(createWalletRouter(pool));
  app.use(createTransferRouter(pool));
  app.use(createTopupRouter(pool));
  app.use(createWebhookRouter(pool));
  app.use(createReconciliationRouter(pool));

  app.use(errorHandler);

  return app;
}
