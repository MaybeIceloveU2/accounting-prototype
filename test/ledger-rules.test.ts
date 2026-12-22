// Direct SQL only: these rules must hold even when the application code is bypassed.
import type pg from "pg";
import { afterAll, beforeEach, expect, test } from "vitest";
import { pool, resetDatabase, someoneWaitsForLock, transaction } from "./db";

type Line = [account: number, debit: string, credit: string];
const G1_LINES: Line[] = [
  [1, "10700", "0"],
  [2, "0", "10000"],
  [3, "0", "700"],
];

async function insertEntry(
  client: pg.PoolClient,
  { date = "2026-01-15", total = "10700", reverses = null as string | null, reference = null as string | null, lines = G1_LINES } = {},
): Promise<string> {
  const { rows } = await client.query(
    "INSERT INTO journal_entries (entry_date, description, total, reverses_entry_id, reference) VALUES ($1, 'test', $2, $3, $4) RETURNING id",
    [date, total, reverses, reference],
  );
  for (const [index, [account, debit, credit]] of lines.entries()) {
    await client.query("INSERT INTO journal_lines VALUES ($1, $2, $3, $4, $5)", [
      rows[0].id, index + 1, account, debit, credit,
    ]);
  }
  return rows[0].id;
}

const post = (entry?: Parameters<typeof insertEntry>[1]) => transaction((client) => insertEntry(client, entry));
const close = (month: string) => pool.query("UPDATE periods SET closed_at = now() WHERE month = $1", [month]);

async function countEntries() {
  const { rows } = await pool.query("SELECT count(*)::int AS count FROM journal_entries");
  return rows[0].count;
}

beforeEach(async () => {
  await resetDatabase();
  await pool.query(`
    INSERT INTO accounts (code, name, type) VALUES
      ('T1', 'Receivable', 'asset'), ('T2', 'Revenue', 'revenue'), ('T3', 'Output VAT', 'liability');
    INSERT INTO periods (month) VALUES ('2026-01-01'), ('2026-02-01'), ('2026-03-01');
  `);
});
afterAll(() => pool.end());

test("a balanced entry is stored in the period of its date", async () => {
  const id = await post();
  const { rows } = await pool.query("SELECT period_month::text, total FROM journal_entries WHERE id = $1", [id]);
  expect(rows).toEqual([{ period_month: "2026-01-01", total: "10700.00" }]);
});

test.each<[string, string, Line[]]>([
  ["R1: debit 100 and credit 99.99", "100", [[1, "100", "0"], [2, "0", "99.99"]]],
  ["R1: debit 99.99 and credit 100", "100", [[1, "99.99", "0"], [2, "0", "100"]]],
  ["an entry without lines", "100", []],
  ["a total that differs from its lines", "100", [[1, "50", "0"], [2, "0", "50"]]],
])("rejects %s", async (_case, total, lines) => {
  await expect(post({ total, lines })).rejects.toThrow("is not balanced");
  expect(await countEntries()).toBe(0);
});

test.each<[string, Line]>([
  ["both sides", [1, "5", "5"]],
  ["neither side", [1, "0", "0"]],
  ["a negative amount", [1, "-5", "0"]],
  ["NaN", [1, "NaN", "0"]],
])("rejects a line with %s", async (_case, line) => {
  await expect(post({ lines: [line] })).rejects.toMatchObject({ constraint: "journal_lines_one_side" });
});

test.each(["0", "-1", "NaN"])("rejects an entry total of %s", async (total) => {
  await expect(post({ total, lines: [] })).rejects.toMatchObject({ constraint: "journal_entries_total_positive" });
});

test.each([
  "UPDATE journal_entries SET description = 'changed'",
  "UPDATE journal_lines SET account_id = 2",
  "DELETE FROM journal_entries",
  "DELETE FROM journal_lines",
  "TRUNCATE journal_entries CASCADE",
  "TRUNCATE accounts CASCADE",
  "INSERT INTO journal_lines VALUES (1, 1, 1, 1, 0) ON CONFLICT (entry_id, line_no) DO UPDATE SET debit = 1",
])("R2: rejects %s", async (statement) => {
  await post();
  await expect(pool.query(statement)).rejects.toThrow("posted entries are immutable");
});

test("R2: rejects adding balanced lines to a posted entry", async () => {
  const id = await post();
  await expect(
    pool.query("INSERT INTO journal_lines VALUES ($1, 4, 1, 5, 0), ($1, 5, 2, 0, 5)", [id]),
  ).rejects.toThrow("is not balanced");
});

test("R3: rejects posting into a closed period", async () => {
  await close("2026-01-01");
  await expect(post()).rejects.toThrow("is closed");
  await expect(post({ date: "2026-02-01" })).resolves.toBeDefined();
});

