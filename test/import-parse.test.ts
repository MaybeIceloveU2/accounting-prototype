import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parseDate, parseDocuments, parseTable } from "../src/import/parse";
import { formatMoney } from "../src/money";

const fixture = (name: string) => readFileSync(`test/fixtures/${name}`);
const bytes = (text: string) => new TextEncoder().encode(text);

const HEADER = "kind,number,date,partner_code,partner_name,account_code,amount,vat,withheld,settles";
const parse = (...rows: string[]) => parseDocuments(bytes([HEADER, ...rows].join("\n")));
const INVOICE = "invoice,INV-1,05/01/2569,C1,Customer,4000,100.00,7.00,,";

describe("dates", () => {
  test.each([
    ["05/01/2569", "2026-01-05"],
    ["5/1/2569", "2026-01-05"],
    ["05/01/2026", "2026-01-05"],
    ["2026-01-05", "2026-01-05"],
    ["2569-01-05", "2026-01-05"],
    ["29/02/2567", "2024-02-29"],
  ])("reads %s as %s", (value, expected) => expect(parseDate(value)).toBe(expected));

  test.each(["31/02/2569", "29/02/2569", "13/13/2026", "05/01/69", "5 ม.ค. 2569", "", "2026-01-05T00:00"])(
    "refuses %j",
    (value) => expect(() => parseDate(value)).toThrow("Invalid date"),
  );
});

describe("tables", () => {
  const columns = { required: ["code", "name"], optional: ["note"] } as const;

  test("reads columns in any order, with a byte order mark and blank lines", () => {
    const table = parseTable(bytes("\uFEFFname, code\r\n\r\n ชื่อ ,1\r\n"), columns);
    expect(table).toEqual({ rows: [{ line: 3, values: { name: "ชื่อ", code: "1", note: "" } }], errors: [] });
  });

  test.each([
    ["a missing column", "code\n1", "Missing column: name"],
    ["an unknown column", "code,name,extra\n1,a,b", "Unknown column: extra"],
    ["a repeated column", "code,name,code\n1,a,2", "Repeated column: code"],
    ["an empty file", "", "Missing column: code"],
  ])("rejects %s", (_case, text, message) => {
    expect(parseTable(bytes(text), columns)).toEqual({ rows: [], errors: [{ line: 1, message }] });
  });

  test("rejects a row whose cells do not match the header, and keeps the others", () => {
    const table = parseTable(bytes("code,name\n1,a,b\n2,c"), columns);
    expect(table.errors).toEqual([{ line: 2, message: "Expected 2 cells, found 3" }]);
    expect(table.rows.map((row) => row.line)).toEqual([3]);
  });

  test("reports a broken quote instead of guessing", () => {
    const table = parseTable(bytes('code,name\n1,"a\n2,b'), columns);
    expect(table.rows).toEqual([]);
    expect(table.errors).toHaveLength(1);
  });
});

