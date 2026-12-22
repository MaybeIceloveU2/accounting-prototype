import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isNotNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, expect, test } from "vitest";
import { journalEntries, periods } from "../src/db/schema";
import { importDocuments } from "../src/import/documents";
import { importAccounts, openYear } from "../src/import/setup";
import { closePeriod } from "../src/ledger";
import { pool, resetDatabase } from "./db";
import { testDatabaseUrl } from "./test-database-url";

const db = drizzle(pool);
const fixture = (name: string) => readFileSync(`test/fixtures/${name}.csv`);
const closedMonths = () => db.$count(periods, isNotNull(periods.closedAt));

function run(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["src/close/cli.ts", ...args], {
    encoding: "utf8", env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
  });
  return { status, stdout, stderr };
}

beforeEach(async () => {
  await resetDatabase();
  await importAccounts(db, fixture("accounts"), { commit: true });
  await openYear(db, "2025");
  await importDocuments(db, fixture("statement-documents"), { commit: true });
});
afterAll(() => pool.end());

test("closes a month only with --commit", async () => {
  expect(run("month", "2568-01")).toMatchObject({ status: 0, stderr: "", stdout: expect.stringContaining("Preview only") });
  expect(await closedMonths()).toBe(0);
  expect(run("month", "2568-01", "--commit")).toMatchObject({ status: 0, stderr: "", stdout: expect.stringContaining("Closed.") });
  expect(await closedMonths()).toBe(1);
});

test("shows the closing entry of a year before it is saved", async () => {
  for (let month = 1; month <= 11; month += 1) await closePeriod(db, `2025-${String(month).padStart(2, "0")}-01`);
  const entries = await db.$count(journalEntries);

  const preview = run("year", "2568");
  expect(preview).toMatchObject({ status: 0, stderr: "" });
  expect(preview.stdout).toMatch(/4000 +20000\.00 +0\.00/);
  expect(preview.stdout).toMatch(/3100 +0\.00 +7000\.00/);
  expect(preview.stdout).toContain("cannot be undone");
  expect([await closedMonths(), await db.$count(journalEntries)]).toEqual([11, entries]);

  expect(run("year", "2568", "--commit")).toMatchObject({ status: 0, stderr: "" });
  expect([await closedMonths(), await db.$count(journalEntries)]).toEqual([12, entries + 1]);
});

test("explains why something cannot be closed", () => {
  expect(run("month", "2568-02", "--commit")).toMatchObject({ status: 1, stderr: expect.stringContaining("close earlier periods") });
  expect(run("year", "2568")).toMatchObject({ status: 1, stderr: expect.stringContaining("close earlier periods") });
  expect(run("year", "68")).toMatchObject({ status: 1, stderr: expect.stringContaining("Invalid year: 68") });
});

test.each([[[]], [["month"]], [["day", "2568-01"]], [["month", "2568-01", "--comit"]]])("explains its use for %j", (args) =>
  expect(run(...args)).toMatchObject({ status: 1, stderr: expect.stringContaining("Usage") }));
