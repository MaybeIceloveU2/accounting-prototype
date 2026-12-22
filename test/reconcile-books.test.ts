import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { accounts, documents } from "../src/db/schema";
import { voidDocument } from "../src/documents";
import { importDocuments } from "../src/import/documents";
import { lastDayOf } from "../src/import/parse";
import { importAccounts, importOpening, openYear } from "../src/import/setup";
import { postEntry, reverseEntry, trialBalance } from "../src/ledger";
import { formatMoney, parseMoney } from "../src/money";
import { loadOurBooks, parseLedger, parseTrialBalance } from "../src/reconcile/books";
import { pool, resetDatabase } from "./db";

const db = drizzle(pool);
const fixture = (name: string) => readFileSync(`test/fixtures/${name}.csv`);
const csv = (...rows: string[]) => new TextEncoder().encode(rows.join("\n"));
const commit = { commit: true };

afterAll(() => pool.end());

describe("reading the files of the other program", () => {
  const show = (balances: ReadonlyMap<string, Parameters<typeof formatMoney>[0]>) =>
    Object.fromEntries([...balances].map(([code, net]) => [code, formatMoney(net)]));

  test("a trial balance, with or without zeros on the other side", () => {
    const { balances, errors } = parseTrialBalance(csv("account_code,debit,credit", '1000,"5,000.00",0.00', "2000,,70", "3000,0,0"));
    expect(errors).toEqual([]);
    expect(show(balances)).toEqual({ "1000": "5000.00", "2000": "-70.00", "3000": "0.00" });
  });

  test("reports every bad row of a trial balance", () => {
    const { errors } = parseTrialBalance(csv("account_code,debit,credit", ",1,", "1000,1,1", "1100,x,", "1200,,", "1300,1,", "1300,1,"));
    expect(errors).toEqual([
      { line: 2, message: "Missing account_code" },
      { line: 3, message: "Enter a debit or a credit, not both" },
      { line: 4, message: "Invalid amount: x" },
      { line: 5, message: "Enter a debit or a credit" },
      { line: 7, message: "Account 1300 is already on line 6" },
    ]);
  });

  test("a ledger", () => {
    const { lines, errors } = parseLedger(csv(
      "date,reference,account_code,debit,credit", "05/01/2569,INV-1,1100,107,", "05/01/2569,INV-1,4000,,100",
    ), "2025-12-31");
    expect(errors).toEqual([]);
    expect(lines.map((line) => ({ ...line, net: formatMoney(line.net) }))).toEqual([
      { date: "2026-01-05", reference: "INV-1", accountCode: "1100", net: "107.00" },
      { date: "2026-01-05", reference: "INV-1", accountCode: "4000", net: "-100.00" },
    ]);
  });

  test("reports every bad row of a ledger, including ones that the opening balances already hold", () => {
    const { errors } = parseLedger(csv(
      "date,reference,account_code,debit,credit", "31/12/2568,A,1100,1,", "05/01/2569,,1100,1,", "bad,A,1100,1,", "05/01/2569,A,1100,1,2",
    ), "2025-12-31");
    expect(errors).toEqual([
      { line: 2, message: "The date is not after the opening date 2025-12-31" },
      { line: 3, message: "Missing reference" },
      { line: 4, message: "Invalid date: bad" },
      { line: 5, message: "Enter a debit or a credit, not both" },
    ]);
  });

  test.each([["2569-02", "2026-02-28"], ["2567-02", "2024-02-29"], ["2026-12", "2026-12-31"]])(
    "%s ends on %s", (month, expected) => expect(lastDayOf(month)).toBe(expected),
  );
  test.each(["2569-13", "2569-1", "01/2569", ""])("refuses the month %j", (month) =>
    expect(() => lastDayOf(month)).toThrow(`Invalid month: ${month}`));
});

