import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db";
import { signPayload } from "../src/webhooks";
import {
  api,
  countLedgerTransactions,
  createTopup,
  createUser,
  expectLedgerBalanced,
  fundWallet,
  getBalance,
  refundedEvent,
  resetDatabase,
  sendWebhook,
  sendWebhookAndProcess,
  succeededEvent,
} from "./helpers";

beforeEach(resetDatabase);

async function getTopup(reference: string): Promise<{ status: string; refundedMinor: number } | undefined> {
  const result = await pool.query<{ status: string; refundedMinor: number }>(
    'SELECT status, refunded_minor AS "refundedMinor" FROM topups WHERE provider_reference = $1',
    [reference]
  );
  return result.rows[0];
}

async function storedEventCount(): Promise<number> {
  const result = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM webhook_events");
  return result.rows[0]?.count ?? 0;
}

describe("webhook signature verification", () => {
  it("rejects a missing, wrong, or tampered signature and stores nothing", async () => {
    const ada = await createUser("Ada");
    const reference = await createTopup(ada.userId, 5_000);
    const event = succeededEvent(reference, 5_000);
    const body = JSON.stringify(event);

    const missing = await api.post("/webhooks/provider").set("Content-Type", "application/json").send(body);
    const wrongSecret = await sendWebhook(event, signPayload(body, "not-the-secret"));
    const garbage = await sendWebhook(event, "zzzz");

    const tampered = await api
      .post("/webhooks/provider")
      .set("Content-Type", "application/json")
      .set("X-Provider-Signature", signPayload(body, process.env.WEBHOOK_SECRET ?? ""))
      .send(body.replace("5000", "500000"));

    for (const response of [missing, wrongSecret, garbage, tampered]) {
      expect(response.status).toBe(401);
      expect(response.body.code).toBe("INVALID_SIGNATURE");
    }
    expect(await storedEventCount()).toBe(0);
    expect(await getBalance(ada.userId)).toBe(0);
  });
});

describe("webhook processing", () => {
  it("credits the wallet once when a payment succeeds", async () => {
    const ada = await createUser("Ada");
    const reference = await createTopup(ada.userId, 5_000);

    const response = await sendWebhookAndProcess(succeededEvent(reference, 5_000));

    expect(response.status).toBe(200);
    expect(await getBalance(ada.userId)).toBe(5_000);
    expect(await getTopup(reference)).toMatchObject({ status: "succeeded" });
    await expectLedgerBalanced();
  });

  it("ignores a duplicate delivery of the same event", async () => {
    const ada = await createUser("Ada");
    const reference = await createTopup(ada.userId, 5_000);
    const event = succeededEvent(reference, 5_000);

    const first = await sendWebhookAndProcess(event);
    const duplicate = await sendWebhookAndProcess(event);

    expect(first.body).toEqual({ received: true, duplicate: false });
    expect(duplicate.status).toBe(200);
    expect(duplicate.body).toEqual({ received: true, duplicate: true });
    expect(await getBalance(ada.userId)).toBe(5_000);
    expect(await countLedgerTransactions("topup")).toBe(1);
  });

  it("a second success event with a different id for the same payment does not credit again", async () => {
    const ada = await createUser("Ada");
    const reference = await createTopup(ada.userId, 5_000);

    await sendWebhookAndProcess(succeededEvent(reference, 5_000));
    await sendWebhookAndProcess(succeededEvent(reference, 5_000));

    expect(await getBalance(ada.userId)).toBe(5_000);
  });

  it("concurrent duplicate deliveries still credit once", async () => {
    const ada = await createUser("Ada");
    const reference = await createTopup(ada.userId, 5_000);
    const event = succeededEvent(reference, 5_000);

    await Promise.all([sendWebhook(event), sendWebhook(event), sendWebhook(event)]);
    await sendWebhookAndProcess(event);

    expect(await getBalance(ada.userId)).toBe(5_000);
  });

  it("rejects a success event whose amount differs from the top-up", async () => {
    const ada = await createUser("Ada");
    const reference = await createTopup(ada.userId, 5_000);

    await sendWebhookAndProcess(succeededEvent(reference, 50_000));

    expect(await getBalance(ada.userId)).toBe(0);
    const stored = await pool.query<{ outcome: string }>("SELECT outcome FROM webhook_events");
    expect(stored.rows[0]?.outcome).toBe("rejected");
  });

});

