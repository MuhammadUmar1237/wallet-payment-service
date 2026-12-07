import { closePool, initDb } from "../src/db/pool";
import {
  DEFAULT_PROVIDER_REPORT_PATH,
  loadProviderReport,
  reconcilePayments,
} from "../src/services/reconciliationService";

async function main(): Promise<void> {
  const reportArgIndex = process.argv.indexOf("--report");
  const reportPath =
    reportArgIndex !== -1 && process.argv[reportArgIndex + 1]
      ? process.argv[reportArgIndex + 1]!
      : DEFAULT_PROVIDER_REPORT_PATH;

  await initDb();
  const report = loadProviderReport(reportPath);
  const result = await reconcilePayments(report);

  console.log("=== Daily Reconciliation Report ===");
  console.log(JSON.stringify(result, null, 2));
}

main()
  .catch((error) => {
    console.error("Reconciliation failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
