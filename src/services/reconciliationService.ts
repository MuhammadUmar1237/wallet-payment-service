import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import { Currency } from "../config";
import { getPool } from "../db/pool";
import { ValidationError } from "../errors";
import { ProviderReportInput, providerReportSchema } from "../schemas/validation";

const reportFromModule = path.resolve(
  __dirname,
  "..",
  "..",
  "data",
  "provider_report.json"
);
const reportFromCwd = path.resolve(process.cwd(), "data", "provider_report.json");

export const DEFAULT_PROVIDER_REPORT_PATH = fs.existsSync(reportFromModule)
  ? reportFromModule
  : reportFromCwd;

export function loadProviderReport(reportPath: string = DEFAULT_PROVIDER_REPORT_PATH): ProviderReportInput {
  if (!fs.existsSync(reportPath)) {
    throw new ValidationError("REPORT_NOT_FOUND", `Provider report file not found: ${reportPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(reportPath, "utf-8"));
  return providerReportSchema.parse(raw);
}

const PROVIDER_SUCCESS_STATUSES = new Set(["SUCCEEDED", "SUCCESS", "COMPLETED", "PAID"]);

export async function reconcilePayments(
  providerReport: ProviderReportInput,
  pool: Pool = getPool()
) {
  const validated = providerReportSchema.parse(providerReport);

  const [successfulRes, allTopupsRes] = await Promise.all([
    pool.query<{
      id: string;
      user_id: string;
      provider_reference: string;
      amount: number;
      currency: Currency;
      status: string;
    }>(
      `
      SELECT id, user_id, provider_reference, amount, currency, status
      FROM topups
      WHERE payment_succeeded = TRUE
      ORDER BY created_at ASC
      `
    ),
    pool.query<{
      provider_reference: string;
      status: string;
    }>(`SELECT provider_reference, status FROM topups`),
  ]);

  const systemByRef = new Map(
    successfulRes.rows.map((row) => [row.provider_reference, row])
  );
  const allTopupsStatusByRef = new Map(
    allTopupsRes.rows.map((row) => [row.provider_reference, row.status])
  );

  const providerByRef = new Map<string, (typeof validated.payments)[number]>();
  for (const item of validated.payments) {
    if (PROVIDER_SUCCESS_STATUSES.has(item.status.toUpperCase())) {
      providerByRef.set(item.provider_reference, item);
    }
  }

  const missingInSystem: Array<Record<string, unknown>> = [];
  const missingInProvider: Array<Record<string, unknown>> = [];
  const amountMismatches: Array<Record<string, unknown>> = [];
  let matchedCount = 0;

  for (const [ref, provRecord] of providerByRef.entries()) {
    const sysRecord = systemByRef.get(ref);
    if (!sysRecord) {
      missingInSystem.push({
        provider_reference: ref,
        provider_amount: provRecord.amount,
        currency: provRecord.currency,
        system_status: allTopupsStatusByRef.get(ref) ?? "NOT_FOUND",
      });
      continue;
    }

    const sysAmount = Number(sysRecord.amount);
    if (provRecord.amount !== sysAmount || provRecord.currency !== sysRecord.currency) {
      amountMismatches.push({
        provider_reference: ref,
        user_id: sysRecord.user_id,
        provider_amount: provRecord.amount,
        system_amount: sysAmount,
        difference: provRecord.amount - sysAmount,
        provider_currency: provRecord.currency,
        system_currency: sysRecord.currency,
      });
    } else {
      matchedCount += 1;
    }
  }

  for (const [ref, sysRecord] of systemByRef.entries()) {
    if (!providerByRef.has(ref)) {
      missingInProvider.push({
        provider_reference: ref,
        user_id: sysRecord.user_id,
        system_amount: Number(sysRecord.amount),
        currency: sysRecord.currency,
        system_status: sysRecord.status,
      });
    }
  }

  return {
    report_date: validated.report_date ?? null,
    summary: {
      total_provider_payments: providerByRef.size,
      total_system_successful_topups: systemByRef.size,
      matched_count: matchedCount,
      missing_in_system_count: missingInSystem.length,
      missing_in_provider_count: missingInProvider.length,
      amount_mismatch_count: amountMismatches.length,
    },
    missing_in_system: missingInSystem,
    missing_in_provider: missingInProvider,
    amount_mismatches: amountMismatches,
  };
}
