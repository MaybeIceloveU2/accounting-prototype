import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { refuseOwner } from "./db/role-check.ts";
import type { Db } from "./ledger.ts";

export function fail(message: string) {
  console.error(message);
  process.exitCode = 1;
}

/** Runs a command line tool against the database of a setting, and always closes the connection. */
async function connect(setting: "DATABASE_URL" | "OWNER_DATABASE_URL", work: (db: Db) => Promise<void>): Promise<void> {
  const connectionString = process.env[setting];
  if (!connectionString) return fail(`${setting} is not set`);
  const pool = new pg.Pool({ connectionString });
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

export const withDatabase = (work: (db: Db) => Promise<void>): Promise<void> =>
  connect("DATABASE_URL", async (db) => {
    await refuseOwner(db);
    await work(db);
  });

/** Only for managing users, which the role of the app may not do. */
export const withOwnerDatabase = (work: (db: Db) => Promise<void>): Promise<void> => connect("OWNER_DATABASE_URL", work);
