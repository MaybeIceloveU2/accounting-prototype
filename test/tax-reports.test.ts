import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { documents } from "../src/db/schema";
import { voidDocument } from "../src/documents";
import { importDocuments } from "../src/import/documents";
import { importJournal } from "../src/import/journal";
import { importRates } from "../src/import/rates";
import { importAccounts, importOpening, openYear } from "../src/import/setup";
import { formatMoney } from "../src/money";
import { vatReport, withholdingReport, type TaxSide } from "../src/report/tax";
import { pool, resetDatabase } from "./db";

const db = drizzle(pool);
const fixture = (name: string) => readFileSync(`test/fixtures/${name}.csv`);
const csv = (...rows: string[]) => new TextEncoder().encode(rows.join("\n"));
const commit = { commit: true };

async function save(...rows: string[]) {
  const header = "kind,number,date,entry_date,partner_code,partner_name,account_code,amount,vat,withheld,settles";
  expect((await importDocuments(db, csv(header, ...rows), commit)).errors).toEqual([]);
}
async function saveJournal(...rows: string[]) {
  expect((await importJournal(db, csv("reference,date,description,account_code,debit,credit", ...rows), commit)).errors).toEqual([]);
}
async function voidNumber(number: string, entryDate: string) {
  const [document] = await db.select().from(documents).where(eq(documents.number, number));
  await voidDocument(db, document!.id, { entryDate, description: `void ${number}` });
}

const rowsOf = (side: TaxSide) => side.rows.map((row) => [row.number, row.base && formatMoney(row.base), formatMoney(row.tax), row.warnings]);
const totalsOf = ({ base, tax, ledger, difference }: TaxSide) => [base, tax, ledger, difference].map(formatMoney);

beforeEach(async () => {
  await resetDatabase();
  await importAccounts(db, fixture("accounts"), commit);
  await importRates(db, readFileSync("docs/tax-rates.csv"), commit);
  await openYear(db, "2025");
});
afterAll(() => pool.end());

