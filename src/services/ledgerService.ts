import crypto from "node:crypto";
import { Pool, PoolClient } from "pg";
import { Currency } from "../config";
import { getPool } from "../db/pool";
import { ValidationError } from "../errors";

export type LedgerTxType = "SEED" | "TRANSFER" | "TOPUP" | "REFUND";

export interface DoubleEntryParams {
  txType: LedgerTxType;
  reference: string;
  currency: Currency;
  description: string;
  debitWalletId: string;
  creditWalletId: string;
  amount: number;
}

export interface DoubleEntryResult {
  transactionId: string;
  createdAt: string;
}

export async function getWalletBalance(
  client: PoolClient | Pool,
  walletId: string
): Promise<number> {
  const result = await client.query<{ balance: number }>(
    `
    SELECT
      COALESCE(SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE 0 END), 0) -
      COALESCE(SUM(CASE WHEN entry_type = 'DEBIT'  THEN amount ELSE 0 END), 0) AS balance
    FROM ledger_entries
    WHERE wallet_id = $1
    `,
    [walletId]
  );

  return Number(result.rows[0]?.balance ?? 0);
}

export async function recordDoubleEntry(
  client: PoolClient,
  params: DoubleEntryParams
): Promise<DoubleEntryResult> {
  const { txType, reference, currency, description, debitWalletId, creditWalletId, amount } =
    params;

  if (!Number.isInteger(amount) || amount <= 0) {
    throw new ValidationError("INVALID_AMOUNT", "Amount must be a positive whole integer.");
  }
  if (debitWalletId === creditWalletId) {
    throw new ValidationError("INVALID_LEDGER_ENTRY", "Debit and credit wallets must differ.");
  }

  const transactionId = crypto.randomUUID();
  const txResult = await client.query<{ created_at: Date }>(
    `
    INSERT INTO ledger_transactions (id, tx_type, reference, currency, description)
    VALUES ($1, $2, $3, $4, $5)
    RETURNING created_at
    `,
    [transactionId, txType, reference, currency, description]
  );

  const createdAt = txResult.rows[0]!.created_at.toISOString();

  await client.query(
    `
    INSERT INTO ledger_entries (id, transaction_id, wallet_id, entry_type, amount, currency)
    VALUES
      ($1, $3, $4, 'DEBIT',  $6, $7),
      ($2, $3, $5, 'CREDIT', $6, $7)
    `,
    [
      crypto.randomUUID(),
      crypto.randomUUID(),
      transactionId,
      debitWalletId,
      creditWalletId,
      amount,
      currency,
    ]
  );

  return { transactionId, createdAt };
}

export async function verifyLedgerIntegrity(pool: Pool = getPool()) {
  const currencyResult = await pool.query<{
    currency: Currency;
    total_debits: number;
    total_credits: number;
  }>(
    `
    SELECT
      currency,
      COALESCE(SUM(CASE WHEN entry_type = 'DEBIT'  THEN amount ELSE 0 END), 0) AS total_debits,
      COALESCE(SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE 0 END), 0) AS total_credits
    FROM ledger_entries
    GROUP BY currency
    ORDER BY currency ASC
    `
  );

  const unbalancedResult = await pool.query<{ transaction_id: string }>(
    `
    SELECT transaction_id
    FROM ledger_entries
    GROUP BY transaction_id
    HAVING
      COALESCE(SUM(CASE WHEN entry_type = 'DEBIT'  THEN amount ELSE 0 END), 0) !=
      COALESCE(SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE 0 END), 0)
    `
  );

  const totalsByCurrency: Record<
    string,
    { total_debits: number; total_credits: number; balanced: boolean }
  > = {};

  for (const row of currencyResult.rows) {
    const totalDebits = Number(row.total_debits);
    const totalCredits = Number(row.total_credits);
    totalsByCurrency[row.currency] = {
      total_debits: totalDebits,
      total_credits: totalCredits,
      balanced: totalDebits === totalCredits,
    };
  }

  const unbalancedTransactions = unbalancedResult.rows.map((r) => r.transaction_id);
  const balanced =
    unbalancedTransactions.length === 0 &&
    Object.values(totalsByCurrency).every((item) => item.balanced);

  return {
    balanced,
    totals_by_currency: totalsByCurrency,
    unbalanced_transactions: unbalancedTransactions,
  };
}
