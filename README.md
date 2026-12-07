# Wallet & Payment System

A double-entry **Wallet & Payment System** built with **TypeScript**, **Node.js**, **Express.js**, and **PostgreSQL**.

## Features & Architecture

### Part 1: Wallet Management & Double-Entry Ledger
- **One Wallet Per User** (`USD` or `NGN` only).
- **Whole-Number Money Representation**: Every monetary amount is stored in `BIGINT` minor units (e.g., USD cents: `$100` = `10000`; NGN kobo: `₦500` = `50000`). Floats/decimals are rejected at API validation (`Zod`) and database constraint levels.
- **Double-Entry Bookkeeping**:
  - Every financial operation creates a `ledger_transactions` header and two balanced `ledger_entries` rows (`DEBIT` and `CREDIT` of equal positive amounts).
  - System clearing accounts (`__SYSTEM_CLEARING_USD__` and `__SYSTEM_CLEARING_NGN__`) act as the counterparty for `SEED`, `TOPUP`, and `REFUND` transactions so that `SUM(DEBIT) == SUM(CREDIT)` holds globally across the entire ledger at all times.
  - Wallet balances are never stored as mutable columns — they are always computed dynamically from `ledger_entries`:
    $$\text{balance} = \sum \text{CREDIT} - \sum \text{DEBIT}$$

### Part 2: Money Transfers (`POST /transfers`)
- Validates sender & receiver existence, distinct users, matching wallet currencies (`USD` or `NGN`), and sufficient sender balance.
- **Idempotency (`Idempotency-Key` header)**:
  - Concurrent requests with the same `Idempotency-Key` serialize via `pg_advisory_xact_lock(hashtext(key))`.
  - Same key + identical canonical payload returns the exact cached first response (`status_code` + JSON body) without debiting again.
  - Same key + different payload returns **`409 Conflict`** (`IDEMPOTENCY_KEY_CONFLICT`).
- **Concurrency Safety (PostgreSQL Locking)**:
  - Locks sender and receiver `wallets` rows in deterministic `ORDER BY id ASC FOR UPDATE` order inside a `BEGIN ... COMMIT` transaction (preventing deadlocks).
  - Two simultaneous `$80` transfers from a `$100` wallet serialize on the sender's `FOR UPDATE` row lock: the first succeeds (`balance = $20`), and the second reads `$20` and fails with `400 INSUFFICIENT_BALANCE`. Wallet balance never goes negative from transfers.

### Part 3: Top-ups & Provider Webhooks (`POST /topups`, `POST /webhooks/provider`)
- **`POST /topups`**: Creates a `PENDING` top-up record with a unique `prov_ref_<uuid>` reference.
- **`POST /webhooks/provider`**:
  - Verifies `X-Provider-Signature` (HMAC-SHA256 over the raw JSON request buffer using `crypto.timingSafeEqual`). Missing or invalid signatures return `401 Unauthorized`.
  - Deduplicates events atomically via `webhook_events (event_id UNIQUE)` and locks the top-up row (`FOR UPDATE`).
  - Credits the wallet **at most once** (`payment_succeeded` flag + unique transaction reference).
  - **Out-of-Order Events**:
    - If `payment.refunded` arrives **before** `payment.succeeded`, the refund amount is recorded in `pending_refund_amount` (`status = REFUND_PENDING_SETTLEMENT`) without prematurely debiting uncredited funds.
    - When `payment.succeeded` arrives later, a single atomic transaction credits the top-up amount AND immediately settles `pending_refund_amount` via a `REFUND` double-entry, yielding the exact same final balance and full audit trail regardless of event arrival order.
  - **Fast Webhook Response Design**:
    - Signature validation, deduplication, and state transition execute in a single local PostgreSQL transaction with zero external network calls, returning `200 OK` immediately so the provider never times out or triggers storm retries.

#### Decision: Partial Refund After User Spent Topped-Up Funds
> **Scenario**: User tops up `$100`, spends all `$100` via transfer (`balance = $0`), and then the provider issues a `$30` partial refund.
>
> **Decision**: Allow the **provider-initiated refund** to debit the user's wallet into a **negative recovery balance** (`-$30` / `-3000` cents), while **blocking all outgoing P2P transfers** whenever `balance < transfer_amount`.
>
> **Reasoning**:
> 1. **Accounting accuracy**: The payment provider has already returned `$30` to the customer's external card/bank account; our platform has a real `$30` receivable/liability from that user. Recording the `DEBIT` keeps the double-entry ledger 100% balanced (`total_debits == total_credits`).
> 2. **Automatic recovery**: When the user later tops up or receives funds (e.g., `+$50`), the ledger naturally nets out the `-3000` deficit (`+2000` remaining).
> 3. **Transfer safety**: Outgoing P2P transfers strictly enforce `sender_balance >= amount`, so a negative balance can never be used to send money out.

