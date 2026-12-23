import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { withDatabase } from "../src/command";
import { setAppPassword } from "../src/db/app-role";
import { documents } from "../src/db/schema";
import { voidDocument } from "../src/documents";
import { importDocuments } from "../src/import/documents";
import { importJournal } from "../src/import/journal";
import { importRates } from "../src/import/rates";
import { importAccounts, importOpening, openYear } from "../src/import/setup";
import { closePeriod, closeYear } from "../src/ledger";
import { parseMoney } from "../src/money";
import { saveNote } from "../src/reconcile/notes";
import { pool, resetDatabase } from "./db";
import { appDatabaseUrl, testDatabaseUrl } from "./test-database-url";

const appPool = new pg.Pool({ connectionString: appDatabaseUrl() });
const app = drizzle(appPool);
const fixture = (name: string) => readFileSync(`test/fixtures/${name}.csv`);
const commit = { commit: true };

beforeEach(resetDatabase);
afterAll(() => Promise.all([pool.end(), appPool.end()]));

describe("the role of the app", () => {
  test("can do everything the app does", async () => {
    await importAccounts(app, fixture("accounts"), commit);
    const opening = { date: "2024-12-31", balances: fixture("opening-balances"), documents: new TextEncoder().encode(
      fixture("opening-documents").toString().replaceAll("/2568", "/2567"),
    ) };
    expect((await importOpening(app, opening, commit)).errors).toEqual([]);
    await openYear(app, "2025");
    expect((await importDocuments(app, fixture("statement-documents"), commit)).errors).toEqual([]);
    const journal = new TextEncoder().encode("reference,date,description,account_code,debit,credit\nJ,01/02/2568,x,5000,1,\nJ,01/02/2568,x,1000,,1");
    expect((await importJournal(app, journal, commit)).errors).toEqual([]);
    expect((await importRates(app, readFileSync("docs/tax-rates.csv"), commit)).errors).toEqual([]);
    expect((await importRates(app, readFileSync("docs/tax-rates.csv"), commit)).errors).toEqual([]);
    const [receipt] = await app.select().from(documents).where(eq(documents.number, "R-G3"));
    await voidDocument(app, receipt!.id, { entryDate: "2025-02-01", description: "void" });

    await saveNote(app, "INV-1", [{ accountCode: "4000", difference: parseMoney("1") }], { cause: "timing", note: "x" });

    await closePeriod(app, "2024-12-01");
    for (let month = 1; month <= 11; month += 1) await closePeriod(app, `2025-${String(month).padStart(2, "0")}-01`);
    expect(await closeYear(app, "2025")).toBeTypeOf("bigint");
  });

  // S5. Every table is listed, so a new one needs a decision here.
  test("has only the privileges it needs", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS table,
        (SELECT string_agg(p, ' ' ORDER BY p) FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES','MAINTAIN']) p
          WHERE has_table_privilege('accounting_app', c.oid, p)) AS privileges,
        (SELECT string_agg(a.attname, ' ' ORDER BY a.attname) FROM pg_attribute a
          WHERE a.attrelid = c.oid AND a.attnum > 0 AND has_column_privilege('accounting_app', c.oid, a.attnum, 'UPDATE')) AS updates
      FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY c.relname`);
    const readAndAdd = "INSERT SELECT";
    expect(rows).toEqual([
      { table: "accounts", privileges: readAndAdd, updates: null },
      { table: "audit_log", privileges: null, updates: null },
      { table: "documents", privileges: readAndAdd, updates: "id" },
      { table: "journal_entries", privileges: "INSERT MAINTAIN SELECT", updates: null },
      { table: "journal_lines", privileges: readAndAdd, updates: null },
      { table: "partners", privileges: readAndAdd, updates: "id" },
      { table: "periods", privileges: readAndAdd, updates: "closed_at" },
      { table: "reconciliation_notes", privileges: readAndAdd, updates: null },
      { table: "sessions", privileges: "DELETE INSERT SELECT", updates: null },
      { table: "settlements", privileges: readAndAdd, updates: null },
      { table: "tax_rates", privileges: "DELETE INSERT SELECT", updates: null },
      { table: "users", privileges: "SELECT", updates: "failed_logins locked_until" },
    ]);
  });

  test("is no superuser, owns nothing and belongs to no other role", async () => {
    const { rows } = await pool.query(`
      SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication,
        (SELECT count(*)::int FROM pg_class WHERE relowner = r.oid) AS owned,
        (SELECT count(*)::int FROM pg_auth_members WHERE member = r.oid) AS memberships
      FROM pg_roles r WHERE rolname = 'accounting_app'`);
    expect(rows).toEqual([{
      rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false, rolreplication: false, owned: 0, memberships: 0,
    }]);
  });

  test.each([
    "SET session_replication_role = replica",
    "ALTER TABLE journal_entries DISABLE TRIGGER ALL",
    "DROP TRIGGER journal_entries_immutable ON journal_entries",
    "UPDATE journal_entries SET description = 'x'",
    "DELETE FROM journal_lines",
    "TRUNCATE journal_entries CASCADE",
    "UPDATE accounts SET type = 'asset'",
    "UPDATE partners SET name = 'x'",
    "CREATE TABLE x ()",
  ])("cannot run: %s", async (statement) => {
    await expect(appPool.query(statement)).rejects.toMatchObject({ code: "42501" });
  });
});

describe("tables that hide the real ones", () => {
  // PostgreSQL looks for temporary tables first, unless a function sets its own search path.
  test("cannot make a closed period look open", async () => {
    await importAccounts(app, fixture("accounts"), commit);
    await openYear(app, "2025");
    await closePeriod(app, "2025-01-01");
    const client = await appPool.connect();
    try {
      await client.query("BEGIN; CREATE TEMP TABLE periods (month date, closed_at timestamptz); INSERT INTO pg_temp.periods VALUES ('2025-01-01', NULL)");
      await expect(client.query("INSERT INTO public.journal_entries (entry_date, description, total) VALUES ('2025-01-15', 'x', 5)"))
        .rejects.toThrow("is closed");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("cannot make an unbalanced entry look balanced", async () => {
    await importAccounts(app, fixture("accounts"), commit);
    await openYear(app, "2025");
    const client = await appPool.connect();
    try {
      await client.query(`BEGIN; CREATE TEMP TABLE journal_lines (LIKE public.journal_lines);
        INSERT INTO public.journal_entries (entry_date, description, total) VALUES ('2025-01-15', 'x', 5);
        INSERT INTO pg_temp.journal_lines SELECT max(id), 1, 1, 5, 0 FROM public.journal_entries;
        INSERT INTO pg_temp.journal_lines SELECT max(id), 2, 2, 0, 5 FROM public.journal_entries`);
      await expect(client.query("COMMIT")).rejects.toThrow();
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("every function of the ledger sets its search path, with temporary tables last", async () => {
    const { rows } = await pool.query(`
      SELECT p.proname FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace
        AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
        AND NOT coalesce(p.proconfig, '{}') @> ARRAY['search_path=pg_catalog, public, pg_temp']`);
    expect(rows).toEqual([]);
  });
});

describe("the connection of the app", () => {
  const stopped = async (url: string) => {
    const previous = process.env.DATABASE_URL;
    let ran = false;
    process.env.DATABASE_URL = url;
    try {
      await withDatabase(async () => { ran = true; });
    } finally {
      process.env.DATABASE_URL = previous;
      process.exitCode = undefined;
    }
    return !ran;
  };

  test("refuses the owner of the database, who could switch the rules off", async () => {
    expect(await stopped(testDatabaseUrl())).toBe(true);
    expect(await stopped(appDatabaseUrl())).toBe(false);
  });

  test("takes its password only from a URL that names the role of the app", async () => {
    await expect(setAppPassword(testDatabaseUrl(), testDatabaseUrl())).rejects.toThrow("DATABASE_URL must use the role accounting_app");
    const url = new URL(appDatabaseUrl());
    url.password = "";
    await expect(setAppPassword(testDatabaseUrl(), url.href)).rejects.toThrow("DATABASE_URL has no password");
  });
});
