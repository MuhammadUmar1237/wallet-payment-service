import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Pool, PoolClient, types } from "pg";
import { config, Currency, SUPPORTED_CURRENCIES } from "../config";

// Parse PostgreSQL BIGINT (OID 20) as safe JavaScript integer numbers.
types.setTypeParser(20, (value: string) => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`BIGINT value '${value}' exceeds JS safe integer range.`);
  }
  return parsed;
});

const SYSTEM_CLEARING_PREFIX = "__SYSTEM_CLEARING_";

export function systemClearingUserId(currency: Currency): string {
  return `${SYSTEM_CLEARING_PREFIX}${currency}__`;
}

let poolInstance: Pool | null = null;

export function getPool(connectionString?: string): Pool {
  if (!poolInstance) {
    poolInstance = new Pool({
      connectionString: connectionString ?? config.databaseUrl,
      max: 20,
    });
  }
  return poolInstance;
}

export async function closePool(): Promise<void> {
  if (poolInstance) {
    await poolInstance.end();
    poolInstance = null;
  }
}

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  pool: Pool = getPool()
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function seedSystemWallets(client: PoolClient): Promise<void> {
  for (const currency of SUPPORTED_CURRENCIES) {
    const sysUserId = systemClearingUserId(currency);
    await client.query(
      `
      INSERT INTO wallets (id, user_id, currency, is_system)
      VALUES ($1, $2, $3, TRUE)
      ON CONFLICT (user_id) DO NOTHING
      `,
      [crypto.randomUUID(), sysUserId, currency]
    );
  }
}

export async function initDb(pool: Pool = getPool()): Promise<void> {
  const fromModule = path.resolve(__dirname, "..", "..", "sql", "schema.sql");
  const fromCwd = path.resolve(process.cwd(), "sql", "schema.sql");
  const schemaPath = fs.existsSync(fromModule) ? fromModule : fromCwd;
  const schemaSql = fs.readFileSync(schemaPath, "utf-8");

  await withTransaction(async (client) => {
    await client.query(schemaSql);
    await seedSystemWallets(client);
  }, pool);
}

export async function resetDb(pool: Pool = getPool()): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(`
      TRUNCATE TABLE
        webhook_events,
        topups,
        idempotency_keys,
        ledger_entries,
        ledger_transactions,
        wallets
      RESTART IDENTITY CASCADE
    `);
    await seedSystemWallets(client);
  }, pool);
}
