import { readFileSync } from "node:fs";
import type { Decimal } from "decimal.js";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { accounts, journalEntries, journalLines, periods } from "../src/db/schema";
import { importDocuments } from "../src/import/documents";
import { importJournal } from "../src/import/journal";
import { importAccounts, openYear } from "../src/import/setup";
import { closePeriod, closeYear, reverseEntry } from "../src/ledger";
import { formatMoney, parseMoney } from "../src/money";
import { loadOurBooks } from "../src/reconcile/books";
import { compareBooks } from "../src/reconcile/compare";
import { balanceSheet, incomeStatement } from "../src/report/statements";
import { pool, resetDatabase, someoneWaitsForLock, transaction } from "./db";

const db = drizzle(pool);
const fixture = (name: string) => readFileSync(`test/fixtures/${name}.csv`);
const csv = (...rows: string[]) => new TextEncoder().encode(rows.join("\n"));
const commit = { commit: true };
const DOCUMENT_HEADER = "kind,number,date,partner_code,partner_name,account_code,amount,vat";
const G5 = csv(DOCUMENT_HEADER, "expense,B-1,08/01/2568,V1,Vendor,5000,2000,140");

async function importF1() {
  expect((await importDocuments(db, fixture("statement-documents"), commit)).errors).toEqual([]);
}
async function closeMonths(last = 11) {
  for (let month = 1; month <= last; month += 1) await closePeriod(db, `2025-${String(month).padStart(2, "0")}-01`);
}
const linesOf = (entryId: bigint) =>
  db.select({ code: accounts.code, debit: journalLines.debit, credit: journalLines.credit })
    .from(journalLines).innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(eq(journalLines.entryId, entryId)).orderBy(asc(journalLines.lineNo));
const decemberIsClosed = async () =>
  (await db.select().from(periods).where(eq(periods.month, "2025-12-01")))[0]!.closedAt !== null;

beforeEach(async () => {
  await resetDatabase();
  await importAccounts(db, fixture("accounts"), commit);
  await openYear(db, "2025");
});
afterAll(() => pool.end());

describe("golden cases", () => {
  test("F2: closing the year of F1 moves its profit to retained earnings", async () => {
    await importF1();
    await closeMonths();
    const id = await closeYear(db, "2025");
    expect(await linesOf(id!)).toEqual([
      { code: "4000", debit: "20000.00", credit: "0.00" }, { code: "4100", debit: "0.00", credit: "1000.00" },
      { code: "5000", debit: "0.00", credit: "12000.00" }, { code: "3100", debit: "0.00", credit: "7000.00" },
    ]);
    const [entry] = await db.select().from(journalEntries).where(eq(journalEntries.id, id!));
    expect(entry).toMatchObject({ entryDate: "2025-12-31", reference: "CLOSE-2025", closing: true });
    expect(await decemberIsClosed()).toBe(true);
  });

  test("F3: a loss reduces retained earnings", async () => {
    await importDocuments(db, G5, commit);
    await closeMonths();
    expect(await linesOf((await closeYear(db, "2025"))!)).toEqual([
      { code: "5000", debit: "0.00", credit: "2000.00" }, { code: "3100", debit: "2000.00", credit: "0.00" },
    ]);
    const { equity, openProfit, difference } = await balanceSheet(db, "2025-12-31");
    expect([equity.total, openProfit, difference].map(formatMoney)).toEqual(["-2000.00", "0.00", "0.00"]);
  });

  test("F4: the next year starts without the profit of the year before", async () => {
    await importF1();
    await closeMonths();
    await closeYear(db, "2025");
    await openYear(db, "2026");
    await importDocuments(db, csv(DOCUMENT_HEADER, "invoice,INV-2,05/01/2569,C001,บริษัท ตัวอย่าง ก จำกัด,4000,10000,700"), commit);

    expect(formatMoney((await incomeStatement(db, "2026-01-01", "2026-01-31")).profit)).toBe("10000.00");
    const sheet = await balanceSheet(db, "2026-01-31");
    expect([sheet.assets.total, sheet.liabilities.total, sheet.equity.total, sheet.openProfit, sheet.difference].map(formatMoney))
      .toEqual(["19330.00", "2330.00", "7000.00", "10000.00", "0.00"]);
  });
});

test("the income statement of a closed year still shows its profit", async () => {
  await importF1();
  await closeMonths();
  await closeYear(db, "2025");
  const { revenue, expense, profit } = await incomeStatement(db, "2025-01-01", "2025-12-31");
  expect([revenue.total, expense.total, profit].map(formatMoney)).toEqual(["19000.00", "12000.00", "7000.00"]);
});

test("a year that ends without profit or loss needs no line for retained earnings", async () => {
  await importJournal(db, csv(
    "reference,date,description,account_code,debit,credit", "A,01/01/2568,even,5000,10,", "A,01/01/2568,even,4000,,10",
  ), commit);
  await closeMonths();
  expect((await linesOf((await closeYear(db, "2025"))!)).map((line) => line.code)).toEqual(["4000", "5000"]);
});

test("a year without revenue or expenses closes without an entry", async () => {
  await closeMonths();
  expect(await closeYear(db, "2025")).toBeUndefined();
  expect(await decemberIsClosed()).toBe(true);
});

const reason = (text: string) => ({ cause: { message: expect.stringContaining(text) } });

test("closing a year too early changes nothing", async () => {
  await importF1();
  await closeMonths(10);
  await expect(closeYear(db, "2025")).rejects.toMatchObject(reason("close earlier periods"));
  expect(await db.$count(journalEntries, eq(journalEntries.closing, true))).toBe(0);
  await expect(closeYear(db, "2030")).rejects.toThrow("Period 2030-12-01 does not exist");
});

