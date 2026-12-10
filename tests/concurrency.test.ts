import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db";
import { getWalletBalance, lockAccount, postLedgerTransaction } from "../src/ledger";
import { api, createUser, expectLedgerBalanced, fundWallet, getBalance, resetDatabase } from "./helpers";

beforeEach(resetDatabase);

describe("concurrent transfers from the same wallet", () => {
  it("two simultaneous transfers cannot both spend the same balance", async () => {
    const ada = await createUser("Ada");
    const bola = await createUser("Bola");
    const chidi = await createUser("Chidi");
    await fundWallet(ada.userId, 10_000);

    const [toBola, toChidi] = await Promise.all([
      api.post("/transfers").set("Idempotency-Key", "a").send({ fromUserId: ada.userId, toUserId: bola.userId, amountMinor: 7_000, currency: "NGN" }),
      api.post("/transfers").set("Idempotency-Key", "b").send({ fromUserId: ada.userId, toUserId: chidi.userId, amountMinor: 7_000, currency: "NGN" }),
    ]);

    expect([toBola?.status, toChidi?.status].sort()).toEqual([201, 422]);
    expect(await getBalance(ada.userId)).toBe(3_000);
    expect((await getBalance(bola.userId)) + (await getBalance(chidi.userId))).toBe(7_000);
  });

  it("20 simultaneous transfers of 1,500 from 10,000: exactly 6 succeed, balance never negative", async () => {
    const ada = await createUser("Ada");
    const bola = await createUser("Bola");
    await fundWallet(ada.userId, 10_000);

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        api
          .post("/transfers")
          .set("Idempotency-Key", `burst-${i}`)
          .send({ fromUserId: ada.userId, toUserId: bola.userId, amountMinor: 1_500, currency: "NGN" })
      )
    );

    expect(responses.filter((r) => r.status === 201)).toHaveLength(6);
    expect(responses.filter((r) => r.status === 422)).toHaveLength(14);
    expect(await getBalance(ada.userId)).toBe(1_000);
    expect(await getBalance(bola.userId)).toBe(9_000);
    await expectLedgerBalanced();
  });
});

describe("why the lock is needed (step-by-step demonstration)", () => {
  it("WITHOUT a lock: both transactions read 10,000 and both spend 7,000 -> overdraft", async () => {
    const ada = await createUser("Ada");
    const bola = await createUser("Bola");
    await fundWallet(ada.userId, 10_000);

    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query("BEGIN");
      await b.query("BEGIN");

      const balanceSeenByA = await getWalletBalance(a, ada.walletId);
      const balanceSeenByB = await getWalletBalance(b, ada.walletId);
      expect(balanceSeenByA).toBe(10_000);
      expect(balanceSeenByB).toBe(10_000);

      for (const [client, reference] of [[a, "race-a"], [b, "race-b"]] as const) {
        await postLedgerTransaction(client, {
          kind: "transfer",
          reference,
          debitAccountId: ada.walletId,
          creditAccountId: bola.walletId,
          amountMinor: 7_000,
          currency: "NGN",
        });
      }
      await a.query("COMMIT");
      await b.query("COMMIT");
    } finally {
      a.release();
      b.release();
    }

    expect(await getBalance(ada.userId)).toBe(-4_000);
  });

  it("WITH SELECT ... FOR UPDATE: the second transaction waits, then sees the new balance", async () => {
    const ada = await createUser("Ada");
    await fundWallet(ada.userId, 10_000);
    const bola = await createUser("Bola");

    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query("BEGIN");
      await b.query("BEGIN");

      await lockAccount(a, ada.walletId);
      expect(await getWalletBalance(a, ada.walletId)).toBe(10_000);

      let bHasLock = false;
      const bLock = lockAccount(b, ada.walletId).then(() => {
        bHasLock = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(bHasLock).toBe(false);

      await postLedgerTransaction(a, {
        kind: "transfer",
        reference: "locked-a",
        debitAccountId: ada.walletId,
        creditAccountId: bola.walletId,
        amountMinor: 7_000,
        currency: "NGN",
      });
      await a.query("COMMIT");

      await bLock;
      expect(bHasLock).toBe(true);
      expect(await getWalletBalance(b, ada.walletId)).toBe(3_000);
      await b.query("ROLLBACK");
    } finally {
      a.release();
      b.release();
    }
  });
});