test("rejects a date without a period, such as a Buddhist-era year", async () => {
  await expect(post({ date: "2569-01-15" })).rejects.toMatchObject({
    constraint: "journal_entries_period_month_periods_month_fk",
  });
});

test("R3: posting waits for a period that is being closed, then fails", async () => {
  const closer = await pool.connect();
  try {
    await closer.query("BEGIN");
    await closer.query("UPDATE periods SET closed_at = now() WHERE month = '2026-01-01'");
    const posting = expect(post()).rejects.toThrow("is closed");
    await someoneWaitsForLock();
    await closer.query("COMMIT");
    await posting;
  } finally {
    closer.release(true);
  }
});

test("R3: closing waits for an entry that is being posted", async () => {
  const poster = await pool.connect();
  try {
    await poster.query("BEGIN");
    await insertEntry(poster);
    const closing = close("2026-01-01");
    await someoneWaitsForLock();
    await poster.query("COMMIT");
    expect((await closing).rowCount).toBe(1);
    expect(await countEntries()).toBe(1);
  } finally {
    poster.release(true);
  }
});

test("R4: rejects reversing the same entry twice", async () => {
  const id = await post();
  const reversal = {
    date: "2026-02-01",
    reverses: id,
    lines: G1_LINES.map(([account, debit, credit]): Line => [account, credit, debit]),
  };
  await post(reversal);
  await expect(post(reversal)).rejects.toMatchObject({ constraint: "journal_entries_reverses_entry_id_unique" });
});

test("rejects closing a period before an earlier one", async () => {
  await expect(close("2026-02-01")).rejects.toThrow("close earlier periods");
});

test.each([
  ["reopening it", "UPDATE periods SET closed_at = NULL WHERE month = '2026-01-01'", "is closed"],
  ["deleting it", "DELETE FROM periods WHERE month = '2026-01-01'", "is closed"],
  ["adding an earlier one", "INSERT INTO periods (month) VALUES ('2025-12-01')", "later period"],
])("a closed period rejects %s", async (_case, statement, message) => {
  await close("2026-01-01");
  await expect(pool.query(statement)).rejects.toThrow(message);
});

test("rejects closing a period when the month before it was never created", async () => {
  await pool.query("DELETE FROM periods WHERE month = '2026-02-01'");
  await close("2026-01-01");
  await expect(close("2026-03-01")).rejects.toThrow("period 2026-02-01 is missing");

  await pool.query("INSERT INTO periods (month) VALUES ('2026-02-01')");
  await close("2026-02-01");
  expect((await close("2026-03-01")).rowCount).toBe(1);
});

test("rejects closing the current month, but accepts the one before it", async () => {
  await pool.query("DELETE FROM periods");
  const { rows } = await pool.query(`
    INSERT INTO periods (month)
    SELECT (date_trunc('month', now() AT TIME ZONE 'Asia/Bangkok') - ago)::date
    FROM unnest(ARRAY[interval '1 month', interval '0']) AS ago
    RETURNING month::text`);
  expect((await close(rows[0].month)).rowCount).toBe(1);
  await expect(close(rows[1].month)).rejects.toThrow("has not ended");
});

test.each([
  ["2026-01-31T16:59:59Z", false],
  ["2026-01-31T17:00:00Z", true],
])("January 2026 seen at %s has ended in Bangkok: %s", async (at, ended) => {
  const { rows } = await pool.query("SELECT month_has_ended('2026-01-01', $1) AS ended", [at]);
  expect(rows[0].ended).toBe(ended);
});

test("rejects changing the type of an account that has entries", async () => {
  await post();
  await expect(pool.query("UPDATE accounts SET type = 'expense' WHERE id = 1")).rejects.toThrow("has posted entries");
  expect((await pool.query("UPDATE accounts SET name = 'Renamed' WHERE id = 1")).rowCount).toBe(1);
});

test("allows changing the type of an unused account", async () => {
  expect((await pool.query("UPDATE accounts SET type = 'expense' WHERE id = 1")).rowCount).toBe(1);
});

test("closing a period waits for an earlier period that is being added, then fails", async () => {
  const other = await pool.connect();
  try {
    await other.query("BEGIN");
    await other.query("INSERT INTO periods (month) VALUES ('2025-12-01')");
    const closing = expect(close("2026-01-01")).rejects.toThrow("close earlier periods");
    await someoneWaitsForLock();
    await other.query("COMMIT");
    await closing;
  } finally {
    other.release(true);
  }
});

test("rejects a period that does not start on the first day", async () => {
  await expect(pool.query("INSERT INTO periods (month) VALUES ('2026-04-02')")).rejects.toMatchObject({
    constraint: "periods_month_is_first_day",
  });
});

test("rejects a second entry with the same reference", async () => {
  await post({ reference: "JV-1" });
  await expect(post({ reference: "JV-1" })).rejects.toMatchObject({ constraint: "journal_entries_reference_unique" });
  await expect(post()).resolves.toBeDefined();
});
