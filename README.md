# Wallet and Payments Service

A small wallet and payments backend built with Node.js, TypeScript, Express and PostgreSQL.

## How to run

You need Node.js 22+, and either Docker (option A) or PostgreSQL installed locally (option B).

### Option A: with Docker (easiest)

```bash
npm install
cp .env.example .env        # on Windows: copy .env.example .env
npm run db:up               # start PostgreSQL in Docker (port 5434)
npm run migrate             # create the tables
npm run dev                 # server on http://localhost:3000
```

### Option B: without Docker (manual PostgreSQL)

1. Install PostgreSQL 14 or newer from https://www.postgresql.org/download/. It runs on port `5432` by default.
2. Open `psql` as the `postgres` user and create the user and databases:

```sql
CREATE USER wallet WITH PASSWORD 'wallet';
CREATE DATABASE wallet OWNER wallet;
CREATE DATABASE wallet_test OWNER wallet;
```

3. Copy `.env.example` to `.env` and change the port to `5432`:

```
DATABASE_URL=postgres://wallet:wallet@localhost:5432/wallet
```

4. Run the project:

```bash
npm install
npm run migrate
npm run dev
```

5. Before running the tests, tell them to use the local database:

```bash
# Mac / Linux
export TEST_DATABASE_URL=postgres://wallet:wallet@localhost:5432/wallet_test
# Windows PowerShell
$env:TEST_DATABASE_URL="postgres://wallet:wallet@localhost:5432/wallet_test"

npm test
```

| Task | Command |
|---|---|
| Run tests | `npm test` (uses a separate `wallet_test` database) |
| Run reconciliation | `npm run reconcile -- data/provider-report.json` |

Webhook test secret: `whsec_test_local_only_secret` (in `.env`).

**Postman:** import `postman/wallet-service.postman_collection.json` and click **Run**. Ids are saved and webhooks are signed automatically, and every request checks its own result.

## Endpoints

| Method | URL | Body / header |
|---|---|---|
| POST | `/users` *(helper)* | `{ "name": "Ali", "currency": "NGN" }` |
| GET | `/users/:id/wallet` *(helper)* | Returns the balance |
| POST | `/topups` | `{ "userId": 1, "amountMinor": 1000000, "currency": "NGN" }` |
| POST | `/webhooks/provider` | Header `X-Provider-Signature` = HMAC-SHA256 hex of the raw body. Body: `{ "id": "evt_1", "type": "payment.succeeded", "data": { "reference": "ref_...", "amountMinor": 1000000, "currency": "NGN" } }`. For a refund, `type` is `payment.refunded` and `data` also has `refundId` |
| POST | `/transfers` | Header `Idempotency-Key`. Body: `{ "fromUserId": 1, "toUserId": 2, "amountMinor": 200000, "currency": "NGN" }` |

Amounts are in minor units: `150000` NGN = ₦1,500.00.

**Error codes:**

| Status | Code |
|---|---|
| 400 | `IDEMPOTENCY_KEY_REQUIRED`, `VALIDATION_ERROR` |
| 401 | `INVALID_SIGNATURE` |
| 404 | `WALLET_NOT_FOUND` |
| 409 | `IDEMPOTENCY_KEY_REUSED` |
| 422 | `CURRENCY_MISMATCH`, `INSUFFICIENT_FUNDS` |

## Design decisions

**Wallets and money**
- One wallet per user, in NGN or USD.
- Money is stored as whole kobo or cents (`BIGINT`). Floats are never used.
- **Double-entry ledger:** every movement saves one debit and one credit of the same amount. The database rejects unbalanced entries.
- There is no balance column. The balance is calculated from the ledger, and ledger rows cannot be edited or deleted.

**Transfers**
- **Idempotency:** the key, the transfer and the exact response are saved in one transaction. A repeat request waits for the first one to finish, even if it is still running, and then gets the same response. The same key with a different body returns 409.
- **No overdraw:** the sender's wallet row is locked (`SELECT ... FOR UPDATE`) before the balance check. A second transfer at the same moment waits, then sees the new balance.

**Webhooks**
- The HMAC-SHA256 signature is checked on the raw body.
- The event is saved and 200 is returned immediately. Processing happens after.
- Duplicate event ids are ignored.
- Events for one payment are handled one at a time, based on the payment's current state, so order does not matter. If a refund arrives before the success, only the non-refunded amount is credited.
- The wallet is credited exactly once.

**Refund after the money is spent**
- The balance goes negative (a debt).
- The provider has already returned the money, so we must record it. Taking it from the person who received the transfer would not be fair to them.
- A negative wallet cannot send money, and the next top-up pays the debt first.

**Reconciliation**
- The script compares our successful top-ups for a day with the provider report.
- It lists: payments only the provider has, payments only we have, and amount mismatches.

**Tests**
- 27 tests on real PostgreSQL. They cover the idempotent retry, the concurrent overdraw, the out-of-order webhook, a bad signature, and reconciliation mismatches.

## For production

- Add authentication.
- Expire old idempotency keys.
- Add a timestamp to webhook signatures, to block replays.
- Process webhooks in a separate worker, with retries and alerts.
- Store balance snapshots.
- Set debt rules.
- Reconcile refunds and fees too.
- Use a managed database with backups, logs and monitoring.
