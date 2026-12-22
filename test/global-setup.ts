import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { setAppPassword } from "../src/db/app-role";
import { appDatabaseUrl, testDatabaseUrl } from "./test-database-url";

export async function setup() {
  const url = new URL(testDatabaseUrl());
  const name = pg.escapeIdentifier(decodeURIComponent(url.pathname.slice(1)));
  url.pathname = "/postgres";

  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }

  const pool = new pg.Pool({ connectionString: testDatabaseUrl() });
  try {
    await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
  } finally {
    await pool.end();
  }
  await setAppPassword(testDatabaseUrl(), appDatabaseUrl());
}
