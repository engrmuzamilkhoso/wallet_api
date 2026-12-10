import { app } from "./app";
import { pool } from "./db";
import { processPendingWebhookEvents } from "./webhooks";

const port = Number(process.env.PORT ?? 3000);

async function main(): Promise<void> {
  await pool.query("SELECT 1");
  console.log("Connected to PostgreSQL");

  await processPendingWebhookEvents();
  setInterval(() => {
    processPendingWebhookEvents().catch((error: unknown) => console.error("Webhook sweep failed", error));
  }, 10_000);

  app.listen(port, () => {
    console.log(`Server listening on http://localhost:${port}`);
  });
}

main().catch((error: unknown) => {
  console.error("Failed to start server:", error);
  process.exit(1);
});
