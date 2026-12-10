import { beforeEach, describe, expect, it } from "vitest";
import {
  api,
  countLedgerTransactions,
  createUser,
  expectLedgerBalanced,
  fundWallet,
  getBalance,
  resetDatabase,
} from "./helpers";

beforeEach(resetDatabase);

describe("POST /transfers", () => {
  it("moves money and writes one balanced pair of entries", async () => {
    const ada = await createUser("Ada");
    const bola = await createUser("Bola");
    await fundWallet(ada.userId, 10_000);

    const response = await api
      .post("/transfers")
      .set("Idempotency-Key", "t-1")
      .send({ fromUserId: ada.userId, toUserId: bola.userId, amountMinor: 2_500, currency: "NGN" });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ status: "completed", amountMinor: 2_500, currency: "NGN" });
    expect(await getBalance(ada.userId)).toBe(7_500);
    expect(await getBalance(bola.userId)).toBe(2_500);
    await expectLedgerBalanced();
  });

  it("validates input and returns meaningful errors", async () => {
    const ada = await createUser("Ada");
    const dollar = await createUser("Dollar", "USD");
    await fundWallet(ada.userId, 1_000);

    const send = (key: string, body: object) => api.post("/transfers").set("Idempotency-Key", key).send(body);

    expect((await api.post("/transfers").send({})).status).toBe(400);
    expect((await send("v1", { fromUserId: ada.userId, toUserId: 999, amountMinor: -5, currency: "NGN" })).status).toBe(400);
    expect((await send("v2", { fromUserId: ada.userId, toUserId: 999, amountMinor: 10.5, currency: "NGN" })).status).toBe(400);
    expect((await send("v3", { fromUserId: ada.userId, toUserId: ada.userId, amountMinor: 1, currency: "NGN" })).status).toBe(400);
    expect((await send("v4", { fromUserId: ada.userId, toUserId: 999, amountMinor: 1, currency: "NGN" })).status).toBe(404);
    expect((await send("v5", { fromUserId: ada.userId, toUserId: dollar.userId, amountMinor: 1, currency: "NGN" })).status).toBe(422);

    const tooMuch = await send("v6", { fromUserId: ada.userId, toUserId: dollar.userId, amountMinor: 5_000, currency: "USD" });
    expect(tooMuch.status).toBe(422);

    const bola = await createUser("Bola");
    const insufficient = await send("v7", { fromUserId: ada.userId, toUserId: bola.userId, amountMinor: 5_000, currency: "NGN" });
    expect(insufficient.status).toBe(422);
    expect(insufficient.body).toMatchObject({ code: "INSUFFICIENT_FUNDS", availableMinor: 1_000 });

    const currencyMismatch = await send("v8", { fromUserId: ada.userId, toUserId: dollar.userId, amountMinor: 1, currency: "NGN" });
    expect(currencyMismatch.body.code).toBe("CURRENCY_MISMATCH");
    const noWallet = await send("v9", { fromUserId: ada.userId, toUserId: 999, amountMinor: 1, currency: "NGN" });
    expect(noWallet.body.code).toBe("WALLET_NOT_FOUND");
    const invalid = await send("v10", { fromUserId: ada.userId, toUserId: bola.userId, amountMinor: 0, currency: "NGN" });
    expect(invalid.body.code).toBe("VALIDATION_ERROR");

    expect(await countLedgerTransactions("transfer")).toBe(0);
  });
});

describe("idempotency", () => {
  it("a retry with the same key and body returns the original response and moves money once", async () => {
    const ada = await createUser("Ada");
    const bola = await createUser("Bola");
    await fundWallet(ada.userId, 10_000);
    const body = { fromUserId: ada.userId, toUserId: bola.userId, amountMinor: 3_000, currency: "NGN" };

    const first = await api.post("/transfers").set("Idempotency-Key", "retry-key").send(body);
    const retry = await api.post("/transfers").set("Idempotency-Key", "retry-key").send(body);

    expect(first.status).toBe(201);
    expect(retry.status).toBe(201);
    expect(retry.text).toBe(first.text);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(await countLedgerTransactions("transfer")).toBe(1);
    expect(await getBalance(ada.userId)).toBe(7_000);
  });

  it("concurrent requests with the same key: one transfer, everyone gets the same response", async () => {
    const ada = await createUser("Ada");
    const bola = await createUser("Bola");
    await fundWallet(ada.userId, 10_000);
    const body = { fromUserId: ada.userId, toUserId: bola.userId, amountMinor: 1_000, currency: "NGN" };

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => api.post("/transfers").set("Idempotency-Key", "same-key").send(body))
    );

    for (const response of responses) {
      expect(response.status).toBe(201);
      expect(response.text).toBe(responses[0]?.text);
    }
    expect(await countLedgerTransactions("transfer")).toBe(1);
    expect(await getBalance(ada.userId)).toBe(9_000);
  });

  it("the same key with a different body is rejected with 409", async () => {
    const ada = await createUser("Ada");
    const bola = await createUser("Bola");
    await fundWallet(ada.userId, 10_000);

    const first = await api
      .post("/transfers")
      .set("Idempotency-Key", "k")
      .send({ fromUserId: ada.userId, toUserId: bola.userId, amountMinor: 1_000, currency: "NGN" });
    const different = await api
      .post("/transfers")
      .set("Idempotency-Key", "k")
      .send({ fromUserId: ada.userId, toUserId: bola.userId, amountMinor: 9_000, currency: "NGN" });

    expect(first.status).toBe(201);
    expect(different.status).toBe(409);
    expect(different.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await countLedgerTransactions("transfer")).toBe(1);
  });

  it("a stored business error is replayed too (a retry doesn't silently succeed later)", async () => {
    const ada = await createUser("Ada");
    const bola = await createUser("Bola");
    const body = { fromUserId: ada.userId, toUserId: bola.userId, amountMinor: 1_000, currency: "NGN" };

    const first = await api.post("/transfers").set("Idempotency-Key", "broke").send(body);
    await fundWallet(ada.userId, 5_000);
    const retry = await api.post("/transfers").set("Idempotency-Key", "broke").send(body);

    expect(first.status).toBe(422);
    expect(retry.status).toBe(422);
    expect(retry.text).toBe(first.text);
  });
});
