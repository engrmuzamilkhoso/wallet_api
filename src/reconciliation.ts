import { z } from "zod";
import type { Db } from "./db";
import { amountMinorSchema, type Currency, currencySchema } from "./money";

export type PaymentRecord = { reference: string; amountMinor: number; currency: Currency };

export type AmountMismatch = { reference: string; ours: PaymentRecord; provider: PaymentRecord };

export type ReconciliationResult = {
  matched: PaymentRecord[];
  missingInOurDb: PaymentRecord[];
  missingInProviderReport: PaymentRecord[];
  amountMismatches: AmountMismatch[];
};

export const providerReportSchema = z.object({
  date: z.iso.date(),
  payments: z.array(
    z.object({
      reference: z.string().min(1),
      amountMinor: amountMinorSchema,
      currency: currencySchema,
    })
  ),
});

export type ProviderReport = z.infer<typeof providerReportSchema>;

export function reconcile(ours: PaymentRecord[], provider: PaymentRecord[]): ReconciliationResult {
  const oursByReference = new Map(ours.map((payment) => [payment.reference, payment]));
  const providerByReference = new Map(provider.map((payment) => [payment.reference, payment]));

  const result: ReconciliationResult = {
    matched: [],
    missingInOurDb: [],
    missingInProviderReport: [],
    amountMismatches: [],
  };

  for (const providerPayment of provider) {
    const ourPayment = oursByReference.get(providerPayment.reference);
    if (!ourPayment) {
      result.missingInOurDb.push(providerPayment);
    } else if (
      ourPayment.amountMinor !== providerPayment.amountMinor ||
      ourPayment.currency !== providerPayment.currency
    ) {
      result.amountMismatches.push({ reference: providerPayment.reference, ours: ourPayment, provider: providerPayment });
    } else {
      result.matched.push(ourPayment);
    }
  }

  for (const ourPayment of ours) {
    if (!providerByReference.has(ourPayment.reference)) result.missingInProviderReport.push(ourPayment);
  }

  return result;
}

export async function loadOurSuccessfulTopups(db: Db, date: string): Promise<PaymentRecord[]> {
  const result = await db.query<PaymentRecord>(
    `SELECT provider_reference AS reference, amount_minor AS "amountMinor", currency
     FROM topups
     WHERE status = 'succeeded'
       AND (succeeded_at AT TIME ZONE 'UTC')::date = $1::date
     ORDER BY provider_reference`,
    [date]
  );
  return result.rows;
}

export function hasMismatches(result: ReconciliationResult): boolean {
  return (
    result.missingInOurDb.length > 0 ||
    result.missingInProviderReport.length > 0 ||
    result.amountMismatches.length > 0
  );
}

function formatMoney(amountMinor: number, currency: Currency): string {
  const whole = Math.trunc(amountMinor / 100);
  const fraction = String(amountMinor % 100).padStart(2, "0");
  return `${currency} ${whole}.${fraction}`;
}

export function formatReport(date: string, result: ReconciliationResult): string {
  const lines: string[] = [];
  lines.push(`Reconciliation report for ${date}`);
  lines.push("=".repeat(60));
  lines.push(`Matched:                      ${result.matched.length}`);
  lines.push(`Missing in our database:      ${result.missingInOurDb.length}`);
  lines.push(`Missing in provider report:   ${result.missingInProviderReport.length}`);
  lines.push(`Amount/currency mismatches:   ${result.amountMismatches.length}`);

  if (result.missingInOurDb.length > 0) {
    lines.push("", "Provider has these, we don't (possible missed/failed webhook; customer paid but wasn't credited):");
    for (const p of result.missingInOurDb) lines.push(`  - ${p.reference}  ${formatMoney(p.amountMinor, p.currency)}`);
  }

  if (result.missingInProviderReport.length > 0) {
    lines.push("", "We have these, provider doesn't (possible forged/mistaken credit, or provider-side timing):");
    for (const p of result.missingInProviderReport) {
      lines.push(`  - ${p.reference}  ${formatMoney(p.amountMinor, p.currency)}`);
    }
  }

  if (result.amountMismatches.length > 0) {
    lines.push("", "Amounts differ:");
    for (const m of result.amountMismatches) {
      lines.push(
        `  - ${m.reference}  ours ${formatMoney(m.ours.amountMinor, m.ours.currency)}  ` +
          `provider ${formatMoney(m.provider.amountMinor, m.provider.currency)}`
      );
    }
  }

  lines.push("", hasMismatches(result) ? "RESULT: MISMATCHES FOUND - investigate before closing the day." : "RESULT: OK");
  return lines.join("\n");
}
