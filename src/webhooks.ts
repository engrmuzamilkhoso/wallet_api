import { createHmac, timingSafeEqual } from "node:crypto";
import express, { Router } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "./db";
import { getClearingAccountId, lockAccount, postLedgerTransaction } from "./ledger";
import { amountMinorSchema, type Currency, currencySchema } from "./money";

export const webhooksRouter = Router();

export const SIGNATURE_HEADER = "X-Provider-Signature";

function getWebhookSecret(): string {
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret) throw new Error("WEBHOOK_SECRET is not set");
  return secret;
}

export function signPayload(rawBody: Buffer | string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

export function isValidSignature(rawBody: Buffer, signatureHeader: string | undefined, secret: string): boolean {
  if (!signatureHeader || !/^[0-9a-f]+$/i.test(signatureHeader)) return false;

  const expected = Buffer.from(signPayload(rawBody, secret), "hex");
  const received = Buffer.from(signatureHeader, "hex");
  if (received.length !== expected.length) return false;

  return timingSafeEqual(expected, received);
}

const envelopeSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(100),
  data: z.unknown(),
});

const paymentSucceededSchema = z.object({
  id: z.string(),
  type: z.literal("payment.succeeded"),
  data: z.object({ reference: z.string().min(1), amountMinor: amountMinorSchema, currency: currencySchema }),
});

const paymentRefundedSchema = z.object({
  id: z.string(),
  type: z.literal("payment.refunded"),
  data: z.object({
    reference: z.string().min(1),
    refundId: z.string().min(1),
    amountMinor: amountMinorSchema,
    currency: currencySchema,
  }),
});

const knownEventSchema = z.discriminatedUnion("type", [
  paymentSucceededSchema,
  paymentRefundedSchema,
]);

webhooksRouter.post("/webhooks/provider", express.raw({ type: "*/*", limit: "100kb" }), async (req, res) => {
  const rawBody: unknown = req.body;
  if (!Buffer.isBuffer(rawBody) || !isValidSignature(rawBody, req.get(SIGNATURE_HEADER), getWebhookSecret())) {
    res.status(401).json({ code: "INVALID_SIGNATURE", error: "Invalid signature" });
    return;
  }

  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString("utf8"));
  } catch {
    res.status(400).json({ code: "INVALID_JSON", error: "Body is not valid JSON" });
    return;
  }

  const envelope = envelopeSchema.safeParse(json);
  if (!envelope.success) {
    res.status(400).json({ code: "INVALID_EVENT", error: "Event must have string id and type" });
    return;
  }

  const inserted = await pool.query(
    "INSERT INTO webhook_events (id, type, payload) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
    [envelope.data.id, envelope.data.type, JSON.stringify(json)]
  );
  const isDuplicate = inserted.rowCount === 0;

  res.status(200).json({ received: true, duplicate: isDuplicate });

  if (!isDuplicate) {
    processWebhookEvent(envelope.data.id).catch((error: unknown) => {
      console.error(`Processing webhook event ${envelope.data.id} failed; it will be retried`, error);
    });
  }
});

type Outcome = { outcome: "applied" | "ignored" | "rejected"; note: string };

type LockedTopup = {
  id: number;
  accountId: number;
  amountMinor: number;
  currency: Currency;
  providerReference: string;
  status: "pending" | "succeeded";
  refundedMinor: number;
};

