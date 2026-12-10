import { randomUUID } from "node:crypto";
import request from "supertest";
import { expect } from "vitest";
import { app } from "../src/app";
import { pool } from "../src/db";
import type { Currency } from "../src/money";
import { processPendingWebhookEvents, SIGNATURE_HEADER, signPayload } from "../src/webhooks";

export const api = request(app);

export async function resetDatabase(): Promise<void> {
  await pool.query(`
    TRUNCATE webhook_events, topup_refunds, topups, idempotency_keys, ledger_entries, ledger_transactions;
    DELETE FROM accounts WHERE kind = 'user_wallet';
    DELETE FROM users;
  `);
}

export async function createUser(name: string, currency: Currency = "NGN"): Promise<{ userId: number; walletId: number }> {
  const response = await api.post("/users").send({ name, currency });
  expect(response.status).toBe(201);
  return { userId: Number(response.body.userId), walletId: Number(response.body.walletId) };
}

export async function getBalance(userId: number): Promise<number> {
  const response = await api.get(`/users/${userId}/wallet`);
  expect(response.status).toBe(200);
  return Number(response.body.balanceMinor);
}

export async function createTopup(userId: number, amountMinor: number, currency: Currency = "NGN"): Promise<string> {
  const response = await api.post("/topups").send({ userId, amountMinor, currency });
  expect(response.status).toBe(201);
  return String(response.body.providerReference);
}

export type ProviderEvent = { id: string; type: string; data: Record<string, unknown> };

export function succeededEvent(reference: string, amountMinor: number, currency: Currency = "NGN"): ProviderEvent {
  return { id: `evt_${randomUUID()}`, type: "payment.succeeded", data: { reference, amountMinor, currency } };
}

export function refundedEvent(
  reference: string,
  amountMinor: number,
  refundId: string = `rf_${randomUUID()}`,
  currency: Currency = "NGN"
): ProviderEvent {
  return { id: `evt_${randomUUID()}`, type: "payment.refunded", data: { reference, amountMinor, currency, refundId } };
}

export async function sendWebhook(event: ProviderEvent, signature?: string): Promise<request.Response> {
  const body = JSON.stringify(event);
  return api
    .post("/webhooks/provider")
    .set("Content-Type", "application/json")
    .set(SIGNATURE_HEADER, signature ?? signPayload(body, process.env.WEBHOOK_SECRET ?? ""))
    .send(body);
}

export async function sendWebhookAndProcess(event: ProviderEvent): Promise<request.Response> {
  const response = await sendWebhook(event);
  await processPendingWebhookEvents();
  return response;
}

export async function fundWallet(userId: number, amountMinor: number, currency: Currency = "NGN"): Promise<string> {
  const reference = await createTopup(userId, amountMinor, currency);
  const response = await sendWebhookAndProcess(succeededEvent(reference, amountMinor, currency));
  expect(response.status).toBe(200);
  return reference;
}

export async function countLedgerTransactions(kind: string): Promise<number> {
  const result = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM ledger_transactions WHERE kind = $1",
    [kind]
  );
  return result.rows[0]?.count ?? 0;
}

export async function expectLedgerBalanced(): Promise<void> {
  const result = await pool.query<{ debits: number; credits: number }>(
    `SELECT COALESCE(SUM(amount_minor) FILTER (WHERE direction = 'debit'), 0)::bigint AS debits,
            COALESCE(SUM(amount_minor) FILTER (WHERE direction = 'credit'), 0)::bigint AS credits
     FROM ledger_entries`
  );
  const row = result.rows[0];
  expect(row?.debits).toBe(row?.credits);
}