describe("documents", () => {
  test("reads the sample file", () => {
    const { documents, errors } = parseDocuments(fixture("documents.csv"));
    expect(errors).toEqual([]);
    expect(documents.map((document) => document.number)).toEqual(["R-001", "INV-001", "INV-002", "B-77", "CN-001", "INV-003"]);
    expect(documents.find((document) => document.number === "B-77")).toMatchObject({
      documentDate: "2026-01-28", entryDate: "2026-02-02", partnerCode: "V001", accountCode: "5000",
    });
    expect(documents.at(-1)!.partnerName).toBe('ห้าง "ตัวอย่าง" ค, จำกัด');
  });

  test("adds up the rows of a receipt that settles two invoices", () => {
    const receipt = parseDocuments(fixture("documents.csv")).documents[0]!;
    expect([receipt.amount, receipt.vat, receipt.withheld].map(formatMoney)).toEqual(["11235.00", "0.00", "300.00"]);
    expect(receipt.settles.map(({ number, amount }) => [number, formatMoney(amount)])).toEqual([
      ["INV-001", "10700.00"], ["INV-002", "535.00"],
    ]);
  });

  test("a credit note settles its amount including VAT", () => {
    const note = parseDocuments(fixture("documents.csv")).documents.find(({ kind }) => kind === "credit_note")!;
    expect(formatMoney(note.settles[0]!.amount)).toBe("107.00");
  });

  test("reads Thai text saved as Windows-874", () => {
    const { documents, errors } = parseDocuments(fixture("documents-windows-874.csv"));
    expect(errors).toEqual([]);
    expect(documents[0]!.partnerName).toBe("บริษัท ตัวอย่าง ก จำกัด");
  });

  test.each([
    ["kind", "sale,INV-1,05/01/2569,C1,Customer,4000,100,,,", "Unknown kind: sale"],
    ["date", "invoice,INV-1,31/02/2569,C1,Customer,4000,100,,,", "Invalid date: 31/02/2569"],
    ["amount", "invoice,INV-1,05/01/2569,C1,Customer,4000,1.234,,,", "Invalid amount: 1.234"],
    ["thousands separator", 'invoice,INV-1,05/01/2569,C1,Customer,4000,"1,00",,,', "Invalid amount: 1,00"],
    ["negative amount", "invoice,INV-1,05/01/2569,C1,Customer,4000,-5,,,", "Invalid amount: -5"],
    ["empty number", "invoice,,05/01/2569,C1,Customer,4000,100,,,", "Missing number"],
    ["empty amount", "invoice,INV-1,05/01/2569,C1,Customer,4000,,,,", "Missing amount"],
    ["receipt without a target", "receipt,R-1,05/01/2569,C1,Customer,1000,100,,,", "Missing settles"],
    ["invoice with a target", "invoice,INV-1,05/01/2569,C1,Customer,4000,100,,,INV-0", "invoice cannot settle"],
  ])("rejects a bad %s", (_case, row, message) => {
    const { documents, errors } = parse(row);
    expect(documents).toEqual([]);
    expect(errors).toEqual([{ line: 2, message: expect.stringContaining(message) }]);
  });

  test("reports every bad row, not only the first", () => {
    const { errors } = parse("sale,X,05/01/2569,C1,Customer,4000,1,,,", INVOICE, "invoice,Y,bad,C1,Customer,4000,1,,,");
    expect(errors.map((error) => error.line)).toEqual([2, 4]);
  });

  test("rejects an invoice number that appears twice", () => {
    expect(parse(INVOICE, INVOICE).errors).toEqual([{ line: 3, message: "invoice INV-1 is already on line 2" }]);
  });

  test("two vendors may use the same number", () => {
    const { documents, errors } = parse(
      "expense,B-1,05/01/2569,V1,Vendor 1,5000,100,,,", "expense,B-1,05/01/2569,V2,Vendor 2,5000,100,,,",
    );
    expect([documents.length, errors.length]).toEqual([2, 0]);
  });

  test("rejects receipt rows that disagree, and drops the whole receipt", () => {
    const { documents, errors } = parse(
      "receipt,R-1,05/01/2569,C1,Customer,1000,100,,,INV-1", "receipt,R-1,06/01/2569,C1,Customer,1000,100,,,INV-2",
    );
    expect(documents).toEqual([]);
    expect(errors).toEqual([{ line: 3, message: "receipt R-1 differs from line 2: date" }]);
  });

  test("a bad row drops the other rows of its receipt", () => {
    const { documents, errors } = parse(
      "receipt,R-1,05/01/2569,C1,Customer,1000,100,,,INV-1", "receipt,R-1,05/01/2569,C1,Customer,1000,x,,,INV-2",
    );
    expect(documents).toEqual([]);
    expect(errors.map((error) => error.line)).toEqual([3]);
  });

  test("a row with an extra cell drops every document, because nobody knows which one it belongs to", () => {
    const { documents, errors } = parse(
      INVOICE, "receipt,R-1,05/01/2569,C1,Customer,1000,100,,,INV-1", "receipt,R-1,05/01/2569,C1,Customer,1000,100,,,INV-2,x",
    );
    expect(documents).toEqual([]);
    expect(errors).toEqual([{ line: 4, message: "Expected 10 cells, found 11" }]);
  });

  test("so does a row without a number", () => {
    const { documents, errors } = parse(
      "receipt,R-1,05/01/2569,C1,Customer,1000,100,,,INV-1", "receipt,,05/01/2569,C1,Customer,1000,100,,,INV-2",
    );
    expect(documents).toEqual([]);
    expect(errors).toEqual([{ line: 3, message: "Missing number" }]);
  });
});
