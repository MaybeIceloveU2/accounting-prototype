import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, expect, test } from "vitest";
import { accounts, documents } from "../src/db/schema";
import { pool, resetDatabase } from "./db";
import { testDatabaseUrl } from "./test-database-url";

const db = drizzle(pool);

function run(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["src/import/cli.ts", ...args], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
  });
  return { status, stdout, stderr };
}

beforeEach(resetDatabase);
afterAll(() => pool.end());

test("a preview saves nothing until --commit is given", async () => {
  const preview = run("accounts", "test/fixtures/accounts.csv");
  expect(preview).toMatchObject({ status: 0, stdout: expect.stringContaining("Preview only") });
  expect(await db.$count(accounts)).toBe(0);

  expect(run("accounts", "test/fixtures/accounts.csv", "--commit")).toMatchObject({ status: 0 });
  expect(await db.$count(accounts)).toBe(12);
});

test("sets up a ledger and imports documents", async () => {
  for (const args of [
    ["accounts", "test/fixtures/accounts.csv"],
    ["opening", "31/12/2568", "test/fixtures/opening-balances.csv", "test/fixtures/opening-documents.csv"],
    ["year", "2569"],
    ["documents", "test/fixtures/documents.csv"],
  ]) {
    expect(run(...args, "--commit")).toMatchObject({ status: 0, stderr: "" });
  }
  expect(await db.$count(documents)).toBe(8);
});

test("prints each problem with its line, and fails", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "import-")), "bad.csv");
  writeFileSync(file, "code,name,type\n1000,Bank,money\n");
  const { status, stdout, stderr } = run("accounts", file, "--commit");
  expect(status).toBe(1);
  expect(stderr).toContain("bad.csv:2: Unknown type: money");
  expect(stdout).toContain("Nothing was saved");
});

test.each([[[]], [["accounts"]], [["documents", "a.csv", "b.csv"]], [["accounts", "a.csv", "--comit"]]])(
  "explains its use when called with %j",
  (args) => expect(run(...args)).toMatchObject({ status: 1, stderr: expect.stringContaining("Usage") }),
);
