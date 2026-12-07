import crypto from "node:crypto";
import { Pool, PoolClient } from "pg";
import { Currency } from "../config";
import { getPool, withTransaction } from "../db/pool";
import { AppError, ConflictError, NotFoundError, ValidationError } from "../errors";
import { getWalletBalance, recordDoubleEntry } from "./ledgerService";
import { WalletRow } from "./walletService";

export interface TransferParams {
  senderId: string;
  receiverId: string;
  amount: number;
  currency: Currency;
  idempotencyKey?: string;
}

export interface TransferOutcome {
  statusCode: number;
  body: Record<string, unknown>;
}

function computeRequestHash(params: Omit<TransferParams, "idempotencyKey">): string {
  const canonical = JSON.stringify({
    amount: params.amount,
    currency: params.currency,
    receiver_id: params.receiverId,
    sender_id: params.senderId,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

async function lockWalletsForTransfer(
  client: PoolClient,
  senderId: string,
  receiverId: string
): Promise<{ senderWallet: WalletRow; receiverWallet: WalletRow }> {
  // Lock both wallet rows in deterministic id order to prevent deadlocks on opposing transfers.
  const result = await client.query<WalletRow>(
    `
    SELECT id, user_id, currency, is_system, created_at
    FROM wallets
    WHERE user_id IN ($1, $2) AND is_system = FALSE
    ORDER BY id ASC
    FOR UPDATE
    `,
    [senderId, receiverId]
  );

  const senderWallet = result.rows.find((row) => row.user_id === senderId);
  const receiverWallet = result.rows.find((row) => row.user_id === receiverId);

  if (!senderWallet) {
    throw new NotFoundError("WALLET_NOT_FOUND", `Wallet for user '${senderId}' was not found.`);
  }
  if (!receiverWallet) {
    throw new NotFoundError("WALLET_NOT_FOUND", `Wallet for user '${receiverId}' was not found.`);
  }

  return { senderWallet, receiverWallet };
}

async function executeTransferInTx(
  client: PoolClient,
  params: Omit<TransferParams, "idempotencyKey">
): Promise<Record<string, unknown>> {
  const { senderId, receiverId, amount, currency } = params;

  if (senderId === receiverId) {
    throw new ValidationError("SELF_TRANSFER", "Sender and receiver must be different users.");
  }

  const { senderWallet, receiverWallet } = await lockWalletsForTransfer(
    client,
    senderId,
    receiverId
  );

  if (senderWallet.currency !== currency) {
    throw new ValidationError(
      "CURRENCY_MISMATCH",
      `Sender wallet currency '${senderWallet.currency}' does not match transfer currency '${currency}'.`
    );
  }
  if (receiverWallet.currency !== currency) {
    throw new ValidationError(
      "CURRENCY_MISMATCH",
      `Receiver wallet currency '${receiverWallet.currency}' does not match transfer currency '${currency}'.`
    );
  }
  if (senderWallet.currency !== receiverWallet.currency) {
    throw new ValidationError(
      "CURRENCY_MISMATCH",
      "Sender and receiver wallets must have the same currency."
    );
  }

  const senderBalance = await getWalletBalance(client, senderWallet.id);
  if (senderBalance < amount) {
    throw new ValidationError(
      "INSUFFICIENT_BALANCE",
      `Insufficient balance: available ${senderBalance}, required ${amount}.`
    );
  }

  const reference = `trf_${crypto.randomUUID().replace(/-/g, "")}`;
  const { transactionId, createdAt } = await recordDoubleEntry(client, {
    txType: "TRANSFER",
    reference,
    currency,
    description: `Transfer from ${senderId} to ${receiverId}`,
    debitWalletId: senderWallet.id,
    creditWalletId: receiverWallet.id,
    amount,
  });

  const [newSenderBalance, newReceiverBalance] = await Promise.all([
    getWalletBalance(client, senderWallet.id),
    getWalletBalance(client, receiverWallet.id),
  ]);

  return {
    transaction_id: transactionId,
    reference,
    sender_id: senderId,
    receiver_id: receiverId,
    amount,
    currency,
    sender_balance: newSenderBalance,
    receiver_balance: newReceiverBalance,
    created_at: createdAt,
  };
}

export async function transferFunds(
  params: TransferParams,
  pool: Pool = getPool()
): Promise<TransferOutcome> {
  const { idempotencyKey, ...payload } = params;

  if (idempotencyKey !== undefined && idempotencyKey.trim().length === 0) {
    throw new ValidationError(
      "INVALID_IDEMPOTENCY_KEY",
      "Idempotency-Key header cannot be empty."
    );
  }

  const requestHash = computeRequestHash(payload);

  return withTransaction(async (client) => {
    if (idempotencyKey !== undefined) {
      // Serialize concurrent requests sharing the same Idempotency-Key.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [idempotencyKey]);

      const existing = await client.query<{
        request_hash: string;
        status_code: number;
        response_body: Record<string, unknown>;
      }>(
        `
        SELECT request_hash, status_code, response_body
        FROM idempotency_keys
        WHERE idempotency_key = $1
        `,
        [idempotencyKey]
      );

      const saved = existing.rows[0];
      if (saved) {
        if (saved.request_hash !== requestHash) {
          throw new ConflictError(
            "IDEMPOTENCY_KEY_CONFLICT",
            "Idempotency-Key was already used with a different transfer request."
          );
        }
        return {
          statusCode: saved.status_code,
          body: saved.response_body,
        };
      }
    }

    let statusCode: number;
    let body: Record<string, unknown>;

    try {
      body = await executeTransferInTx(client, payload);
      statusCode = 201;
    } catch (error) {
      if (error instanceof AppError && idempotencyKey !== undefined) {
        statusCode = error.statusCode;
        body = {
          error: {
            code: error.code,
            message: error.message,
          },
        };
      } else {
        throw error;
      }
    }

    if (idempotencyKey !== undefined) {
      await client.query(
        `
        INSERT INTO idempotency_keys (
          idempotency_key, endpoint, request_hash, status_code, response_body
        )
        VALUES ($1, $2, $3, $4, $5::jsonb)
        `,
        [idempotencyKey, "POST /transfers", requestHash, statusCode, JSON.stringify(body)]
      );
    }

    return { statusCode, body };
  }, pool);
}