describe("VAT", () => {
  test("V1: the VAT of F1", async () => {
    await importDocuments(db, fixture("statement-documents"), commit);
    const { output, input, payable } = await vatReport(db, "2025-01-01");
    expect(rowsOf(output)).toEqual([
      ["INV-G1", "10000.00", "700.00", []], ["CN-G4", "-1000.00", "-70.00", []], ["INV-G6", "10000.00", "700.00", []],
    ]);
    expect(rowsOf(input)).toEqual([["B-G5", "2000.00", "140.00", []], ["B-G10", "10000.00", "700.00", []]]);
    expect(totalsOf(output)).toEqual(["19000.00", "1330.00", "1330.00", "0.00"]);
    expect(totalsOf(input)).toEqual(["12000.00", "840.00", "840.00", "0.00"]);
    expect(formatMoney(payable)).toBe("490.00");
  });

  test("V2: warns when the VAT differs from the rate by 0.01", async () => {
    await save("invoice,INV-1,05/01/2568,,C1,Customer,4000,333.33,23.34,,", "invoice,INV-2,05/01/2568,,C1,Customer,4000,333.33,23.33,,");
    expect(rowsOf((await vatReport(db, "2025-01-01")).output)).toEqual([
      ["INV-1", "333.33", "23.34", ["differs by 0.01 from standard 7.00%, which is 23.33"]], ["INV-2", "333.33", "23.33", []],
    ]);
  });

  test("V3: input VAT of January can be used until July", async () => {
    await save(
      "expense,B-1,31/01/2568,31/07/2568,V1,Vendor,5000,100,7,,", "expense,B-2,31/01/2568,01/08/2568,V1,Vendor,5000,100,7,,",
    );
    expect(rowsOf((await vatReport(db, "2025-07-01")).input)).toEqual([["B-1", "100.00", "7.00", []]]);
    expect(rowsOf((await vatReport(db, "2025-08-01")).input)).toEqual([
      ["B-2", "100.00", "7.00", ["dated 2025-01-31, so it could only be used until 2025-07"]],
    ]);
  });

  test("V3: the six months continue into the next year", async () => {
    await openYear(db, "2026");
    await save("expense,B-1,15/08/2568,28/02/2569,V1,Vendor,5000,100,7,,", "expense,B-2,15/08/2568,01/03/2569,V1,Vendor,5000,100,7,,");
    expect(rowsOf((await vatReport(db, "2026-02-01")).input)[0]![3]).toEqual([]);
    expect(rowsOf((await vatReport(db, "2026-03-01")).input)[0]![3]).toEqual(["dated 2025-08-15, so it could only be used until 2026-02"]);
  });

  test("V4: voiding in a later month takes the VAT back in that month", async () => {
    await save("invoice,INV-1,05/01/2568,,C1,Customer,4000,10000,700,,");
    await voidNumber("INV-1", "2025-02-03");
    expect(rowsOf((await vatReport(db, "2025-01-01")).output)).toEqual([["INV-1", "10000.00", "700.00", []]]);
    expect(rowsOf((await vatReport(db, "2025-02-01")).output)).toEqual([
      ["INV-1", "-10000.00", "-700.00", ["voided, but entered in another month (2025-01)"]],
    ]);
  });

  test("a document voided in its own month adds up to zero without a warning", async () => {
    await save("invoice,INV-1,05/01/2568,,C1,Customer,4000,10000,700,,");
    await voidNumber("INV-1", "2025-01-06");
    const { output } = await vatReport(db, "2025-01-01");
    expect(rowsOf(output).map((row) => row.slice(2))).toEqual([["700.00", []], ["-700.00", []]]);
    expect(totalsOf(output)).toEqual(["0.00", "0.00", "0.00", "0.00"]);
  });

  test("warns about a sale entered in another month, and a purchase entered before its date", async () => {
    await save("invoice,INV-1,31/01/2568,01/02/2568,C1,Customer,4000,100,7,,", "expense,B-1,01/03/2568,28/02/2568,V1,Vendor,5000,100,7,,");
    const { output, input } = await vatReport(db, "2025-02-01");
    expect(output.rows[0]!.warnings).toEqual(["dated 2025-01-31, in another month"]);
    expect(input.rows[0]!.warnings).toEqual(["dated 2025-03-01, in another month"]);
  });

  test("warns when no rate is known for the date, and does not guess one", async () => {
    await importRates(db, csv("tax,category,rate,valid_from,valid_to,source", "vat,standard,7,2025-01-01,2025-01-31,decree"), commit);
    await save("invoice,INV-1,31/01/2568,,C1,Customer,4000,100,7,,", "invoice,INV-2,01/02/2568,,C1,Customer,4000,100,7,,");
    expect((await vatReport(db, "2025-01-01")).output.rows[0]!.warnings).toEqual([]);
    expect((await vatReport(db, "2025-02-01")).output.rows[0]!.warnings).toEqual(["no vat rate is known for 2025-02-01"]);
  });

  test("counts documents without VAT instead of listing them", async () => {
    await save("invoice,INV-1,05/01/2568,,C1,Customer,4000,100,,,", "expense,B-1,05/01/2568,,V1,Vendor,5000,100,7,,");
    const { output, input } = await vatReport(db, "2025-01-01");
    expect([output.rows.length, output.untaxed, input.rows.length, input.untaxed]).toEqual([0, 1, 1, 0]);
  });

  test("lists entries without a document apart, because they are not VAT of the month", async () => {
    await save("invoice,INV-1,05/01/2568,,C1,Customer,4000,10000,700,,");
    await saveJournal("JV-1,15/02/2568,VAT of January,2100,700,", "JV-1,15/02/2568,VAT of January,1000,,700");
    const { output } = await vatReport(db, "2025-02-01");
    expect(totalsOf(output)).toEqual(["0.00", "0.00", "-700.00", "0.00"]);
    expect(output.others.map((entry) => [entry.reference, entry.entryDate, formatMoney(entry.amount)])).toEqual([["JV-1", "2025-02-15", "-700.00"]]);
  });

  test("shows a document that used the VAT account for its amount as a difference", async () => {
    await save("expense,B-1,05/01/2568,,V1,Vendor,1200,100,,,");
    expect(totalsOf((await vatReport(db, "2025-01-01")).input)).toEqual(["0.00", "0.00", "100.00", "100.00"]);
  });

  test("refuses a month that is not written as its first day", async () => {
    await expect(vatReport(db, "2025-01-31")).rejects.toThrow("Invalid month: 2025-01-31");
  });
});

