import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db";
import { getClearingAccountId } from "../src/ledger";
import { createUser, resetDatabase } from "./helpers";

beforeEach(resetDatabase);

describe("ledger database guarantees", () => {
  it("rejects an unbalanced transaction at COMMIT", async () => {
    const { walletId } = await createUser("Ada");
    const clearingId = await getClearingAccountId(pool, "NGN");

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const tx = await client.query<{ id: number }>(
        "INSERT INTO ledger_transactions (kind, reference) VALUES ('topup', 'unbalanced') RETURNING id"
      );
      const txId = tx.rows[0]?.id;
      await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor, currency)
         VALUES ($1, $2, 'debit', 1000, 'NGN'), ($1, $3, 'credit', 999, 'NGN')`,
        [txId, clearingId, walletId]
      );
      await expect(client.query("COMMIT")).rejects.toThrow(/not balanced/);
    } finally {
      client.release();
    }

    const entries = await pool.query("SELECT 1 FROM ledger_entries");
    expect(entries.rowCount).toBe(0);
  });

  it("refuses to edit ledger history", async () => {
    const { walletId } = await createUser("Ada");
    const clearingId = await getClearingAccountId(pool, "NGN");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const tx = await client.query<{ id: number }>(
        "INSERT INTO ledger_transactions (kind, reference) VALUES ('topup', 'history') RETURNING id"
      );
      await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor, currency)
         VALUES ($1, $2, 'debit', 500, 'NGN'), ($1, $3, 'credit', 500, 'NGN')`,
        [tx.rows[0]?.id, clearingId, walletId]
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    await expect(pool.query("UPDATE ledger_entries SET amount_minor = 1")).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM ledger_entries")).rejects.toThrow(/append-only/);
  });
});
