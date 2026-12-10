import { createHash } from "node:crypto";
import { Router } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "./db";
import { validationError } from "./http";
import { findWalletByUserId, getWalletBalance, lockAccount, postLedgerTransaction } from "./ledger";
import { amountMinorSchema, currencySchema } from "./money";

export const transfersRouter = Router();

const transferSchema = z
  .object({
    fromUserId: z.number().int().positive(),
    toUserId: z.number().int().positive(),
    amountMinor: amountMinorSchema,
    currency: currencySchema,
  })
  .refine((body) => body.fromUserId !== body.toUserId, {
    message: "fromUserId and toUserId must be different",
    path: ["toUserId"],
  });

export type TransferRequest = z.infer<typeof transferSchema>;

type TransferResult = { status: number; bodyJson: string; replayed: boolean };

transfersRouter.post("/transfers", async (req, res) => {
  const idempotencyKey = req.get("Idempotency-Key");
  if (!idempotencyKey || idempotencyKey.length > 255) {
    res.status(400).json({
      code: "IDEMPOTENCY_KEY_REQUIRED",
      error: "Idempotency-Key header is required (max 255 characters)",
    });
    return;
  }

  const parsed = transferSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json(validationError(parsed.error));
    return;
  }

  const result = await executeTransfer(idempotencyKey, parsed.data);
  if (result.replayed) res.set("Idempotent-Replayed", "true");
  res.status(result.status).type("application/json").send(result.bodyJson);
});

function hashRequest(request: TransferRequest): string {
  const canonical = JSON.stringify([request.fromUserId, request.toUserId, request.amountMinor, request.currency]);
  return createHash("sha256").update(canonical).digest("hex");
}

export async function executeTransfer(idempotencyKey: string, request: TransferRequest): Promise<TransferResult> {
  const requestHash = hashRequest(request);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const claimed = await client.query(
      `INSERT INTO idempotency_keys (key, request_hash)
       VALUES ($1, $2)
       ON CONFLICT (key) DO NOTHING
       RETURNING key`,
      [idempotencyKey, requestHash]
    );

    if (claimed.rowCount === 0) {
      const existing = await client.query<{ request_hash: string; response_status: number; response_body: string }>(
        "SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE key = $1",
        [idempotencyKey]
      );
      await client.query("COMMIT");

      const row = existing.rows[0];
      if (!row) throw new Error("Idempotency key conflicted but could not be read");

      if (row.request_hash !== requestHash) {
        return {
          status: 409,
          bodyJson: JSON.stringify({
            code: "IDEMPOTENCY_KEY_REUSED",
            error: "This Idempotency-Key was already used with a different request body",
          }),
          replayed: false,
        };
      }
      return { status: row.response_status, bodyJson: row.response_body, replayed: true };
    }

    const result = await performTransfer(client, idempotencyKey, request);

    const bodyJson = JSON.stringify(result.body);
    await client.query("UPDATE idempotency_keys SET response_status = $2, response_body = $3 WHERE key = $1", [
      idempotencyKey,
      result.status,
      bodyJson,
    ]);

    await client.query("COMMIT");
    return { status: result.status, bodyJson, replayed: false };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function performTransfer(
  client: PoolClient,
  idempotencyKey: string,
  request: TransferRequest
): Promise<{ status: number; body: unknown }> {
  const fromWallet = await findWalletByUserId(client, request.fromUserId);
  if (!fromWallet) return { status: 404, body: { code: "WALLET_NOT_FOUND", error: `User ${request.fromUserId} has no wallet` } };

  const toWallet = await findWalletByUserId(client, request.toUserId);
  if (!toWallet) return { status: 404, body: { code: "WALLET_NOT_FOUND", error: `User ${request.toUserId} has no wallet` } };

  if (fromWallet.currency !== request.currency || toWallet.currency !== request.currency) {
    return {
      status: 422,
      body: {
        code: "CURRENCY_MISMATCH",
        error: "Currency mismatch",
        detail: `Sender wallet is ${fromWallet.currency}, receiver wallet is ${toWallet.currency}, request is ${request.currency}`,
      },
    };
  }

  await lockAccount(client, fromWallet.id);

  const balanceMinor = await getWalletBalance(client, fromWallet.id);
  if (balanceMinor < request.amountMinor) {
    return {
      status: 422,
      body: { code: "INSUFFICIENT_FUNDS", error: "Insufficient funds", availableMinor: balanceMinor, requestedMinor: request.amountMinor },
    };
  }

  const transferId = await postLedgerTransaction(client, {
    kind: "transfer",
    reference: idempotencyKey,
    debitAccountId: fromWallet.id,
    creditAccountId: toWallet.id,
    amountMinor: request.amountMinor,
    currency: request.currency,
  });

  return {
    status: 201,
    body: {
      transferId,
      status: "completed",
      fromUserId: request.fromUserId,
      toUserId: request.toUserId,
      amountMinor: request.amountMinor,
      currency: request.currency,
    },
  };
}