describe("withholding tax", () => {
  const warnings = (side: TaxSide) => side.rows.map((row) => row.warnings);
  const BILL = "expense,B-1,05/01/2568,,V1,Vendor,5000,10000,700,,";

  test("W1: the withholding tax of F1", async () => {
    await importDocuments(db, fixture("statement-documents"), commit);
    const { byCustomers, fromVendors } = await withholdingReport(db, "2025-01-01");
    expect(rowsOf(byCustomers)).toEqual([["R-G6", "10000.00", "300.00", []]]);
    expect(rowsOf(fromVendors)).toEqual([["P-G10", "10000.00", "300.00", []]]);
    expect(totalsOf(byCustomers)).toEqual(["10000.00", "300.00", "300.00", "0.00"]);
    expect(totalsOf(fromVendors)).toEqual(["10000.00", "300.00", "300.00", "0.00"]);
  });

  test("W2: half of a bill has half of its base", async () => {
    await save(BILL, "payment,P-1,10/01/2568,,V1,Vendor,1000,5350,,150,B-1");
    const { fromVendors } = await withholdingReport(db, "2025-01-01");
    expect(rowsOf(fromVendors)).toEqual([["P-1", "5000.00", "150.00", []]]);
    expect(fromVendors.rows[0]!.rate).toBe("service 3.00%");
  });

  test("one payment for several bills adds up their bases, and rounds once", async () => {
    await save(
      "expense,B-1,05/01/2568,,V1,Vendor,5000,100,7,,", "expense,B-2,05/01/2568,,V1,Vendor,5000,100,,,",
      "payment,P-1,10/01/2568,,V1,Vendor,1000,50,,2,B-1", "payment,P-1,10/01/2568,,V1,Vendor,1000,20,,0,B-2",
    );
    expect(rowsOf((await withholdingReport(db, "2025-01-01")).fromVendors)).toEqual([["P-1", "66.73", "2.00", []]]);
  });

  test("names every category that has the rate", async () => {
    await save(BILL, "payment,P-1,10/01/2568,,V1,Vendor,1000,10700,,100,B-1");
    expect((await withholdingReport(db, "2025-01-01")).fromVendors.rows[0]!.rate).toBe("electronic 1.00%, transport 1.00%");
  });

  test("warns when no rate gives the tax withheld", async () => {
    await save(BILL, "payment,P-1,10/01/2568,,V1,Vendor,1000,10700,,321,B-1");
    expect(warnings((await withholdingReport(db, "2025-01-01")).fromVendors)).toEqual([["differs by 21.00 from service 3.00%, which is 300.00"]]);
  });

  test("warns when the payment is entered in another month, or voided in one", async () => {
    await save(BILL, "payment,P-1,31/01/2568,01/02/2568,V1,Vendor,1000,10700,,300,B-1");
    await voidNumber("P-1", "2025-03-01");
    expect(warnings((await withholdingReport(db, "2025-02-01")).fromVendors)).toEqual([["dated 2025-01-31, in another month"]]);
    const { fromVendors } = await withholdingReport(db, "2025-03-01");
    expect(rowsOf(fromVendors)).toEqual([["P-1", "-10000.00", "-300.00", ["voided, but entered in another month (2025-02)"]]]);
  });

  test("does not guess the base of an opening document, because its VAT is unknown", async () => {
    await resetDatabase();
    await importAccounts(db, fixture("accounts"), commit);
    await importRates(db, readFileSync("docs/tax-rates.csv"), commit);
    await importOpening(db, { date: "2025-12-31", balances: fixture("opening-balances"), documents: fixture("opening-documents") }, commit);
    await openYear(db, "2026");
    await save("receipt,R-1,05/01/2569,,C001,บริษัท ตัวอย่าง ก จำกัด,1000,10700,,300,INV-OLD-1");
    const { byCustomers } = await withholdingReport(db, "2026-01-01");
    expect(rowsOf(byCustomers)).toEqual([["R-1", undefined, "300.00", ["the base is unknown, because INV-OLD-1 is an opening document"]]]);
    expect(totalsOf(byCustomers)).toEqual(["0.00", "300.00", "300.00", "0.00"]);
  });
});
