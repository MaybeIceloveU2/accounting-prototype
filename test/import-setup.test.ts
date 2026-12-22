import { readFileSync } from "node:fs";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { accounts, documents, journalEntries, journalLines, partners, periods } from "../src/db/schema";
import { outstanding } from "../src/documents";
import { importDocuments } from "../src/import/documents";
import { importAccounts, importOpening, openYear } from "../src/import/setup";
import { postEntry, trialBalance } from "../src/ledger";
import { parseMoney } from "../src/money";
import { pool, resetDatabase } from "./db";

const db = drizzle(pool);
const fixture = (name: string) => readFileSync(`test/fixtures/${name}.csv`);
const csv = (...rows: string[]) => new TextEncoder().encode(rows.join("\n"));
const CHART = fixture("accounts");
const BALANCES = fixture("opening-balances");
const DOCUMENTS = fixture("opening-documents");

beforeEach(resetDatabase);
afterAll(() => pool.end());

describe("chart of accounts", () => {
  const HEADER = "code,name,type,role";

  test("saves new accounts, and skips the ones it already has", async () => {
    expect(await importAccounts(db, CHART, { commit: true })).toEqual({ committed: true, saved: 13, skipped: 0, errors: [] });
    expect(await importAccounts(db, CHART, { commit: true })).toEqual({ committed: true, saved: 0, skipped: 13, errors: [] });
    expect(await db.$count(accounts)).toBe(13);
  });

  test("a preview saves nothing", async () => {
    expect(await importAccounts(db, CHART, { commit: false })).toMatchObject({ committed: false, saved: 13 });
    expect(await db.$count(accounts)).toBe(0);
  });

  test("reports every bad row and saves nothing", async () => {
    const { errors } = await importAccounts(db, csv(
      HEADER, "1000,Bank,asset,", "1100,AR,money,", "1200,AR,asset,boss", ",AR,asset,", "1000,Cash,asset,",
      "1300,AR,asset,receivable", "1400,AR 2,asset,receivable",
    ), { commit: true });
    expect(errors).toEqual([
      { line: 3, message: "Unknown type: money" },
      { line: 4, message: "Unknown role: boss" },
      { line: 5, message: "Missing code" },
      { line: 6, message: "Account 1000 is already saved with another name" },
      { line: 8, message: expect.stringContaining("accounts_role_unique") },
    ]);
    expect(await db.$count(accounts)).toBe(0);
  });
});

describe("periods", () => {
  test.each(["2569", "2026"])("opens the twelve months of %s, once", async (year) => {
    await openYear(db, year);
    await openYear(db, year);
    const months = (await db.select().from(periods).orderBy(asc(periods.month))).map((period) => period.month);
    expect(months).toHaveLength(12);
    expect([months[0], months[11]]).toEqual(["2026-01-01", "2026-12-01"]);
  });

  test("refuses something that is not a year", async () => {
    await expect(openYear(db, "69")).rejects.toThrow("Invalid year: 69");
  });
});

