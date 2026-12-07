import { z } from "zod";

export const currencySchema = z.enum(["USD", "NGN"]);

const positiveWholeNumber = z
  .number({
    required_error: "Amount is required",
    invalid_type_error: "Amount must be a whole integer",
  })
  .int("Amount must be a whole integer (decimals/floats are not allowed)")
  .positive("Amount must be greater than zero")
  .safe();

const nonNegativeWholeNumber = z
  .number({
    invalid_type_error: "Initial balance must be a whole integer",
  })
  .int("Initial balance must be a whole integer (decimals/floats are not allowed)")
  .nonnegative("Initial balance cannot be negative")
  .safe();

export const createWalletSchema = z
  .object({
    user_id: z.string().trim().min(1).max(100),
    currency: currencySchema,
    initial_balance: nonNegativeWholeNumber.default(0),
  })
  .strict();

export const transferSchema = z
  .object({
    sender_id: z.string().trim().min(1).max(100),
    receiver_id: z.string().trim().min(1).max(100),
    amount: positiveWholeNumber,
    currency: currencySchema,
  })
  .strict();

export const createTopupSchema = z
  .object({
    user_id: z.string().trim().min(1).max(100),
    amount: positiveWholeNumber,
    currency: currencySchema,
  })
  .strict();

export const providerWebhookSchema = z.object({
  event_id: z.string().trim().min(1).max(150),
  event_type: z.enum(["payment.succeeded", "payment.refunded"]),
  provider_reference: z.string().trim().min(1).max(150),
  amount: positiveWholeNumber,
  currency: currencySchema,
});

export const providerReportItemSchema = z.object({
  provider_reference: z.string().trim().min(1),
  amount: positiveWholeNumber,
  currency: currencySchema,
  status: z.string().trim().min(1).default("SUCCEEDED"),
});

export const providerReportSchema = z
  .object({
    report_date: z.string().optional(),
    payments: z.array(providerReportItemSchema),
  })
  .strict();

export type CreateWalletInput = z.infer<typeof createWalletSchema>;
export type TransferInput = z.infer<typeof transferSchema>;
export type CreateTopupInput = z.infer<typeof createTopupSchema>;
export type ProviderWebhookInput = z.infer<typeof providerWebhookSchema>;
export type ProviderReportInput = z.infer<typeof providerReportSchema>;
