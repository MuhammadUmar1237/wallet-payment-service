import "dotenv/config";

export const SUPPORTED_CURRENCIES = ["USD", "NGN"] as const;
export type Currency = (typeof SUPPORTED_CURRENCIES)[number];

export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl:
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/wallet_system",
  webhookSecret:
    process.env.WEBHOOK_SECRET ?? "dev_provider_webhook_secret_key",
};