describe("opening balances", () => {
  const DATE = "2025-12-31";
  const open = (balances: Uint8Array = BALANCES, opened: Uint8Array = DOCUMENTS, commit = true) =>
    importOpening(db, { date: DATE, balances, documents: opened }, { commit });

  beforeEach(async () => {
    await importAccounts(db, CHART, { commit: true });
  });

  const lines = async () => {
    const rows = await db
      .select({ entry: journalLines.entryId, name: accounts.name, debit: journalLines.debit, credit: journalLines.credit })
      .from(journalLines)
      .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
      .orderBy(asc(journalLines.entryId), asc(journalLines.lineNo));
    return rows.map((row) => [Number(row.entry), row.name, row.debit, row.credit]);
  };

  test("G11", async () => {
    expect(await open()).toEqual({ committed: true, saved: 2, newPartners: ["C001", "V001"], errors: [] });
    expect((await lines()).map((line) => line.slice(1))).toEqual([
      ["ธนาคาร", "5000.00", "0.00"],
      ["พักยอดยกมา", "10700.00", "0.00"],
      ["พักยอดยกมา", "0.00", "2140.00"],
      ["ทุน", "0.00", "13560.00"],
      ["ลูกหนี้", "10700.00", "0.00"],
      ["พักยอดยกมา", "0.00", "10700.00"],
      ["พักยอดยกมา", "2140.00", "0.00"],
      ["เจ้าหนี้", "0.00", "2140.00"],
    ]);
    const clearing = (await trialBalance(db, DATE)).find((row) => row.name === "พักยอดยกมา");
    expect([clearing?.debit ?? "0.00", clearing?.credit ?? "0.00"]).toEqual(["0.00", "0.00"]);
    expect((await outstanding(db, DATE)).map((row) => [row.number, row.amount])).toEqual([
      ["INV-OLD-1", "10700.00"], ["B-OLD-1", "2140.00"],
    ]);
  });

  test("an old invoice can be paid after the start", async () => {
    await open();
    await openYear(db, "2026");
    const { errors } = await importDocuments(db, csv(
      "kind,number,date,partner_code,partner_name,account_code,amount,settles",
      "receipt,R-1,05/01/2569,C001,บริษัท ตัวอย่าง ก จำกัด,1000,10700,INV-OLD-1",
    ), { commit: true });
    expect(errors).toEqual([]);
    expect((await outstanding(db, "2026-01-31")).map((row) => row.number)).toEqual(["B-OLD-1"]);
  });

  const nothingSaved = async () =>
    expect([await db.$count(journalEntries), await db.$count(documents), await db.$count(partners), await db.$count(periods)])
      .toEqual([0, 0, 0, 0]);

  test("a preview saves nothing", async () => {
    expect(await open(BALANCES, DOCUMENTS, false)).toMatchObject({ committed: false, saved: 2, errors: [] });
    await nothingSaved();
  });

  test("refuses open documents that do not explain the balances", async () => {
    const { committed, errors } = await open(BALANCES, csv(
      "kind,number,date,partner_code,partner_name,account_code,amount",
      "invoice,INV-OLD-1,03/11/2568,C001,ก,3900,10699.99",
    ));
    expect(committed).toBe(false);
    expect(errors).toEqual([
      { file: "documents", line: 1, message: "The invoices add up to 10699.99, but account 1100 has 10700.00" },
      { file: "documents", line: 1, message: "The expenses add up to 0.00, but account 2000 has 2140.00" },
    ]);
    await nothingSaved();
  });

  test("refuses balances that are not equal", async () => {
    const { errors } = await open(csv("account_code,debit,credit", "1000,100,", "3000,,99.99"), csv(
      "kind,number,date,partner_code,partner_name,account_code,amount",
    ));
    expect(errors).toEqual([
      { file: "balances", line: 1, message: "Entry is not balanced: debit 100.00, credit 99.99" },
    ]);
    await nothingSaved();
  });

  test("reports every bad row of the balances", async () => {
    const { errors } = await open(csv(
      "account_code,debit,credit", "9999,1,", "1000,1,1", "1000,,", "1000,x,", "1000,5,", "1000,5,", "3900,1,",
    ));
    expect(errors.filter((error) => error.file === "balances")).toEqual([
      { file: "balances", line: 2, message: "There is no account 9999" },
      { file: "balances", line: 3, message: "Enter a debit or a credit" },
      { file: "balances", line: 4, message: "Enter a debit or a credit" },
      { file: "balances", line: 5, message: "Invalid amount: x" },
      { file: "balances", line: 7, message: "Account 1000 is already on line 6" },
      { file: "balances", line: 8, message: "Account 3900 is filled in by the import" },
    ]);
    await nothingSaved();
  });

  test("an open document must be old, unsettled and against the clearing account", async () => {
    const { errors } = await open(BALANCES, csv(
      "kind,number,date,partner_code,partner_name,account_code,amount,vat,settles,entry_date",
      "invoice,I-1,01/01/2569,C1,ก,3900,1,,,",
      "invoice,I-2,01/11/2568,C1,ก,4000,1,,,",
      "invoice,I-3,01/11/2568,C1,ก,3900,1,0.07,,",
      "receipt,R-1,01/11/2568,C1,ก,1000,1,,I-1,",
      "invoice,I-4,01/11/2568,C1,ก,3900,1,,,02/11/2568",
    ));
    expect(errors.filter((error) => error.line > 1)).toEqual([
      { file: "documents", line: 2, message: "The date is after the opening date" },
      { file: "documents", line: 3, message: "An open document must use account 3900" },
      { file: "documents", line: 4, message: "Enter the open amount including VAT, and leave vat empty" },
      { file: "documents", line: 5, message: "Only invoices and expenses can be open" },
      { file: "documents", line: 6, message: "Leave entry_date empty, because the opening date is used" },
    ]);
  });

  test("works only once, and only before other entries", async () => {
    await open();
    await expect(open()).rejects.toThrow("Opening balances must be the first entries");
  });

  test("refuses to start after another entry", async () => {
    await openYear(db, "2026");
    const [bank, , , , , , , equity] = await db.select().from(accounts).orderBy(asc(accounts.code));
    const amount = parseMoney("1");
    await postEntry(db, {
      entryDate: "2026-01-05", description: "x",
      lines: [{ accountId: bank!.id, debit: amount }, { accountId: equity!.id, credit: amount }],
    });
    await expect(open()).rejects.toThrow("Opening balances must be the first entries");
  });
});
