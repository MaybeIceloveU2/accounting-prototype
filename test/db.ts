import pg from "pg";
import { expect, vi } from "vitest";
import { testDatabaseUrl } from "./test-database-url";

export const pool = new pg.Pool({ connectionString: testDatabaseUrl() });

/** Posted entries cannot be deleted, so skip the triggers. Only a superuser can do this. */
export async function resetDatabase() {
  await pool.query(`
    BEGIN;
    SET LOCAL session_replication_role = replica;
    TRUNCATE accounts, periods, journal_entries, journal_lines, partners, documents, settlements, reconciliation_notes, tax_rates,
      users, sessions, audit_log RESTART IDENTITY;
    COMMIT;
  `);
}

export async function transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Resolves once some connection is blocked on a lock, so races do not depend on timing. */
export const someoneWaitsForLock = () =>
  vi.waitFor(async () => {
    const { rowCount } = await pool.query(
      "SELECT FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    );
    expect(rowCount).toBe(1);
  });