### Part 4: Daily Reconciliation
- Sample provider report: [data/provider_report.json](data/provider_report.json)
- Compares successful system top-ups (`payment_succeeded = TRUE`) against the provider report by `provider_reference` and outputs:
  - `missing_in_system`: Present in provider report, missing or non-succeeded in system.
  - `missing_in_provider`: Successful in system, missing from provider report.
  - `amount_mismatches`: Present in both, but `provider_amount != system_amount` (or currency mismatch).

---

## Project Structure

```text
.
├── data/
│   └── provider_report.json
├── scripts/
│   └── reconcile.ts
├── sql/
│   └── schema.sql
├── src/
│   ├── db/
│   │   └── pool.ts
│   ├── middleware/
│   │   ├── asyncHandler.ts
│   │   └── errorHandler.ts
│   ├── routes/
│   │   ├── reconciliationRoutes.ts
│   │   ├── topupRoutes.ts
│   │   ├── transferRoutes.ts
│   │   ├── walletRoutes.ts
│   │   └── webhookRoutes.ts
│   ├── schemas/
│   │   └── validation.ts
│   ├── services/
│   │   ├── ledgerService.ts
│   │   ├── reconciliationService.ts
│   │   ├── topupService.ts
│   │   ├── transferService.ts
│   │   └── walletService.ts
│   ├── app.ts
│   ├── config.ts
│   ├── errors.ts
│   └── server.ts
├── tests/
│   └── walletPaymentSystem.test.ts
├── .env.example
├── docker-compose.yml
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

---

## Setup & Running

### 1. Configure PostgreSQL & Connection String

Create a `.env` file in the project root by copying `.env.example`:
```bash
cp .env.example .env
# Windows PowerShell:
Copy-Item .env.example .env
```

Open `.env` and set your PostgreSQL connection strings (`DATABASE_URL` and `TEST_DATABASE_URL`):
```env
PORT=3000
DATABASE_URL=postgresql://<username>:<password>@<host>:<port>/<database_name>
TEST_DATABASE_URL=postgresql://<username>:<password>@<host>:<port>/<test_database_name>
WEBHOOK_SECRET=<your_hmac_webhook_secret>
```

**Where each variable is used:**
- `DATABASE_URL`: Used by the Express API server (`src/server.ts`) and reconciliation CLI (`scripts/reconcile.ts`).
- `TEST_DATABASE_URL`: Used by the automated test suite (`tests/walletPaymentSystem.test.ts`). Because tests truncate all tables before each test case, point this to a dedicated test database.
- `WEBHOOK_SECRET`: Secret key used to sign/verify `X-Provider-Signature` (HMAC-SHA256) on `POST /webhooks/provider`.

**Connection string examples:**
- **Local PostgreSQL (PostgreSQL 16):**
  `postgresql://postgres:your_password@localhost:5432/wallet_system`
- **Cloud PostgreSQL (e.g., Neon / Supabase / RDS):**
  `postgresql://user:password@ep-example-host.region.aws.neon.tech/wallet_system?sslmode=require`

#### Start PostgreSQL

**Option A: Local PostgreSQL (without Docker)**
1. Install PostgreSQL 16 (on Windows via `winget install PostgreSQL.PostgreSQL.16` or from postgresql.org) and ensure the PostgreSQL service is running on port `5432`.
2. Create the database:
   ```bash
   psql -U postgres -c "CREATE DATABASE wallet_system;"
   ```
3. Update `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` with your PostgreSQL credentials.

**Option B: Docker**
```bash
docker compose up -d
```
Then set `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` to `postgresql://postgres:postgres@localhost:5432/wallet_system`.

### 2. Install Dependencies
```bash
npm install
```

### 3. Run the Server
```bash
npm run dev
```
The server starts on `http://localhost:3000` and automatically applies `sql/schema.sql` and seeds system clearing accounts.

### 4. Run Automated Tests
```bash
npm test
```

### 5. Run Daily Reconciliation CLI
```bash
npm run reconcile
# or specify a custom report file:
npx tsx scripts/reconcile.ts --report data/provider_report.json
```

---

## API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/health` | Health check |
| `POST` | `/wallets` | Create wallet (`user_id`, `currency`: `USD`/`NGN`, optional `initial_balance` integer) |
| `GET` | `/wallets/:userId` | Get wallet details & ledger-computed balance |
| `GET` | `/wallets/:userId/ledger` | List chronological double-entry ledger entries |
| `GET` | `/ledger/verify` | Verify global `SUM(DEBIT) == SUM(CREDIT)` invariant |
| `POST` | `/transfers` | Transfer funds (`Idempotency-Key` header supported) |
| `POST` | `/topups` | Create pending top-up with unique `provider_reference` |
| `POST` | `/webhooks/provider` | Handle `payment.succeeded` & `payment.refunded` with HMAC-SHA256 verification |
| `POST` | `/reconciliation` | Run reconciliation against request JSON or default `data/provider_report.json` |
