import crypto from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { closePool, getPool, initDb, resetDb } from "../src/db/pool";

const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? config.databaseUrl;
const pool = getPool(testDatabaseUrl);
const app = createApp(pool);

function signWebhookBody(payload: Record<string, unknown>, secret = config.webhookSecret): {
  rawBody: string;
  signature: string;
} {
  const rawBody = JSON.stringify(payload);
  const signature = crypto
    .createHmac("sha256", secret)
    .update(rawBody, "utf-8")
    .digest("hex");
  return { rawBody, signature };
}

describe("Wallet & Payment System", () => {
  beforeAll(async () => {
    await initDb(pool);
  });

  beforeEach(async () => {
    await resetDb(pool);
  });

  afterAll(async () => {
    await closePool();
  });

  it("1. Idempotency Test: replays first response on duplicate request and returns 409 on payload mismatch", async () => {
    await request(app)
      .post("/wallets")
      .send({ user_id: "user_a", currency: "USD", initial_balance: 10000 })
      .expect(201);

    await request(app)
      .post("/wallets")
      .send({ user_id: "user_b", currency: "USD", initial_balance: 5000 })
      .expect(201);

    const idempotencyKey = "idem-transfer-001";
    const transferPayload = {
      sender_id: "user_a",
      receiver_id: "user_b",
      amount: 3000,
      currency: "USD",
    };

    const firstRes = await request(app)
      .post("/transfers")
      .set("Idempotency-Key", idempotencyKey)
      .send(transferPayload)
      .expect(201);

    const secondRes = await request(app)
      .post("/transfers")
      .set("Idempotency-Key", idempotencyKey)
      .send(transferPayload)
      .expect(201);

    expect(secondRes.body).toEqual(firstRes.body);

    // Different request payload with the same Idempotency-Key must return 409 Conflict.
    const conflictRes = await request(app)
      .post("/transfers")
      .set("Idempotency-Key", idempotencyKey)
      .send({
        sender_id: "user_a",
        receiver_id: "user_b",
        amount: 4000,
        currency: "USD",
      })
      .expect(409);

    expect(conflictRes.body.error.code).toBe("IDEMPOTENCY_KEY_CONFLICT");

    const walletARes = await request(app).get("/wallets/user_a").expect(200);
    const walletBRes = await request(app).get("/wallets/user_b").expect(200);

    // Balance must reflect only ONE $30 (3000 cents) transfer.
    expect(walletARes.body.balance).toBe(7000);
    expect(walletBRes.body.balance).toBe(8000);

    const integrityRes = await request(app).get("/ledger/verify").expect(200);
    expect(integrityRes.body.balanced).toBe(true);
  });

  it("2. Concurrent Transfer Test: prevents negative balance when two $80 transfers hit a $100 wallet simultaneously", async () => {
    await request(app)
      .post("/wallets")
      .send({ user_id: "alice", currency: "USD", initial_balance: 10000 })
      .expect(201);

    await request(app)
      .post("/wallets")
      .send({ user_id: "bob", currency: "USD", initial_balance: 0 })
      .expect(201);

    const [res1, res2] = await Promise.all([
      request(app)
        .post("/transfers")
        .set("Idempotency-Key", "concurrent-1")
        .send({ sender_id: "alice", receiver_id: "bob", amount: 8000, currency: "USD" }),
      request(app)
        .post("/transfers")
        .set("Idempotency-Key", "concurrent-2")
        .send({ sender_id: "alice", receiver_id: "bob", amount: 8000, currency: "USD" }),
    ]);

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 400]);

    const failedRes = res1.status === 400 ? res1 : res2;
    expect(failedRes.body.error.code).toBe("INSUFFICIENT_BALANCE");

    const aliceWallet = await request(app).get("/wallets/alice").expect(200);
    const bobWallet = await request(app).get("/wallets/bob").expect(200);

    expect(aliceWallet.body.balance).toBe(2000);
    expect(bobWallet.body.balance).toBe(8000);

    const integrityRes = await request(app).get("/ledger/verify").expect(200);
    expect(integrityRes.body.balanced).toBe(true);
  });

  it("3. Out-of-Order Webhook Test: handles refund before payment.succeeded accurately for full and partial refunds", async () => {
    await request(app)
      .post("/wallets")
      .send({ user_id: "topup_user", currency: "USD", initial_balance: 0 })
      .expect(201);

    // Case A: Full refund ($100) arrives BEFORE payment.succeeded ($100)
    const fullTopupRes = await request(app)
      .post("/topups")
      .send({ user_id: "topup_user", amount: 10000, currency: "USD" })
      .expect(201);

    const fullRef = fullTopupRes.body.provider_reference as string;

    const fullRefundWebhook = signWebhookBody({
      event_id: "evt_full_refund_first",
      event_type: "payment.refunded",
      provider_reference: fullRef,
      amount: 10000,
      currency: "USD",
    });

    await request(app)
      .post("/webhooks/provider")
      .set("Content-Type", "application/json")
      .set("X-Provider-Signature", fullRefundWebhook.signature)
      .send(fullRefundWebhook.rawBody)
      .expect(200);

    const fullSuccessWebhook = signWebhookBody({
      event_id: "evt_full_success_second",
      event_type: "payment.succeeded",
      provider_reference: fullRef,
      amount: 10000,
      currency: "USD",
    });

    await request(app)
      .post("/webhooks/provider")
      .set("Content-Type", "application/json")
      .set("X-Provider-Signature", fullSuccessWebhook.signature)
      .send(fullSuccessWebhook.rawBody)
      .expect(200);

    // Duplicate success event (same event_id AND different event_id) must never double credit.
    const dupEventRes = await request(app)
      .post("/webhooks/provider")
      .set("Content-Type", "application/json")
      .set("X-Provider-Signature", fullSuccessWebhook.signature)
      .send(fullSuccessWebhook.rawBody)
      .expect(200);
    expect(dupEventRes.body.status).toBe("ignored");

    const afterFullWallet = await request(app).get("/wallets/topup_user").expect(200);
    expect(afterFullWallet.body.balance).toBe(0);

    // Case B: Partial refund ($30) arrives BEFORE payment.succeeded ($100)
    const partialTopupRes = await request(app)
      .post("/topups")
      .send({ user_id: "topup_user", amount: 10000, currency: "USD" })
      .expect(201);

    const partialRef = partialTopupRes.body.provider_reference as string;

    const partialRefundWebhook = signWebhookBody({
      event_id: "evt_partial_refund_first",
      event_type: "payment.refunded",
      provider_reference: partialRef,
      amount: 3000,
      currency: "USD",
    });

    await request(app)
      .post("/webhooks/provider")
      .set("Content-Type", "application/json")
      .set("X-Provider-Signature", partialRefundWebhook.signature)
      .send(partialRefundWebhook.rawBody)
      .expect(200);

    const partialSuccessWebhook = signWebhookBody({
      event_id: "evt_partial_success_second",
      event_type: "payment.succeeded",
      provider_reference: partialRef,
      amount: 10000,
      currency: "USD",
    });

    await request(app)
      .post("/webhooks/provider")
      .set("Content-Type", "application/json")
      .set("X-Provider-Signature", partialSuccessWebhook.signature)
      .send(partialSuccessWebhook.rawBody)
      .expect(200);

    const afterPartialWallet = await request(app).get("/wallets/topup_user").expect(200);
    expect(afterPartialWallet.body.balance).toBe(7000);

    const integrityRes = await request(app).get("/ledger/verify").expect(200);
    expect(integrityRes.body.balanced).toBe(true);
  });

  it("4. Bad Signature Test: rejects missing or invalid HMAC-SHA256 webhook signatures", async () => {
    await request(app)
      .post("/wallets")
      .send({ user_id: "sig_user", currency: "NGN", initial_balance: 0 })
      .expect(201);

    const topupRes = await request(app)
      .post("/topups")
      .send({ user_id: "sig_user", amount: 50000, currency: "NGN" })
      .expect(201);

    const body = JSON.stringify({
      event_id: "evt_bad_sig",
      event_type: "payment.succeeded",
      provider_reference: topupRes.body.provider_reference,
      amount: 50000,
      currency: "NGN",
    });

    // Wrong signature
    const badSigRes = await request(app)
      .post("/webhooks/provider")
      .set("Content-Type", "application/json")
      .set("X-Provider-Signature", "deadbeef".repeat(8))
      .send(body)
      .expect(401);
    expect(badSigRes.body.error.code).toBe("INVALID_SIGNATURE");

    // Missing signature
    const missingSigRes = await request(app)
      .post("/webhooks/provider")
      .set("Content-Type", "application/json")
      .send(body)
      .expect(401);
    expect(missingSigRes.body.error.code).toBe("MISSING_SIGNATURE");

    const wallet = await request(app).get("/wallets/sig_user").expect(200);
    expect(wallet.body.balance).toBe(0);
  });

  it("5. Reconciliation Test: identifies missing_in_system, missing_in_provider, and amount_mismatches", async () => {
    await request(app)
      .post("/wallets")
      .send({ user_id: "recon_user", currency: "USD", initial_balance: 0 })
      .expect(201);

    // Create 3 top-ups and mark all 3 succeeded via webhook
    const t1 = await request(app)
      .post("/topups")
      .send({ user_id: "recon_user", amount: 10000, currency: "USD" })
      .expect(201);
    const t2 = await request(app)
      .post("/topups")
      .send({ user_id: "recon_user", amount: 10000, currency: "USD" })
      .expect(201);
    const t3 = await request(app)
      .post("/topups")
      .send({ user_id: "recon_user", amount: 4000, currency: "USD" })
      .expect(201);

    for (const [idx, topup] of [t1.body, t2.body, t3.body].entries()) {
      const signed = signWebhookBody({
        event_id: `evt_recon_${idx}`,
        event_type: "payment.succeeded",
        provider_reference: topup.provider_reference,
        amount: topup.amount,
        currency: topup.currency,
      });
      await request(app)
        .post("/webhooks/provider")
        .set("Content-Type", "application/json")
        .set("X-Provider-Signature", signed.signature)
        .send(signed.rawBody)
        .expect(200);
    }

    // Provider report:
    // - t1: exact match (10000)
    // - t2: amount mismatch (provider has 9500, system has 10000)
    // - prov_ref_ghost_999: in provider report, missing in our system
    // - t3: in our system, omitted from provider report
    const reconRes = await request(app)
      .post("/reconciliation")
      .send({
        report_date: "2026-12-07",
        payments: [
          {
            provider_reference: t1.body.provider_reference,
            amount: 10000,
            currency: "USD",
            status: "SUCCEEDED",
          },
          {
            provider_reference: t2.body.provider_reference,
            amount: 9500,
            currency: "USD",
            status: "SUCCEEDED",
          },
          {
            provider_reference: "prov_ref_ghost_999",
            amount: 7500,
            currency: "USD",
            status: "SUCCEEDED",
          },
        ],
      })
      .expect(200);

    expect(reconRes.body.summary).toEqual({
      total_provider_payments: 3,
      total_system_successful_topups: 3,
      matched_count: 1,
      missing_in_system_count: 1,
      missing_in_provider_count: 1,
      amount_mismatch_count: 1,
    });

    expect(reconRes.body.missing_in_system).toEqual([
      {
        provider_reference: "prov_ref_ghost_999",
        provider_amount: 7500,
        currency: "USD",
        system_status: "NOT_FOUND",
      },
    ]);

    expect(reconRes.body.missing_in_provider).toEqual([
      {
        provider_reference: t3.body.provider_reference,
        user_id: "recon_user",
        system_amount: 4000,
        currency: "USD",
        system_status: "SUCCEEDED",
      },
    ]);

    expect(reconRes.body.amount_mismatches).toEqual([
      {
        provider_reference: t2.body.provider_reference,
        user_id: "recon_user",
        provider_amount: 9500,
        system_amount: 10000,
        difference: -500,
        provider_currency: "USD",
        system_currency: "USD",
      },
    ]);
  });

  it("6. Rejects decimal amounts and handles partial refund after user spent topped-up funds", async () => {
    await request(app)
      .post("/wallets")
      .send({ user_id: "spender", currency: "USD", initial_balance: 0 })
      .expect(201);

    await request(app)
      .post("/wallets")
      .send({ user_id: "merchant", currency: "USD", initial_balance: 0 })
      .expect(201);

    // Reject decimal/float amount
    await request(app)
      .post("/topups")
      .send({ user_id: "spender", amount: 10.5, currency: "USD" })
      .expect(400);

    // Top up $100
    const topupRes = await request(app)
      .post("/topups")
      .send({ user_id: "spender", amount: 10000, currency: "USD" })
      .expect(201);

    const successWebhook = signWebhookBody({
      event_id: "evt_spend_success",
      event_type: "payment.succeeded",
      provider_reference: topupRes.body.provider_reference,
      amount: 10000,
      currency: "USD",
    });

    await request(app)
      .post("/webhooks/provider")
      .set("Content-Type", "application/json")
      .set("X-Provider-Signature", successWebhook.signature)
      .send(successWebhook.rawBody)
      .expect(200);

    // User spends all $100
    await request(app)
      .post("/transfers")
      .set("Idempotency-Key", "spend-all-100")
      .send({
        sender_id: "spender",
        receiver_id: "merchant",
        amount: 10000,
        currency: "USD",
      })
      .expect(201);

    // Provider refunds $30 after funds were spent
    const refundWebhook = signWebhookBody({
      event_id: "evt_spend_partial_refund",
      event_type: "payment.refunded",
      provider_reference: topupRes.body.provider_reference,
      amount: 3000,
      currency: "USD",
    });

    await request(app)
      .post("/webhooks/provider")
      .set("Content-Type", "application/json")
      .set("X-Provider-Signature", refundWebhook.signature)
      .send(refundWebhook.rawBody)
      .expect(200);

    const spenderWallet = await request(app).get("/wallets/spender").expect(200);
    expect(spenderWallet.body.balance).toBe(-3000);

    // Outgoing transfer is blocked while in deficit
    const blockedTransfer = await request(app)
      .post("/transfers")
      .set("Idempotency-Key", "blocked-after-deficit")
      .send({
        sender_id: "spender",
        receiver_id: "merchant",
        amount: 100,
        currency: "USD",
      })
      .expect(400);
    expect(blockedTransfer.body.error.code).toBe("INSUFFICIENT_BALANCE");

    const integrityRes = await request(app).get("/ledger/verify").expect(200);
    expect(integrityRes.body.balanced).toBe(true);
  });
});
