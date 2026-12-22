import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, expect, test } from "vitest";
import { importDocuments } from "../src/import/documents";
import { importAccounts, openYear } from "../src/import/setup";
import { pool, resetDatabase } from "./db";
import { testDatabaseUrl } from "./test-database-url";

const db = drizzle(pool);
const fixture = (name: string) => readFileSync(`test/fixtures/${name}.csv`);

function run(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["src/report/cli.ts", ...args], {
    encoding: "utf8", env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
  });
  return { status, stdout, stderr };
}

beforeAll(async () => {
  await resetDatabase();
  await importAccounts(db, fixture("accounts"), { commit: true });
  await openYear(db, "2025");
  await importDocuments(db, fixture("statement-documents"), { commit: true });
});
afterAll(() => pool.end());

test("prints the income statement of some months", () => {
  const { status, stdout, stderr } = run("profit", "2568-01", "2568-02");
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  expect(stdout).toContain("2025-01-01 to 2025-02-28");
  expect(stdout).toMatch(/4100 +-1000\.00 +รับคืน/);
  expect(stdout).toMatch(/Profit +7000\.00/);
});

test("prints the balance sheet and its check", () => {
  const { status, stdout } = run("balance", "2568-01");
  expect(status).toBe(0);
  expect(stdout).toContain("2025-01-31");
  expect(stdout).toMatch(/Total assets +8630\.00/);
  expect(stdout).toMatch(/Profit not closed yet +7000\.00/);
  expect(stdout).toMatch(/Total liabilities and equity +8630\.00/);
  expect(stdout).toMatch(/Difference +0\.00/);
});

test("prints the VAT of a month with its warnings", () => {
  const { status, stdout, stderr } = run("vat", "2568-01");
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  expect(stdout).toMatch(/CN-G4 +-1000\.00 +-70\.00 +บริษัท/);
  expect(stdout).toMatch(/Total output VAT +19000\.00 +1330\.00/);
  expect(stdout).toMatch(/Output minus input VAT +490\.00/);
  expect(stdout).toContain("! no vat rate is known for 2025-01-05");
  expect(stdout).toContain("Warnings: 5");
});

test("prints the withholding tax of a month", () => {
  const { status, stdout } = run("withholding", "2568-01");
  expect(status).toBe(0);
  expect(stdout).toMatch(/R-G6 +10000\.00 +300\.00 /);
  expect(stdout).toMatch(/Total withheld from vendors +10000\.00 +300\.00/);
  expect(stdout).toContain("For checking only");
});

test.each([[[]], [["profit", "2568-01"]], [["balance"]], [["profits", "2568-01", "2568-02"]]])("explains its use for %j", (args) =>
  expect(run(...args)).toMatchObject({ status: 1, stderr: expect.stringContaining("Usage") }));

test("refuses a month that does not exist", () =>
  expect(run("balance", "2568-13")).toMatchObject({ status: 1, stderr: expect.stringContaining("Invalid month: 2568-13") }));
