import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import type { Db } from "./ledger.ts";

export function fail(message: string) {
  console.error(message);
  process.exitCode = 1;
}

/** Runs a command line tool against DATABASE_URL and always closes the connection. */
export async function withDatabase(work: (db: Db) => Promise<void>): Promise<void> {
  if (!process.env.DATABASE_URL) return fail("DATABASE_URL is not set");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await work(drizzle(pool));
  } catch (error) {
    // Drizzle puts the query and its values in the message, so show only the cause.
    const { message, cause } = error as Error;
    fail(cause instanceof Error ? cause.message : message);
  } finally {
    await pool.end();
  }
}
