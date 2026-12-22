import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { reconciliationNotes } from "../src/db/schema";
import { importDocuments } from "../src/import/documents";
import { importAccounts, importOpening, openYear } from "../src/import/setup";
import { pool, resetDatabase } from "./db";
import { testDatabaseUrl } from "./test-database-url";

const db = drizzle(pool);
const fixture = (name: string) => readFileSync(`test/fixtures/${name}.csv`);
const BALANCES = "test/fixtures/their-balances.csv";
const LEDGER = "test/fixtures/their-ledger.csv";
const folder = mkdtempSync(join(tmpdir(), "reconcile-"));

/** Writes a changed copy of a sample file. */
function changed(path: string, from: string, to: string) {
  const text = readFileSync(path, "utf8");
  expect(text).toContain(from);
  const copy = join(folder, `${Math.random()}.csv`);
  writeFileSync(copy, text.replace(from, to));
  return copy;
}

function run(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["src/reconcile/cli.ts", ...args], {
    encoding: "utf8", env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
  });
  return { status, stdout, stderr };
}

beforeAll(async () => {
  await resetDatabase();
  await importAccounts(db, fixture("accounts"), { commit: true });
  await importOpening(
    db, { date: "2025-12-31", balances: fixture("opening-balances"), documents: fixture("opening-documents") }, { commit: true },
  );
  await openYear(db, "2026");
  expect((await importDocuments(db, fixture("documents"), { commit: true })).errors).toEqual([]);
});
beforeEach(async () => {
  await pool.query("BEGIN; SET LOCAL session_replication_role = replica; TRUNCATE reconciliation_notes; COMMIT");
});
afterAll(() => pool.end());

test("says so when the books agree", () => {
  const { status, stdout, stderr } = run("2569-01", BALANCES, LEDGER);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  expect(stdout).toContain("2026-01-31");
  expect(stdout).toContain("No differences.");
});

test("points at the document, its accounts and both amounts", () => {
  const ledger = changed(LEDGER, 'INV-002,2100,,35.00', 'INV-002,2100,,35.01');
  const { status, stdout } = run("2569-01", BALANCES, ledger);
  expect(status).toBe(0);
  expect(stdout).toMatch(/INV-002: the amounts differ/);
  expect(stdout).toMatch(/2100 +-35\.00 +-35\.01 +0\.01/);
  // Their trial balance still has 35.00, so it does not follow their ledger.
  expect(stdout).toMatch(/Account 2100: 0\.00 in total, 0\.01 from documents, -0\.01 not explained/);
  expect(stdout).toContain("Documents that differ: 1. Accounts with an unexplained part: 1. Without a cause: 2.");
});

test("keeps showing a difference that has a cause", async () => {
  const ledger = changed(LEDGER, 'INV-002,2100,,35.00', 'INV-002,2100,,35.01');
  expect(run("explain", "2569-01", BALANCES, ledger, "INV-002", "method", "ปัดเศษต่อบรรทัด")).toMatchObject({ status: 0, stderr: "" });
  expect(run("explain", "2569-01", BALANCES, ledger, "account:2100", "their_error", "พิมพ์ผิด")).toMatchObject({ status: 0 });
  expect(await db.$count(reconciliationNotes)).toBe(2);

  const { stdout } = run("2569-01", BALANCES, ledger);
  expect(stdout).toContain("INV-002: the amounts differ");
  expect(stdout).toContain("Cause: method. ปัดเศษต่อบรรทัด");
  expect(stdout).toContain("Cause: their_error. พิมพ์ผิด");
  expect(stdout).toContain("Documents that differ: 1. Accounts with an unexplained part: 1. Without a cause: 0.");

  const worse = changed(LEDGER, 'INV-002,2100,,35.00', 'INV-002,2100,,35.02');
  const later = run("2569-01", BALANCES, worse).stdout;
  expect(later).toContain("The amounts have changed since this cause: method. ปัดเศษต่อบรรทัด");
  expect(later).toContain("Without a cause: 2.");
});

test("refuses to explain something that does not differ, or with an unknown cause", async () => {
  expect(run("explain", "2569-01", BALANCES, LEDGER, "INV-002", "method", "x")).toMatchObject({
    status: 1, stderr: expect.stringContaining("INV-002 does not differ"),
  });
  expect(run("explain", "2569-01", BALANCES, LEDGER, "account:2100", "method", "x")).toMatchObject({
    status: 1, stderr: expect.stringContaining("Account 2100 has nothing unexplained"),
  });
  expect(run("explain", "2569-01", BALANCES, LEDGER, "INV-002", "luck", "x")).toMatchObject({
    status: 1, stderr: expect.stringContaining("Usage"),
  });
  expect(await db.$count(reconciliationNotes)).toBe(0);
});

test("compares nothing while a file has errors", () => {
  const ledger = changed(LEDGER, "INV-002,2100,,35.00", "INV-002,2100,,x");
  const { status, stdout, stderr } = run("2569-01", BALANCES, ledger);
  expect(status).toBe(1);
  expect(stderr).toMatch(/\.csv:\d+: Invalid amount: x/);
  expect(stdout).toBe("");
});

test.each([[[]], [["2569-01", "a.csv"]], [["explain", "2569-01", "a.csv", "b.csv", "X"]]])("explains its use for %j", (args) =>
  expect(run(...args)).toMatchObject({ status: 1, stderr: expect.stringContaining("Usage") }));