test("needs an account for retained earnings", async () => {
  await pool.query("UPDATE accounts SET role = NULL WHERE code = '3100'");
  await importF1();
  await closeMonths();
  await expect(closeYear(db, "2025")).rejects.toThrow("No account has the role retained_earnings");
});

test("R6: December stays open while a revenue or expense account has a balance", async () => {
  await importF1();
  await closeMonths();
  await expect(closePeriod(db, "2025-12-01")).rejects.toMatchObject(reason("account 4000 still has a balance"));
  expect(await decemberIsClosed()).toBe(false);
});

test("R7: refuses to close a year twice", async () => {
  await importF1();
  await closeMonths();
  await closeYear(db, "2025");
  await expect(closeYear(db, "2025")).rejects.toMatchObject(reason("is closed"));
  expect(await db.$count(journalEntries, eq(journalEntries.closing, true))).toBe(1);
});

test("R8: refuses to reverse a closing entry", async () => {
  await importF1();
  await closeMonths();
  const id = await closeYear(db, "2025");
  await openYear(db, "2026");
  await expect(reverseEntry(db, id!, { entryDate: "2026-01-01", description: "undo" }))
    .rejects.toMatchObject(reason("closing entry cannot be reversed"));
});

describe("closing entries written directly in SQL", () => {
  const insert = (date: string, lines: [code: string, debit: number, credit: number][], after = "") =>
    transaction(async (client) => {
      const { rows } = await client.query(
        "INSERT INTO journal_entries (entry_date, description, total, closing) VALUES ($1, 'x', 5, true) RETURNING id", [date],
      );
      for (const [index, [code, debit, credit]] of lines.entries()) {
        await client.query(
          "INSERT INTO journal_lines SELECT $1, $2, id, $4, $5 FROM accounts WHERE code = $3", [rows[0].id, index + 1, code, debit, credit],
        );
      }
      if (after) await client.query(after);
    });
  const CLOSE = "UPDATE periods SET closed_at = now() WHERE month = '2025-12-01'";

  test("must be dated on the last day of the year", async () => {
    await expect(insert("2025-06-30", [["4000", 5, 0], ["3100", 0, 5]])).rejects.toMatchObject({ constraint: "journal_entries_closing_date" });
  });
  test("must close December in the same transaction", async () => {
    await expect(insert("2025-12-31", [["4000", 5, 0], ["3100", 0, 5]])).rejects.toThrow("must also close its period");
  });
  test("may only use revenue, expenses and retained earnings", async () => {
    await closeMonths();
    await expect(insert("2025-12-31", [["1000", 5, 0], ["3100", 0, 5]], CLOSE)).rejects.toThrow("only revenue, expense and retained earnings");
  });
});

test("closing a year waits for an entry that is being posted, and includes it", async () => {
  await closeMonths();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "INSERT INTO journal_entries (entry_date, description, total) VALUES ('2025-12-30', 'late', 5) RETURNING id",
    );
    await client.query(`INSERT INTO journal_lines
      SELECT $1::bigint, 1, id, 5, 0 FROM accounts WHERE code = '1000' UNION ALL SELECT $1::bigint, 2, id, 0, 5 FROM accounts WHERE code = '4000'`, [rows[0].id]);
    const closing = closeYear(db, "2025");
    await someoneWaitsForLock();
    await client.query("COMMIT");
    expect((await linesOf((await closing)!)).map((line) => [line.code, line.debit])).toEqual([["4000", "5.00"], ["3100", "0.00"]]);
  } finally {
    client.release();
  }
});

describe("reconciling after the end of a year", () => {
  async function secondYear() {
    await importF1();
    await closeMonths();
    await closeYear(db, "2025");
    await openYear(db, "2026");
    await importDocuments(db, csv(DOCUMENT_HEADER, "invoice,INV-2,05/01/2569,C001,บริษัท ตัวอย่าง ก จำกัด,4000,10000,700"), commit);
    const { opening, lines } = await loadOurBooks(db);
    const theirBalances = new Map<string, Decimal>();
    for (const { accountCode, net } of lines) theirBalances.set(accountCode, (theirBalances.get(accountCode) ?? parseMoney("0")).plus(net));
    return { asOf: "2026-01-31", opening, ours: lines, theirBalances };
  }

  test("two programs that both closed the year agree", async () => {
    const books = await secondYear();
    expect(compareBooks({ ...books, theirs: books.ours })).toEqual({ documents: [], accounts: [] });
  });

  test("a closing entry with another number is recognised as perhaps the same", async () => {
    const books = await secondYear();
    const theirs = books.ours.map((line) => (line.reference === "CLOSE-2025" ? { ...line, reference: "GL-99" } : line));
    const { documents, accounts: differences } = compareBooks({ ...books, theirs });
    expect(differences).toEqual([]);
    expect(documents.map(({ reference, kind, twin }) => [reference, kind, twin])).toEqual([
      ["CLOSE-2025", "only_ours", "GL-99"], ["GL-99", "only_theirs", "CLOSE-2025"],
    ]);
  });

  test("a program that closes without an entry in its ledger leaves an unexplained part", async () => {
    const books = await secondYear();
    const theirs = books.ours.filter((line) => line.reference !== "CLOSE-2025");
    const { documents, accounts: differences } = compareBooks({ ...books, theirs });
    expect(documents.map(({ reference, kind }) => [reference, kind])).toEqual([["CLOSE-2025", "only_ours"]]);
    expect(differences.map((row) => [row.accountCode, formatMoney(row.difference), formatMoney(row.unexplained)])).toEqual([
      ["3100", "0.00", "7000.00"], ["4000", "0.00", "-20000.00"], ["4100", "0.00", "1000.00"], ["5000", "0.00", "12000.00"],
    ]);
  });
});
