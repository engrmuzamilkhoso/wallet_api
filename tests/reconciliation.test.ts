import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db";
import { hasMismatches, loadOurSuccessfulTopups, reconcile } from "../src/reconciliation";
import { createTopup, createUser, fundWallet, resetDatabase } from "./helpers";

beforeEach(resetDatabase);

describe("reconcile()", () => {
  it("finds every kind of mismatch", () => {
    const ours = [
      { reference: "ref_ok", amountMinor: 1_000, currency: "NGN" as const },
      { reference: "ref_only_ours", amountMinor: 2_000, currency: "NGN" as const },
      { reference: "ref_amount", amountMinor: 3_000, currency: "NGN" as const },
      { reference: "ref_currency", amountMinor: 4_000, currency: "NGN" as const },
    ];
    const provider = [
      { reference: "ref_ok", amountMinor: 1_000, currency: "NGN" as const },
      { reference: "ref_only_provider", amountMinor: 5_000, currency: "NGN" as const },
      { reference: "ref_amount", amountMinor: 3_500, currency: "NGN" as const },
      { reference: "ref_currency", amountMinor: 4_000, currency: "USD" as const },
    ];

    const result = reconcile(ours, provider);

    expect(result.matched.map((p) => p.reference)).toEqual(["ref_ok"]);
    expect(result.missingInOurDb.map((p) => p.reference)).toEqual(["ref_only_provider"]);
    expect(result.missingInProviderReport.map((p) => p.reference)).toEqual(["ref_only_ours"]);
    expect(result.amountMismatches.map((m) => m.reference)).toEqual(["ref_amount", "ref_currency"]);
    expect(hasMismatches(result)).toBe(true);
  });

  it("reports no mismatches when both sides agree", () => {
    const payments = [{ reference: "a", amountMinor: 1, currency: "USD" as const }];
    expect(hasMismatches(reconcile(payments, payments))).toBe(false);
  });
});

describe("reconciliation against the database", () => {
  it("uses only top-ups that succeeded on the report date", async () => {
    const ada = await createUser("Ada");
    const paid = await fundWallet(ada.userId, 5_000);
    await createTopup(ada.userId, 9_999);

    const today = await pool.query<{ today: string }>("SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS today");
    const date = today.rows[0]?.today ?? "";

    const ours = await loadOurSuccessfulTopups(pool, date);
    expect(ours).toEqual([{ reference: paid, amountMinor: 5_000, currency: "NGN" }]);

    const result = reconcile(ours, [
      { reference: paid, amountMinor: 4_000, currency: "NGN" },
      { reference: "ref_we_never_saw", amountMinor: 7_000, currency: "NGN" },
    ]);
    expect(result.amountMismatches).toHaveLength(1);
    expect(result.missingInOurDb).toHaveLength(1);

    expect(await loadOurSuccessfulTopups(pool, "2000-01-01")).toEqual([]);
  });
});
