import type { Db } from "./db";
import type { Currency } from "./money";

export type LedgerTransactionKind = "transfer" | "topup" | "refund";

export type LedgerPosting = {
  kind: LedgerTransactionKind;
  reference: string;
  debitAccountId: number;
  creditAccountId: number;
  amountMinor: number;
  currency: Currency;
};

export async function postLedgerTransaction(db: Db, posting: LedgerPosting): Promise<number> {
  if (!Number.isSafeInteger(posting.amountMinor) || posting.amountMinor <= 0) {
    throw new Error(`Invalid ledger amount: ${posting.amountMinor}`);
  }

  const inserted = await db.query<{ id: number }>(
    "INSERT INTO ledger_transactions (kind, reference) VALUES ($1, $2) RETURNING id",
    [posting.kind, posting.reference]
  );
  const transactionId = inserted.rows[0]?.id;
  if (transactionId === undefined) throw new Error("Failed to create ledger transaction");

  await db.query(
    `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor, currency)
     VALUES ($1, $2, 'debit', $4, $5),
            ($1, $3, 'credit', $4, $5)`,
    [transactionId, posting.debitAccountId, posting.creditAccountId, posting.amountMinor, posting.currency]
  );

  return transactionId;
}

export async function getWalletBalance(db: Db, accountId: number): Promise<number> {
  const result = await db.query<{ balance: number }>(
    `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_minor ELSE -amount_minor END), 0)::bigint AS balance
     FROM ledger_entries
     WHERE account_id = $1`,
    [accountId]
  );
  return result.rows[0]?.balance ?? 0;
}

export async function lockAccount(db: Db, accountId: number): Promise<void> {
  await db.query("SELECT id FROM accounts WHERE id = $1 FOR UPDATE", [accountId]);
}

export async function getClearingAccountId(db: Db, currency: Currency): Promise<number> {
  const result = await db.query<{ id: number }>(
    "SELECT id FROM accounts WHERE kind = 'provider_clearing' AND currency = $1",
    [currency]
  );
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error(`No provider_clearing account for ${currency}`);
  return id;
}

export type Wallet = { id: number; userId: number; currency: Currency };

export async function findWalletByUserId(db: Db, userId: number): Promise<Wallet | undefined> {
  const result = await db.query<Wallet>(
    `SELECT id, user_id AS "userId", currency
     FROM accounts
     WHERE kind = 'user_wallet' AND user_id = $1`,
    [userId]
  );
  return result.rows[0];
}