describe("loading our own books", () => {
  beforeEach(async () => {
    await resetDatabase();
    await importAccounts(db, fixture("accounts"), commit);
  });
  const start = async () => {
    await importOpening(db, { date: "2025-12-31", balances: fixture("opening-balances"), documents: fixture("opening-documents") }, commit);
    await openYear(db, "2026");
  };
  const references = async () => [...new Set((await loadOurBooks(db)).lines.map((line) => line.reference))].sort();

  const sale = async (entryDate: string) => {
    const ids = new Map((await db.select().from(accounts)).map((account) => [account.code, account.id]));
    const amount = parseMoney("30");
    return postEntry(db, {
      entryDate, description: "manual", lines: [{ accountId: ids.get("1000")!, debit: amount }, { accountId: ids.get("4000")!, credit: amount }],
    });
  };

  /** The opening balances plus the lines must be the whole ledger, or a difference could go missing. */
  async function expectWholeLedger(asOf: string) {
    const { opening, lines } = await loadOurBooks(db);
    const totals = new Map(opening);
    for (const line of lines) {
      if (line.date <= asOf) totals.set(line.accountCode, (totals.get(line.accountCode) ?? parseMoney("0")).plus(line.net));
    }
    const ledger = await trialBalance(db, asOf);
    const expected = ledger.map((row) => [row.code, formatMoney(parseMoney(row.debit).minus(parseMoney(row.credit)))]);
    expect([...totals].map(([code, net]) => [code, formatMoney(net)]).sort()).toEqual(expected.sort());
  }

  test("opening balances are kept apart from the documents after them", async () => {
    await start();
    await importDocuments(db, fixture("documents"), commit);
    const { opening, openingDate } = await loadOurBooks(db);
    expect(openingDate).toBe("2025-12-31");
    expect(formatMoney(opening.get("1100")!)).toBe("10700.00");
    expect(await references()).toEqual(["B-77", "CN-001", "INV-001", "INV-002", "INV-003", "R-001"]);
    await expectWholeLedger("2025-12-31");
    await expectWholeLedger("2026-01-31");
    await expectWholeLedger("2026-02-28");
  });

  test("a ledger without opening balances starts from nothing", async () => {
    await openYear(db, "2026");
    await importDocuments(db, fixture("documents"), commit);
    const { opening, openingDate } = await loadOurBooks(db);
    expect([opening.size, openingDate]).toEqual([0, undefined]);
    await expectWholeLedger("2026-02-28");
  });

  test("voiding keeps the number of the document, also for an opening one", async () => {
    await start();
    const [old] = await db.select().from(documents).where(eq(documents.number, "INV-OLD-1"));
    await voidDocument(db, old!.id, { entryDate: "2026-01-09", description: "void" });
    const { lines } = await loadOurBooks(db);
    expect(lines.map((line) => [line.date, line.reference, line.accountCode, formatMoney(line.net)])).toEqual([
      ["2026-01-09", "INV-OLD-1", "1100", "-10700.00"], ["2026-01-09", "INV-OLD-1", "3900", "10700.00"],
    ]);
    await expectWholeLedger("2026-01-31");
  });

  test("an entry without a document and its reversals share one reference", async () => {
    await start();
    const id = await sale("2026-01-05");
    const reversal = await reverseEntry(db, id, { entryDate: "2026-01-06", description: "undo" });
    await reverseEntry(db, reversal, { entryDate: "2026-01-07", description: "redo" });
    expect(await references()).toEqual([`entry #${id}`]);
    await expectWholeLedger("2026-01-31");
  });

  test("an entry that is dated before the start is not hidden in the opening balances", async () => {
    await start();
    const id = await sale("2025-12-31");
    expect(await references()).toEqual([`entry #${id}`]);
  });

  test("names the numbers that several documents share", async () => {
    await start();
    await importDocuments(db, csv(
      "kind,number,date,partner_code,partner_name,account_code,amount",
      "expense,B-1,05/01/2569,V1,Vendor 1,5000,100", "expense,B-1,05/01/2569,V2,Vendor 2,5000,100", "invoice,I-1,05/01/2569,C1,Customer,4000,100",
    ), commit);
    expect((await loadOurBooks(db)).sharedNumbers).toEqual(["B-1"]);
  });
});
