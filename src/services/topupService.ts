import crypto from "node:crypto";
import { Pool, PoolClient } from "pg";
import { config, Currency } from "../config";
import { getPool, withTransaction } from "../db/pool";
import { UnauthorizedError, ValidationError } from "../errors";
import { ProviderWebhookInput, providerWebhookSchema } from "../schemas/validation";
import { recordDoubleEntry } from "./ledgerService";
import { getSystemWalletRow, getUserWalletRow } from "./walletService";

export type TopupStatus =
  | "PENDING"
  | "SUCCEEDED"
  | "PARTIALLY_REFUNDED"
  | "REFUNDED"
  | "REFUND_PENDING_SETTLEMENT";

interface TopupRow {
  id: string;
  user_id: string;
  wallet_id: string;
  amount: number;
  currency: Currency;
  provider_reference: string;
  status: TopupStatus;
  payment_succeeded: boolean;
  credited_amount: number;
  refunded_amount: number;
  pending_refund_amount: number;
  created_at: Date;
  updated_at: Date;
}

export async function createTopup(
  params: { userId: string; amount: number; currency: Currency },
  pool: Pool = getPool()
) {
  const { userId, amount, currency } = params;

  return withTransaction(async (client) => {
    const wallet = await getUserWalletRow(client, userId);
    if (wallet.currency !== currency) {
      throw new ValidationError(
        "CURRENCY_MISMATCH",
        `User wallet currency '${wallet.currency}' does not match top-up currency '${currency}'.`
      );
    }

    const topupId = crypto.randomUUID();
    const providerReference = `prov_ref_${crypto.randomUUID().replace(/-/g, "")}`;

    const result = await client.query<TopupRow>(
      `
      INSERT INTO topups (
        id, user_id, wallet_id, amount, currency, provider_reference, status
      )
      VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
      RETURNING *
      `,
      [topupId, userId, wallet.id, amount, currency, providerReference]
    );

    const row = result.rows[0]!;
    return {
      id: row.id,
      user_id: row.user_id,
      wallet_id: row.wallet_id,
      amount: Number(row.amount),
      currency: row.currency,
      provider_reference: row.provider_reference,
      status: row.status,
      credited_amount: Number(row.credited_amount),
      refunded_amount: Number(row.refunded_amount),
      pending_refund_amount: Number(row.pending_refund_amount),
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    };
  }, pool);
}

export function computeWebhookSignature(
  rawBody: Buffer,
  secret: string = config.webhookSecret
): string {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string = config.webhookSecret
): void {
  if (!signatureHeader || !signatureHeader.trim()) {
    throw new UnauthorizedError("MISSING_SIGNATURE", "Missing X-Provider-Signature header.");
  }

  let provided = signatureHeader.trim();
  if (provided.toLowerCase().startsWith("sha256=")) {
    provided = provided.slice(7).trim();
  }

  const expected = computeWebhookSignature(rawBody, secret);
  const providedBuf = Buffer.from(provided.toLowerCase(), "utf-8");
  const expectedBuf = Buffer.from(expected.toLowerCase(), "utf-8");

  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw new UnauthorizedError("INVALID_SIGNATURE", "Invalid HMAC-SHA256 webhook signature.");
  }
}

function deriveSettledStatus(totalAmount: number, refundedAmount: number): TopupStatus {
  if (refundedAmount <= 0) {
    return "SUCCEEDED";
  }
  if (refundedAmount < totalAmount) {
    return "PARTIALLY_REFUNDED";
  }
  return "REFUNDED";
}

async function handlePaymentSucceeded(
  client: PoolClient,
  topup: TopupRow,
  payload: ProviderWebhookInput
): Promise<string> {
  if (topup.payment_succeeded) {
    return "ignored_already_credited";
  }

  const topupAmount = Number(topup.amount);
  if (payload.amount !== topupAmount) {
    return "ignored_amount_mismatch";
  }

  const systemWallet = await getSystemWalletRow(client, topup.currency);

  // Credit user wallet exactly once for the successful top-up.
  await recordDoubleEntry(client, {
    txType: "TOPUP",
    reference: `topup:${topup.provider_reference}`,
    currency: topup.currency,
    description: `Provider top-up ${topup.provider_reference} for ${topup.user_id}`,
    debitWalletId: systemWallet.id,
    creditWalletId: topup.wallet_id,
    amount: topupAmount,
  });

  let pendingRefund = Number(topup.pending_refund_amount);
  let refundedAmount = Number(topup.refunded_amount);

  // Settle any out-of-order refunds that arrived before payment.succeeded.
  if (pendingRefund > 0) {
    await recordDoubleEntry(client, {
      txType: "REFUND",
      reference: `refund_settle:${topup.provider_reference}:${payload.event_id}`,
      currency: topup.currency,
      description: `Settled out-of-order refund for ${topup.provider_reference}`,
      debitWalletId: topup.wallet_id,
      creditWalletId: systemWallet.id,
      amount: pendingRefund,
    });
    refundedAmount += pendingRefund;
    pendingRefund = 0;
  }

  const nextStatus = deriveSettledStatus(topupAmount, refundedAmount);

  await client.query(
    `
    UPDATE topups
    SET status = $1,
        payment_succeeded = TRUE,
        credited_amount = $2,
        refunded_amount = $3,
        pending_refund_amount = $4,
        updated_at = NOW()
    WHERE id = $5
    `,
    [nextStatus, topupAmount, refundedAmount, pendingRefund, topup.id]
  );

  return "processed";
}

