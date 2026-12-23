import { readFileSync } from "node:fs";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterEach, beforeEach, expect, test } from "vitest";
import { prepareDemo } from "../src/demo/prepare";
import { outstanding } from "../src/documents";
import { importDocuments } from "../src/import/documents";
import { formatMoney } from "../src/money";
import { balanceSheet } from "../src/report/statements";
import { vatReport, withholdingReport } from "../src/report/tax";
import { pool } from "./db";
import { appDatabaseUrl, testDatabaseUrl } from "./test-database-url";

const NAME = "accounting_test_demo";
const urlOf = (url: string, name: string) => Object.assign(new URL(url), { pathname: `/${name}` }).href;
const owner = urlOf(testDatabaseUrl(), NAME);
let demo: pg.Pool;
let db: NodePgDatabase;

beforeEach(async () => {
  await pool.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
  await pool.query(`CREATE DATABASE ${NAME}`);
  demo = new pg.Pool({ connectionString: owner });
  db = drizzle(demo);
});
afterEach(async () => {
  await demo.end();
  // A pool ends before its connections have closed. Without FORCE, the drop waits for them instead of breaking them.
  await pool.query(`DROP DATABASE ${NAME}`);
});

const tables = async (database: pg.Pool) =>
  (await database.query("SELECT count(*)::int AS count FROM pg_class WHERE relnamespace = 'public'::regnamespace")).rows[0].count as number;

// S7
test("refuses a database that is not named as a demo", async () => {
  const before = await pool.query("SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM accounts) AS accounts");
  await expect(prepareDemo(testDatabaseUrl(), appDatabaseUrl())).rejects.toThrow("accounting_test is not a demo database");
  const after = await pool.query("SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM accounts) AS accounts");
  expect(after.rows).toEqual(before.rows);
});

// S7
test("refuses a database with the name of a demo that holds something else", async () => {
  await demo.query("CREATE TABLE real_data (id int)");
  await expect(prepareDemo(owner, appDatabaseUrl())).rejects.toThrow(`${NAME} was not made by the demo`);
  expect(await tables(demo)).toBe(1);
});

test("fills an empty database once, and keeps what a visitor saved", async () => {
  await prepareDemo(owner, appDatabaseUrl());
  const saved = await importDocuments(db, readFileSync("demo/try/documents.csv"), { commit: true });
  expect(saved).toMatchObject({ committed: true, saved: 3, errors: [] });

  await prepareDemo(owner, appDatabaseUrl());
  expect(await importDocuments(db, readFileSync("demo/try/documents.csv"), { commit: false })).toMatchObject({ saved: 0, skipped: 3 });
}, 20_000);

test("gives an earlier demo the migrations that came later", async () => {
  await prepareDemo(owner, appDatabaseUrl());
  const remove = "DELETE FROM drizzle.__drizzle_migrations WHERE id = (SELECT max(id) FROM drizzle.__drizzle_migrations)";
  await demo.query(remove);
  // The last migration was already applied, so running it again shows that it was found to be missing.
  await expect(prepareDemo(owner, appDatabaseUrl())).rejects.toThrow("Failed query");
}, 20_000);

// Worked out by hand from the files in demo/data.
test("has data in which every report agrees, with examples of warnings and errors", async () => {
  await prepareDemo(owner, appDatabaseUrl());

  const { assets, liabilities, equity, openProfit, difference } = await balanceSheet(db, "2026-03-31");
  expect([assets.total, liabilities.total, equity.total, openProfit, difference].map(formatMoney))
    .toEqual(["471055.51", "59186.01", "378100.00", "33769.50", "0.00"]);
  expect(Object.fromEntries((await outstanding(db, "2026-03-31")).map(({ number, amount }) => [number, amount]))).toEqual({
    "INV-6902-001": "64200.00", "INV-6903-001": "101650.00", "INV-6903-002": "30495.01",
    "BL-6901-04": "1605.00", "BL-6903-01": "44940.00", "BL-6903-02": "2996.00",
  });

  const warnings: string[] = [];
  for (const month of ["2026-01-01", "2026-02-01", "2026-03-01"]) {
    const { output, input } = await vatReport(db, month);
    const { byCustomers, fromVendors } = await withholdingReport(db, month);
    for (const side of [output, input, byCustomers, fromVendors]) {
      expect(formatMoney(side.difference)).toBe("0.00");
      warnings.push(...side.rows.flatMap((row) => row.warnings.map((warning) => `${row.number}: ${warning}`)));
    }
  }
  expect(warnings).toEqual([
    "RC-6901-001: the base is unknown, because INV-6811-018 is an opening document",
    "PV-6901-02: the base is unknown, because BL-6812-07 is an opening document",
    "INV-6903-002: differs by 0.01 from standard 7.00%, which is 1995.00",
  ]);

  const wrong = await importDocuments(db, readFileSync("demo/try/documents-with-errors.csv"), { commit: false });
  expect(wrong.errors.map(({ line }) => line)).toEqual([2, 3, 4]);
}, 20_000);
