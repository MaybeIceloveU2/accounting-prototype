import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, expect, test } from "vitest";
import { journalEntries } from "../src/db/schema";
import { importJournal } from "../src/import/journal";
import { importAccounts, openYear } from "../src/import/setup";
import { closePeriod, reverseEntry, trialBalance } from "../src/ledger";
import { loadOurBooks } from "../src/reconcile/books";
import { pool, resetDatabase } from "./db";

const db = drizzle(pool);
const fixture = (name: string) => readFileSync(`test/fixtures/${name}.csv`);
const HEADER = "reference,date,description,account_code,debit,credit";
const csv = (...rows: string[]) => new TextEncoder().encode([HEADER, ...rows].join("\n"));
const commit = { commit: true };
const SALARY = ["JV-1,31/01/2569,Salary,5000,100,", "JV-1,31/01/2569,Salary,1000,,100"];

beforeEach(async () => {
  await resetDatabase();
  await importAccounts(db, fixture("accounts"), commit);
  await openYear(db, "2026");
});
afterAll(() => pool.end());

test("posts one entry for each reference", async () => {
  expect(await importJournal(db, fixture("journal"), commit)).toEqual({ committed: true, saved: 2, skipped: 0, errors: [] });
  const entries = await db.select().from(journalEntries).orderBy(journalEntries.id);
  expect(entries.map(({ reference, entryDate, description, total }) => [reference, entryDate, description, total])).toEqual([
    ["JV-001", "2026-02-28", "เงินเดือนพนักงาน", "3000.00"], ["JV-002", "2026-02-28", "นำส่ง VAT เดือนมกราคม", "798.00"],
  ]);
  expect((await trialBalance(db, "2026-02-28")).map((row) => [row.code, row.debit, row.credit])).toEqual([
    ["1000", "0.00", "3798.00"], ["2100", "798.00", "0.00"], ["5000", "3000.00", "0.00"],
  ]);
});

test("a preview saves nothing", async () => {
  expect(await importJournal(db, fixture("journal"), { commit: false })).toMatchObject({ committed: false, saved: 2, errors: [] });
  expect(await db.$count(journalEntries)).toBe(0);
});

test("R5: importing the same file again adds nothing", async () => {
  await importJournal(db, fixture("journal"), commit);
  expect(await importJournal(db, fixture("journal"), commit)).toEqual({ committed: true, saved: 0, skipped: 2, errors: [] });
  expect(await db.$count(journalEntries)).toBe(2);
});

test("refuses a saved reference with other content, or one that was reversed", async () => {
  await importJournal(db, csv(...SALARY), commit);
  for (const [from, to, column] of [["Salary", "Wages", "description"], ["31/01", "30/01", "date"], [/\b100\b/, "90", "lines"]] as const) {
    const { errors } = await importJournal(db, csv(...SALARY.map((row) => row.replace(from, to))), commit);
    expect(errors).toEqual([{ line: 2, message: `JV-1 is already saved with another ${column}` }]);
  }
  const [saved] = await db.select().from(journalEntries).where(eq(journalEntries.reference, "JV-1"));
  await reverseEntry(db, saved!.id, { entryDate: "2026-01-31", description: "undo" });
  expect((await importJournal(db, csv(...SALARY), commit)).errors).toEqual([{ line: 2, message: "JV-1 was reversed" }]);
});

test("reports every problem with its line and saves nothing", async () => {
  await closePeriod(db, "2026-01-01");
  const { errors, committed } = await importJournal(db, csv(
    "A,01/02/2569,ok,5000,1,", "A,01/02/2569,ok,1000,,1",
    "B,01/02/2569,unbalanced,5000,100,", "B,01/02/2569,unbalanced,1000,,99.99",
    "C,01/02/2569,both,5000,1,1", "C,01/02/2569,both,1000,,1",
    "D,01/02/2569,zero,5000,0,0", "D,01/02/2569,zero,1000,0,0",
    "E,01/02/2569,one date,5000,1,", "E,02/02/2569,another date,1000,,1",
    "F,01/02/2569,unknown account,9999,1,", "F,01/02/2569,unknown account,1000,,1",
    "G,31/01/2569,closed,5000,1,", "G,31/01/2569,closed,1000,,1",
    "H,01/02/2570,no period,5000,1,", "H,01/02/2570,no period,1000,,1",
    "I,01/02/2569,,5000,1,", "I,01/02/2569,,1000,,1",
  ), commit);
  expect(errors).toEqual([
    { line: 4, message: "Entry is not balanced: debit 100.00, credit 99.99" },
    { line: 6, message: "Enter a debit or a credit, not both" },
    { line: 8, message: "The amount is zero" },
    { line: 9, message: "The amount is zero" },
    { line: 11, message: "E differs from line 10: date, description" },
    { line: 12, message: "There is no account 9999" },
    { line: 14, message: "the period of 2026-01-31 is closed" },
    { line: 16, message: "There is no accounting period for 2027-02-01" },
    { line: 18, message: "Missing description" },
    { line: 19, message: "Missing description" },
  ]);
  expect(committed).toBe(false);
  expect(await db.$count(journalEntries)).toBe(0);
});

// The amounts still owed are worked out from documents, so these accounts may only move with them.
test.each(["1100", "2000", "3900"])("account %s only moves with documents", async (code) => {
  const { errors } = await importJournal(db, csv(`A,01/02/2569,x,5000,1,`, `A,01/02/2569,x,${code},,1`), commit);
  expect(errors).toEqual([{ line: 3, message: `Account ${code} only moves with documents` }]);
});

test("a row that belongs to no entry stops the whole file", async () => {
  for (const bad of [",01/02/2569,x,5000,1,", "A,01/02/2569"]) {
    expect(await importJournal(db, csv(...SALARY, bad), commit)).toMatchObject({ committed: false, saved: 0, errors: [{ line: 4 }] });
  }
});

test("the reconciliation knows an entry by its reference, also after a reversal", async () => {
  await importJournal(db, csv(...SALARY), commit);
  const [saved] = await db.select().from(journalEntries);
  await reverseEntry(db, saved!.id, { entryDate: "2026-02-01", description: "undo" });
  const { lines } = await loadOurBooks(db);
  expect(lines.map((line) => line.reference)).toEqual(["JV-1", "JV-1", "JV-1", "JV-1"]);
});
