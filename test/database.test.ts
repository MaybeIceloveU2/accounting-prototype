import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, expect, test } from "vitest";
import { testDatabaseUrl } from "./test-database-url";

const pool = new pg.Pool({ connectionString: testDatabaseUrl() });
afterAll(() => pool.end());

async function appliedMigrations() {
  const { rows } = await pool.query("SELECT hash FROM drizzle.__drizzle_migrations ORDER BY id");
  return rows;
}

test("every migration is applied to an empty database", async () => {
  const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8"));
  expect(journal.entries.length).toBeGreaterThan(0);
  expect(await appliedMigrations()).toHaveLength(journal.entries.length);
});

test("running migrations again applies nothing", async () => {
  const before = await appliedMigrations();
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
  expect(await appliedMigrations()).toEqual(before);
});

test("NUMERIC(18,2) is returned as an exact string", async () => {
  const { rows } = await pool.query("SELECT 9999999999999999.99::numeric(18,2) AS amount");
  expect(rows[0].amount).toBe("9999999999999999.99");
});
