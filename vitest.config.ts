import { defineConfig } from "vitest/config";

// DB-backed tests run only when TEST_DATABASE_URL points at a migrated Postgres
// (migrate with api-protocol's `npm run db:migrate`, which owns the schema).
export default defineConfig({
  test: {
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://unused/unused",
      MASTER_KEY: "dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLWxvbmchISE=",
      HL_NETWORK: "Testnet",
      ACCOUNT_FACTORY_ADDRESS: "0x00000000000000000000000000000000000fAc70",
      LOG_LEVEL: "error",
    },
  },
});
