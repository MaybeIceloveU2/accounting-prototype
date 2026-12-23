import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { addUser } from "../auth/users.ts";
import { setAppPassword } from "../db/app-role.ts";
import { importDocuments } from "../import/documents.ts";
import { importJournal } from "../import/journal.ts";
import { importRates } from "../import/rates.ts";
import { importAccounts, importOpening, openYear } from "../import/setup.ts";
import { closePeriod, type Db } from "../ledger.ts";

/** Everybody can read this password, so the demo holds nothing but invented data and only this computer can open it. */
export const DEMO_PASSWORD = "demo password";
export const DEMO_USERS = [{ username: "malee", role: "editor" }, { username: "somchai", role: "viewer" }] as const;

const MARK = "Invented data, made by npm run demo";

const read = (name: string) => readFileSync(`demo/data/${name}.csv`);

async function fill(db: Db): Promise<void> {
  const commit = { commit: true };
  const opening = { date: "2025-12-31", balances: read("opening-balances"), documents: read("opening-documents") };
  const steps = [
    () => importAccounts(db, read("accounts"), commit),
    () => importOpening(db, opening, commit),
    async () => { await openYear(db, "2026"); return { errors: [] }; },
    () => importRates(db, readFileSync("docs/tax-rates.csv"), commit),
    () => importDocuments(db, read("documents"), commit),
    () => importJournal(db, read("journal"), commit),
  ];
  for (const step of steps) {
    const { errors: [error] } = await step();
    if (error) throw new Error(`The demo data is wrong on line ${error.line}: ${error.message}`);
  }
  for (const month of ["2025-12-01", "2026-01-01"]) await closePeriod(db, month);
  for (const user of DEMO_USERS) await addUser(db, { ...user, password: DEMO_PASSWORD });
}

/**
 * Fills an empty database with the demo, or leaves an earlier demo as it is. It never deletes anything,
 * and refuses every other database, because invented entries could not be removed from a real ledger.
 */
export async function prepareDemo(ownerUrl: string, appUrl: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: ownerUrl });
  const db = drizzle(pool);
  try {
    const { rows: [found] } = await db.execute<{ name: string; mark: string | null; is_empty: boolean }>(sql`
      SELECT datname AS name, shobj_description(oid, 'pg_database') AS mark,
        NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace) AS is_empty
      FROM pg_database WHERE datname = current_database()`);
    const { name, mark, is_empty: isEmpty } = found!;
    if (!name.endsWith("_demo")) throw new Error(`${name} is not a demo database`);
    if (mark === MARK) return;
    if (!isEmpty) throw new Error(`${name} was not made by the demo, or making it was interrupted. Start again with: npm run demo:reset`);

    await migrate(db, { migrationsFolder: "drizzle" });
    await setAppPassword(ownerUrl, appUrl);
    await fill(db);
    await db.execute(sql.raw(`COMMENT ON DATABASE ${pg.escapeIdentifier(name)} IS ${pg.escapeLiteral(MARK)}`));
  } finally {
    await pool.end();
  }
}
