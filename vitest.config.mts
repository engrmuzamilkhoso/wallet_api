import { defineConfig } from "vitest/config";

process.env.TEST_DATABASE_URL ??= "postgres://wallet:wallet@localhost:5434/wallet_test";

export default defineConfig({
  test: {
    globalSetup: "./tests/global-setup.ts",
    env: { DATABASE_URL: process.env.TEST_DATABASE_URL, WEBHOOK_SECRET: "test_webhook_secret" },
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
