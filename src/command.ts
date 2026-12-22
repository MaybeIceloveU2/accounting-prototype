import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { APP_ROLE } from "./db/app-role.ts";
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
    const db = drizzle(pool);
    const { rows: [table] } = await db.execute<{ owned: boolean }>(sql`
      SELECT pg_has_role(relowner, 'MEMBER') AS owned FROM pg_class WHERE oid = to_regclass('public.journal_entries')`);
    // The owner can switch off the triggers that protect the ledger.
    if (table?.owned) throw new Error(`DATABASE_URL must use the role ${APP_ROLE}, not the owner of the database`);
    await work(db);
  } catch (error) {
    // Drizzle puts the query and its values in the message, so show only the cause.
    const { message, cause } = error as Error;
    fail(cause instanceof Error ? cause.message : message);
  } finally {
    await pool.end();
  }
}
