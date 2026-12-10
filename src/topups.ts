import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { pool } from "./db";
import { validationError } from "./http";
import { findWalletByUserId } from "./ledger";
import { amountMinorSchema, currencySchema } from "./money";

export const topupsRouter = Router();

const createTopupSchema = z.object({
  userId: z.number().int().positive(),
  amountMinor: amountMinorSchema,
  currency: currencySchema,
});

topupsRouter.post("/topups", async (req, res) => {
  const parsed = createTopupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json(validationError(parsed.error));
    return;
  }
  const { userId, amountMinor, currency } = parsed.data;

  const wallet = await findWalletByUserId(pool, userId);
  if (!wallet) {
    res.status(404).json({ code: "WALLET_NOT_FOUND", error: `User ${userId} has no wallet` });
    return;
  }
  if (wallet.currency !== currency) {
    res.status(422).json({
      code: "CURRENCY_MISMATCH",
      error: "Currency mismatch",
      detail: `Wallet is ${wallet.currency}, top-up is ${currency}`,
    });
    return;
  }

  const providerReference = `ref_${randomUUID()}`;

  const inserted = await pool.query<{ id: number; status: string }>(
    `INSERT INTO topups (user_id, account_id, amount_minor, currency, provider_reference)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, status`,
    [userId, wallet.id, amountMinor, currency, providerReference]
  );

  res.status(201).json({
    topupId: inserted.rows[0]?.id,
    userId,
    walletId: wallet.id,
    amountMinor,
    currency,
    providerReference,
    status: inserted.rows[0]?.status,
  });
});