describe("out-of-order events", () => {
  it("full refund arrives BEFORE success: the refunded money is never credited", async () => {
    const ada = await createUser("Ada");
    const reference = await createTopup(ada.userId, 5_000);

    await sendWebhookAndProcess(refundedEvent(reference, 5_000, "rf_1"));
    expect(await getBalance(ada.userId)).toBe(0);

    await sendWebhookAndProcess(succeededEvent(reference, 5_000));

    expect(await getBalance(ada.userId)).toBe(0);
    expect(await countLedgerTransactions("topup")).toBe(0);
    expect(await getTopup(reference)).toEqual({ status: "succeeded", refundedMinor: 5_000 });
  });

  it("partial refund arrives BEFORE success: only the remainder is credited", async () => {
    const ada = await createUser("Ada");
    const reference = await createTopup(ada.userId, 5_000);

    await sendWebhookAndProcess(refundedEvent(reference, 2_000, "rf_early"));
    await sendWebhookAndProcess(succeededEvent(reference, 5_000));
    expect(await getBalance(ada.userId)).toBe(3_000);

    await sendWebhookAndProcess(refundedEvent(reference, 3_000, "rf_late"));
    expect(await getBalance(ada.userId)).toBe(0);
    await expectLedgerBalanced();
  });
});

describe("refunds after success", () => {
  it("partial refund debits only the refunded amount", async () => {
    const ada = await createUser("Ada");
    const reference = await fundWallet(ada.userId, 10_000);

    await sendWebhookAndProcess(refundedEvent(reference, 2_500));

    expect(await getBalance(ada.userId)).toBe(7_500);
    expect((await getTopup(reference))?.refundedMinor).toBe(2_500);
    await expectLedgerBalanced();
  });

  it("refund after the user spent the money: balance goes negative, blocks spending, and is recovered by the next credit", async () => {
    const ada = await createUser("Ada");
    const bola = await createUser("Bola");
    const reference = await fundWallet(ada.userId, 10_000);

    const spend = await api
      .post("/transfers")
      .set("Idempotency-Key", "spend")
      .send({ fromUserId: ada.userId, toUserId: bola.userId, amountMinor: 8_000, currency: "NGN" });
    expect(spend.status).toBe(201);

    await sendWebhookAndProcess(refundedEvent(reference, 6_000));
    expect(await getBalance(ada.userId)).toBe(-4_000);

    const blocked = await api
      .post("/transfers")
      .set("Idempotency-Key", "while-in-debt")
      .send({ fromUserId: ada.userId, toUserId: bola.userId, amountMinor: 1, currency: "NGN" });
    expect(blocked.status).toBe(422);

    await fundWallet(ada.userId, 5_000);
    expect(await getBalance(ada.userId)).toBe(1_000);
    await expectLedgerBalanced();
  });

  it("the same refund id in two different events is applied once", async () => {
    const ada = await createUser("Ada");
    const reference = await fundWallet(ada.userId, 10_000);

    await sendWebhookAndProcess(refundedEvent(reference, 1_000, "rf_same"));
    await sendWebhookAndProcess(refundedEvent(reference, 1_000, "rf_same"));

    expect(await getBalance(ada.userId)).toBe(9_000);
  });

  it("rejects refunds that would exceed the original payment", async () => {
    const ada = await createUser("Ada");
    const reference = await fundWallet(ada.userId, 10_000);

    await sendWebhookAndProcess(refundedEvent(reference, 7_000));
    await sendWebhookAndProcess(refundedEvent(reference, 7_000));

    expect(await getBalance(ada.userId)).toBe(3_000);
    const outcomes = await pool.query<{ outcome: string }>(
      "SELECT outcome FROM webhook_events WHERE type = 'payment.refunded' ORDER BY received_at"
    );
    expect(outcomes.rows.map((r) => r.outcome)).toEqual(["applied", "rejected"]);
  });
});
