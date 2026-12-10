import { Client } from "pg";
import { runMigrations } from "../src/migrate";

export default async function setup(): Promise<void> {
  const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL is not set (see vitest.config.mts)");

  const url = new URL(TEST_DATABASE_URL);
  const databaseName = url.pathname.slice(1);
  if (!/^[a-z_][a-z0-9_]*$/.test(databaseName)) throw new Error(`Unexpected test database name ${databaseName}`);

  url.pathname = "/postgres";
  const admin = new Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [databaseName]);
    if (exists.rowCount === 0) await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }

  await runMigrations(TEST_DATABASE_URL);
}