export async function processWebhookEvent(eventId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const found = await client.query<{ payload: unknown; processed_at: Date | null }>(
      "SELECT payload, processed_at FROM webhook_events WHERE id = $1 FOR UPDATE",
      [eventId]
    );
    const event = found.rows[0];
    if (!event || event.processed_at !== null) {
      await client.query("COMMIT");
      return;
    }

    const result = await applyEvent(client, event.payload);

    await client.query("UPDATE webhook_events SET processed_at = now(), outcome = $2, note = $3 WHERE id = $1", [
      eventId,
      result.outcome,
      result.note,
    ]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function processPendingWebhookEvents(): Promise<void> {
  const pending = await pool.query<{ id: string }>(
    "SELECT id FROM webhook_events WHERE processed_at IS NULL ORDER BY received_at"
  );
  for (const row of pending.rows) {
    try {
      await processWebhookEvent(row.id);
    } catch (error) {
      console.error(`Processing webhook event ${row.id} failed; it will be retried`, error);
    }
  }
}

async function applyEvent(client: PoolClient, payload: unknown): Promise<Outcome> {
  const parsed = knownEventSchema.safeParse(payload);
  if (!parsed.success) return { outcome: "ignored", note: "Unsupported event type or unexpected payload shape" };
  const event = parsed.data;

  const found = await client.query<LockedTopup>(
    `SELECT id, account_id AS "accountId", amount_minor AS "amountMinor", currency,
            provider_reference AS "providerReference", status, refunded_minor AS "refundedMinor"
     FROM topups
     WHERE provider_reference = $1
     FOR UPDATE`,
    [event.data.reference]
  );
  const topup = found.rows[0];
  if (!topup) return { outcome: "rejected", note: `Unknown provider reference ${event.data.reference}` };

  switch (event.type) {
    case "payment.succeeded":
      return applySucceeded(client, topup, event.data.amountMinor, event.data.currency);
    case "payment.refunded":
      return applyRefund(client, topup, event.data.refundId, event.data.amountMinor, event.data.currency);
  }
}

async function applySucceeded(
  client: PoolClient,
  topup: LockedTopup,
  amountMinor: number,
  currency: Currency
): Promise<Outcome> {
  if (topup.status === "succeeded") return { outcome: "ignored", note: "Top-up already succeeded" };

  if (amountMinor !== topup.amountMinor || currency !== topup.currency) {
    return {
      outcome: "rejected",
      note: `Amount mismatch: expected ${topup.amountMinor} ${topup.currency}, got ${amountMinor} ${currency}`,
    };
  }

  const creditMinor = topup.amountMinor - topup.refundedMinor;

  if (creditMinor > 0) {
    await postLedgerTransaction(client, {
      kind: "topup",
      reference: topup.providerReference,
      debitAccountId: await getClearingAccountId(client, topup.currency),
      creditAccountId: topup.accountId,
      amountMinor: creditMinor,
      currency: topup.currency,
    });
  }

  await client.query("UPDATE topups SET status = 'succeeded', succeeded_at = now() WHERE id = $1", [topup.id]);

  return {
    outcome: "applied",
    note:
      topup.refundedMinor > 0
        ? `Credited ${creditMinor} (amount ${topup.amountMinor} minus ${topup.refundedMinor} refunded before success)`
        : `Credited ${creditMinor}`,
  };
}

async function applyRefund(
  client: PoolClient,
  topup: LockedTopup,
  refundId: string,
  amountMinor: number,
  currency: Currency
): Promise<Outcome> {
  if (currency !== topup.currency) {
    return { outcome: "rejected", note: `Refund currency ${currency} does not match top-up ${topup.currency}` };
  }
  if (topup.refundedMinor + amountMinor > topup.amountMinor) {
    return {
      outcome: "rejected",
      note: `Refunds would exceed the payment: ${topup.refundedMinor} already + ${amountMinor} > ${topup.amountMinor}`,
    };
  }

  const alreadyCredited = topup.status === "succeeded";

  const inserted = await client.query(
    `INSERT INTO topup_refunds (provider_refund_id, topup_id, amount_minor)
     VALUES ($1, $2, $3)
     ON CONFLICT (provider_refund_id) DO NOTHING`,
    [refundId, topup.id, amountMinor]
  );
  if (inserted.rowCount === 0) return { outcome: "ignored", note: `Refund ${refundId} already recorded` };

  await client.query("UPDATE topups SET refunded_minor = refunded_minor + $2 WHERE id = $1", [
    topup.id,
    amountMinor,
  ]);

  if (!alreadyCredited) {
    return { outcome: "applied", note: `Refund of ${amountMinor} recorded before success; it will reduce the credit` };
  }

  await lockAccount(client, topup.accountId);
  await postLedgerTransaction(client, {
    kind: "refund",
    reference: refundId,
    debitAccountId: topup.accountId,
    creditAccountId: await getClearingAccountId(client, topup.currency),
    amountMinor,
    currency: topup.currency,
  });

  return { outcome: "applied", note: `Debited ${amountMinor} from wallet for refund ${refundId}` };
}
