import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

const migrationsDir = path.join(__dirname, "..", "migrations");

export async function runMigrations(connectionString: string): Promise<string[]> {
  const client = new Client({ connectionString });
  await client.connect();
  const applied: string[] = [];

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const done = await client.query<{ filename: string }>("SELECT filename FROM schema_migrations");
    const alreadyApplied = new Set(done.rows.map((row) => row.filename));

    const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();

    for (const filename of files) {
      if (alreadyApplied.has(filename)) continue;

      const sql = await readFile(path.join(migrationsDir, filename), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [filename]);
        await client.query("COMMIT");
        applied.push(filename);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${filename} failed: ${String(error)}`);
      }
    }
  } finally {
    await client.end();
  }

  return applied;
}
