import { Pool, types } from "pg";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL is not set. Did you create the .env file?");
}

types.setTypeParser(types.builtins.INT8, (value: string): number => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`BIGINT value ${value} is outside JavaScript's safe integer range`);
  }
  return parsed;
});

export const pool = new Pool({ connectionString: databaseUrl, max: 10 });

export type Db = Pick<Pool, "query">;
