import { Router } from "express";
import { z } from "zod";
import { pool } from "./db";
import { parseId, validationError } from "./http";
import { findWalletByUserId, getWalletBalance } from "./ledger";
import { currencySchema } from "./money";

export const usersRouter = Router();

const createUserSchema = z.object({
  name: z.string().trim().min(1).max(200),
  currency: currencySchema,
});

usersRouter.post("/users", async (req, res) => {
  const parsed = createUserSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json(validationError(parsed.error));
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const user = await client.query<{ id: number }>("INSERT INTO users (name) VALUES ($1) RETURNING id", [
      parsed.data.name,
    ]);
    const userId = user.rows[0]?.id;
    const wallet = await client.query<{ id: number }>(
      "INSERT INTO accounts (kind, user_id, currency) VALUES ('user_wallet', $1, $2) RETURNING id",
      [userId, parsed.data.currency]
    );
    await client.query("COMMIT");

    res.status(201).json({
      userId,
      name: parsed.data.name,
      walletId: wallet.rows[0]?.id,
      currency: parsed.data.currency,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
});

usersRouter.get("/users/:userId/wallet", async (req, res) => {
  const userId = parseId(req.params.userId);
  if (userId === undefined) {
    res.status(400).json({ code: "VALIDATION_ERROR", error: "userId must be a positive integer" });
    return;
  }

  const wallet = await findWalletByUserId(pool, userId);
  if (!wallet) {
    res.status(404).json({ code: "WALLET_NOT_FOUND", error: "Wallet not found" });
    return;
  }

  const balanceMinor = await getWalletBalance(pool, wallet.id);
  res.json({ userId, walletId: wallet.id, currency: wallet.currency, balanceMinor });
});
