import crypto from "node:crypto";
import { Pool, PoolClient } from "pg";
import { Currency } from "../config";
import { getPool, systemClearingUserId, withTransaction } from "../db/pool";
import { ConflictError, NotFoundError } from "../errors";
import { getWalletBalance, recordDoubleEntry } from "./ledgerService";

export interface WalletRow {
  id: string;
  user_id: string;
  currency: Currency;
  is_system: boolean;
  created_at: Date;
}

export async function getUserWalletRow(
  client: PoolClient | Pool,
  userId: string
): Promise<WalletRow> {
  const result = await client.query<WalletRow>(
    `
    SELECT id, user_id, currency, is_system, created_at
    FROM wallets
    WHERE user_id = $1 AND is_system = FALSE
    `,
    [userId]
  );

  const wallet = result.rows[0];
  if (!wallet) {
    throw new NotFoundError("WALLET_NOT_FOUND", `Wallet for user '${userId}' was not found.`);
  }
  return wallet;
}

export async function getSystemWalletRow(
  client: PoolClient,
  currency: Currency
): Promise<WalletRow> {
  const sysUserId = systemClearingUserId(currency);
  const result = await client.query<WalletRow>(
    `
    SELECT id, user_id, currency, is_system, created_at
    FROM wallets
    WHERE user_id = $1 AND is_system = TRUE
    `,
    [sysUserId]
  );

  const wallet = result.rows[0];
  if (!wallet) {
    throw new NotFoundError(
      "SYSTEM_WALLET_NOT_FOUND",
      `System clearing wallet for '${currency}' was not found.`
    );
  }
  return wallet;
}

export async function createWallet(
  params: { userId: string; currency: Currency; initialBalance?: number },
  pool: Pool = getPool()
) {
  const { userId, currency, initialBalance = 0 } = params;

  return withTransaction(async (client) => {
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM wallets WHERE user_id = $1`,
      [userId]
    );
    if (existing.rows.length > 0) {
      throw new ConflictError(
        "WALLET_ALREADY_EXISTS",
        `Wallet for user '${userId}' already exists.`
      );
    }

    const walletId = crypto.randomUUID();
    const insertResult = await client.query<WalletRow>(
      `
      INSERT INTO wallets (id, user_id, currency, is_system)
      VALUES ($1, $2, $3, FALSE)
      RETURNING id, user_id, currency, is_system, created_at
      `,
      [walletId, userId, currency]
    );
    const wallet = insertResult.rows[0]!;

    if (initialBalance > 0) {
      const systemWallet = await getSystemWalletRow(client, currency);
      await recordDoubleEntry(client, {
        txType: "SEED",
        reference: `seed:${walletId}`,
        currency,
        description: `Initial wallet funding for ${userId}`,
        debitWalletId: systemWallet.id,
        creditWalletId: walletId,
        amount: initialBalance,
      });
    }

    const balance = await getWalletBalance(client, walletId);

    return {
      id: wallet.id,
      user_id: wallet.user_id,
      currency: wallet.currency,
      balance,
      created_at: wallet.created_at.toISOString(),
    };
  }, pool);
}

export async function getWallet(userId: string, pool: Pool = getPool()) {
  const wallet = await getUserWalletRow(pool, userId);
  const balance = await getWalletBalance(pool, wallet.id);

  return {
    id: wallet.id,
    user_id: wallet.user_id,
    currency: wallet.currency,
    balance,
    created_at: wallet.created_at.toISOString(),
  };
}

export async function getWalletLedger(userId: string, pool: Pool = getPool()) {
  const wallet = await getUserWalletRow(pool, userId);
  const result = await pool.query<{
    id: string;
    transaction_id: string;
    tx_type: string;
    reference: string;
    wallet_id: string;
    entry_type: "DEBIT" | "CREDIT";
    amount: number;
    currency: Currency;
    description: string;
    created_at: Date;
  }>(
    `
    SELECT
      le.id,
      le.transaction_id,
      lt.tx_type,
      lt.reference,
      le.wallet_id,
      le.entry_type,
      le.amount,
      le.currency,
      lt.description,
      le.created_at
    FROM ledger_entries le
    JOIN ledger_transactions lt ON lt.id = le.transaction_id
    WHERE le.wallet_id = $1
    ORDER BY le.seq ASC
    `,
    [wallet.id]
  );

  return result.rows.map((row) => ({
    id: row.id,
    transaction_id: row.transaction_id,
    tx_type: row.tx_type,
    reference: row.reference,
    wallet_id: row.wallet_id,
    entry_type: row.entry_type,
    amount: Number(row.amount),
    currency: row.currency,
    description: row.description,
    created_at: row.created_at.toISOString(),
  }));
}
