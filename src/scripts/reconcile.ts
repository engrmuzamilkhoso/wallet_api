import { readFile } from "node:fs/promises";
import { pool } from "../db";
import { formatReport, hasMismatches, loadOurSuccessfulTopups, providerReportSchema, reconcile } from "../reconciliation";

async function main(): Promise<number> {
  const reportPath = process.argv[2] ?? "data/provider-report.json";

  const parsed = providerReportSchema.safeParse(JSON.parse(await readFile(reportPath, "utf8")));
  if (!parsed.success) {
    console.error(`Invalid provider report ${reportPath}:`, parsed.error.issues);
    return 2;
  }
  const report = parsed.data;

  const ours = await loadOurSuccessfulTopups(pool, report.date);
  const result = reconcile(ours, report.payments);

  console.log(formatReport(report.date, result));
  return hasMismatches(result) ? 1 : 0;
}

main()
  .then((exitCode) => {
    process.exitCode = exitCode;
  })
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 2;
  })
  .finally(() => pool.end());
