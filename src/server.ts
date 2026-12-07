import { createApp } from "./app";
import { config } from "./config";
import { closePool, initDb } from "./db/pool";

async function start(): Promise<void> {
  await initDb();
  const app = createApp();

  const server = app.listen(config.port, () => {
    console.log(`Wallet & Payment System listening on port ${config.port}`);
  });

  const shutdown = async () => {
    server.close(async () => {
      await closePool();
      process.exit(0);
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

start().catch((error) => {
  console.error("Failed to start server:", error);
  process.exit(1);
});