async function handlePaymentRefunded(
  client: PoolClient,
  topup: TopupRow,
  payload: ProviderWebhookInput
): Promise<string> {
  const topupAmount = Number(topup.amount);
  const alreadyRefunded = Number(topup.refunded_amount);
  const pendingRefund = Number(topup.pending_refund_amount);

  if (alreadyRefunded + pendingRefund + payload.amount > topupAmount) {
    return "ignored_refund_exceeds_topup";
  }

  if (!topup.payment_succeeded) {
    // Out-of-order event: defer ledger debit until payment.succeeded is processed.
    await client.query(
      `
      UPDATE topups
      SET status = 'REFUND_PENDING_SETTLEMENT',
          pending_refund_amount = $1,
          updated_at = NOW()
      WHERE id = $2
      `,
      [pendingRefund + payload.amount, topup.id]
    );
    return "recorded_pending_settlement";
  }

  const systemWallet = await getSystemWalletRow(client, topup.currency);

  // Provider-initiated refund debits the user wallet even if funds were already spent
  // (recovery deficit prevents outgoing transfers until topped up; documented in README).
  await recordDoubleEntry(client, {
    txType: "REFUND",
    reference: `refund:${topup.provider_reference}:${payload.event_id}`,
    currency: topup.currency,
    description: `Provider refund for ${topup.provider_reference}`,
    debitWalletId: topup.wallet_id,
    creditWalletId: systemWallet.id,
    amount: payload.amount,
  });

  const newRefunded = alreadyRefunded + payload.amount;
  const nextStatus = deriveSettledStatus(topupAmount, newRefunded);

  await client.query(
    `
    UPDATE topups
    SET status = $1,
        refunded_amount = $2,
        updated_at = NOW()
    WHERE id = $3
    `,
    [nextStatus, newRefunded, topup.id]
  );

  return "processed";
}

async function recordWebhookEvent(
  client: PoolClient,
  payload: ProviderWebhookInput,
  processingStatus: string
): Promise<void> {
  await client.query(
    `
    INSERT INTO webhook_events (
      id, event_id, event_type, provider_reference, payload, processing_status
    )
    VALUES ($1, $2, $3, $4, $5::jsonb, $6)
    `,
    [
      crypto.randomUUID(),
      payload.event_id,
      payload.event_type,
      payload.provider_reference,
      JSON.stringify(payload),
      processingStatus,
    ]
  );
}

export async function processProviderWebhook(
  params: {
    rawBody: Buffer;
    signatureHeader: string | undefined;
    webhookSecret?: string;
  },
  pool: Pool = getPool()
) {
  verifyWebhookSignature(params.rawBody, params.signatureHeader, params.webhookSecret);

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(params.rawBody.toString("utf-8"));
  } catch {
    throw new ValidationError("INVALID_WEBHOOK_PAYLOAD", "Webhook body must be valid JSON.");
  }

  const validation = providerWebhookSchema.safeParse(parsedJson);
  if (!validation.success) {
    throw new ValidationError(
      "INVALID_WEBHOOK_PAYLOAD",
      validation.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
    );
  }
  const payload = validation.data;

  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      payload.provider_reference,
    ]);

    const existingEvent = await client.query<{ id: string }>(
      `SELECT id FROM webhook_events WHERE event_id = $1`,
      [payload.event_id]
    );
    if (existingEvent.rows.length > 0) {
      return {
        status: "ignored",
        reason: "duplicate_event",
        event_id: payload.event_id,
      };
    }

    const topupResult = await client.query<TopupRow>(
      `
      SELECT *
      FROM topups
      WHERE provider_reference = $1
      FOR UPDATE
      `,
      [payload.provider_reference]
    );
    const topup = topupResult.rows[0];

    if (!topup) {
      await recordWebhookEvent(client, payload, "ignored_unknown_reference");
      return {
        status: "ignored",
        reason: "unknown_provider_reference",
        event_id: payload.event_id,
      };
    }

    if (topup.currency !== payload.currency) {
      await recordWebhookEvent(client, payload, "ignored_currency_mismatch");
      return {
        status: "ignored",
        reason: "currency_mismatch",
        event_id: payload.event_id,
      };
    }

    const outcome =
      payload.event_type === "payment.succeeded"
        ? await handlePaymentSucceeded(client, topup, payload)
        : await handlePaymentRefunded(client, topup, payload);

    await recordWebhookEvent(client, payload, outcome);

    return {
      status: outcome.startsWith("ignored") ? "ignored" : "accepted",
      outcome,
      event_id: payload.event_id,
      provider_reference: payload.provider_reference,
    };
  }, pool);
}
