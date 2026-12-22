import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { accounts, documents, journalEntries, partners, settlements } from "../src/db/schema";
import { outstanding, voidDocument } from "../src/documents";
import { importDocuments } from "../src/import/documents";
import { closePeriod } from "../src/ledger";
import { pool, resetDatabase } from "./db";
import { CHART } from "./golden";

const db = drizzle(pool);
const SAMPLE = readFileSync("test/fixtures/documents.csv");
const HEADER = "kind,number,date,partner_code,partner_name,account_code,amount,vat,withheld,settles";
const csv = (...rows: string[]) => new TextEncoder().encode([HEADER, ...rows].join("\n"));

const INVOICE = "invoice,INV-1,05/01/2569,C1,Customer,4000,100.00,7.00,,";
const RECEIPT = "receipt,R-1,06/01/2569,C1,Customer,1000,107.00,,,INV-1";

const commit = (...rows: string[]) => importDocuments(db, csv(...rows), { commit: true });

const counts = async () => ({
  partners: await db.$count(partners),
  documents: await db.$count(documents),
  entries: await db.$count(journalEntries),
  settlements: await db.$count(settlements),
});
const NOTHING = { partners: 0, documents: 0, entries: 0, settlements: 0 };

beforeEach(async () => {
  await resetDatabase();
  await db.insert(accounts).values([...CHART]);
  await pool.query("INSERT INTO periods (month) VALUES ('2026-01-01'), ('2026-02-01')");
});
afterAll(() => pool.end());

describe("importing documents", () => {
  test("saves the sample file, whatever the order of its rows", async () => {
    expect(await importDocuments(db, SAMPLE, { commit: true })).toEqual({
      committed: true, saved: 6, skipped: 0, newPartners: ["C001", "V001", "C002"], errors: [],
    });
    const open = await outstanding(db, "2026-02-28");
    expect(open.map((row) => [row.number, row.partner, row.amount])).toEqual([
      ["INV-003", 'ห้าง "ตัวอย่าง" ค, จำกัด', "963.00"],
      ["B-77", "ร้าน ตัวอย่าง ข", "2140.00"],
    ]);
  });

  test("a preview reports the same result and saves nothing", async () => {
    const preview = await importDocuments(db, SAMPLE, { commit: false });
    expect(preview).toMatchObject({ committed: false, saved: 6, newPartners: ["C001", "V001", "C002"], errors: [] });
    expect(await counts()).toEqual(NOTHING);
  });

  test("one bad row stops the whole file, and every problem is reported", async () => {
    const result = await commit(
      INVOICE,
      "invoice,INV-2,bad date,C1,Customer,4000,100,,,",
      "invoice,INV-3,05/01/2569,C1,Customer,9999,100,,,",
      "invoice,INV-4,05/03/2569,C1,Customer,4000,100,,,",
      "receipt,R-1,06/01/2569,C1,Customer,1000,107.01,,,INV-1",
      "receipt,R-2,06/01/2569,C1,Customer,1000,1,,,INV-X",
      "receipt,R-3,06/01/2569,C2,Other,1000,1,,,INV-1",
    );
    expect(result.committed).toBe(false);
    expect(result.errors).toEqual([
      { line: 3, message: "Invalid date: bad date" },
      { line: 4, message: "There is no account 9999" },
      { line: 5, message: "There is no accounting period for 2026-03-05" },
      { line: 6, message: "only 107.00 is outstanding on INV-1" },
      { line: 7, message: "There is no invoice INV-X to settle" },
      { line: 8, message: "INV-1 belongs to another partner" },
    ]);
    expect(await counts()).toEqual(NOTHING);
  });

  test("refuses a closed period", async () => {
    await closePeriod(db, "2026-01-01");
    const { errors } = await commit(INVOICE);
    expect(errors).toEqual([{ line: 2, message: expect.stringContaining("closed") }]);
  });

  test("a receipt settles an invoice from an earlier file", async () => {
    await commit(INVOICE);
    expect(await commit(RECEIPT)).toMatchObject({ committed: true, saved: 1, newPartners: [] });
    expect(await outstanding(db, "2026-01-31")).toEqual([]);
  });

  test("a payment settles the bill of its own vendor", async () => {
    const result = await commit(
      "expense,B-1,05/01/2569,V1,Vendor 1,5000,100,,,",
      "expense,B-1,05/01/2569,V2,Vendor 2,5000,100,,,",
      "payment,P-1,06/01/2569,V2,Vendor 2,1000,100,,,B-1",
    );
    expect(result.errors).toEqual([]);
    expect((await outstanding(db, "2026-01-31")).map((row) => row.partner)).toEqual(["Vendor 1"]);
  });

  test("a failure of the database itself is thrown, not blamed on a row", async () => {
    const unreachable = new pg.Pool({ host: "127.0.0.1", port: 1 });
    await expect(importDocuments(drizzle(unreachable), SAMPLE, { commit: true })).rejects.toThrow();
    await unreachable.end();
  });
});

describe("R5: importing the same documents again", () => {
  test("the same file adds nothing", async () => {
    await importDocuments(db, SAMPLE, { commit: true });
    const before = await counts();
    expect(await importDocuments(db, SAMPLE, { commit: true })).toEqual({
      committed: true, saved: 0, skipped: 6, newPartners: [], errors: [],
    });
    expect(await counts()).toEqual(before);
  });

  test("a file that overlaps an earlier one adds only the new documents", async () => {
    await commit(INVOICE);
    expect(await commit(INVOICE, RECEIPT)).toMatchObject({ committed: true, saved: 1, skipped: 1 });
  });

  test.each([
    ["date", "invoice,INV-1,06/01/2569,C1,Customer,4000,100.00,7.00,,"],
    ["account_code", "invoice,INV-1,05/01/2569,C1,Customer,4100,100.00,7.00,,"],
    ["amount", "invoice,INV-1,05/01/2569,C1,Customer,4000,100.01,7.00,,"],
    ["vat", "invoice,INV-1,05/01/2569,C1,Customer,4000,100.00,7.01,,"],
    ["partner_code", "invoice,INV-1,05/01/2569,C2,Other,4000,100.00,7.00,,"],
  ])("the same number with another %s is an error", async (column, row) => {
    await commit(INVOICE);
    const { committed, errors } = await commit(row);
    expect(committed).toBe(false);
    expect(errors[0]!.line).toBe(2);
    expect(errors[0]!.message).toContain(`invoice INV-1 is already saved with another`);
    expect(errors[0]!.message).toContain(column);
  });

  test("a receipt that now settles another invoice is an error", async () => {
    await commit(INVOICE, INVOICE.replace("INV-1", "INV-2"), RECEIPT);
    const { errors } = await commit(RECEIPT.replace("INV-1", "INV-2"));
    expect(errors).toEqual([{ line: 2, message: "receipt R-1 is already saved with another settles" }]);
  });

  test("a voided document is not brought back", async () => {
    await commit(INVOICE);
    const [invoice] = await outstanding(db, "2026-01-31");
    await voidDocument(db, invoice!.id, { entryDate: "2026-01-20", description: "void" });
    expect((await commit(INVOICE)).errors).toEqual([{ line: 2, message: "invoice INV-1 was voided" }]);
  });

  test("a known partner code with another name is an error", async () => {
    await commit(INVOICE);
    const { errors } = await commit("invoice,INV-2,05/01/2569,C1,Someone else,4000,100,,,");
    expect(errors).toEqual([{ line: 2, message: "Partner C1 is already saved as Customer" }]);
  });
});
