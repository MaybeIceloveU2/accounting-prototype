import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { accounts, documents, journalEntries, journalLines, partners } from "../src/db/schema";
import { outstanding, saveDocument, voidDocument, type NewDocument } from "../src/documents";
import { closePeriod, trialBalance } from "../src/ledger";
import { formatMoney, parseMoney } from "../src/money";
import { pool, resetDatabase } from "./db";
import { CHART, GOLDEN, type AccountName } from "./golden";

const db = drizzle(pool);
let accountIds: Map<string, number>;
let partnerId: number;

type Overrides = Partial<NewDocument> & Pick<NewDocument, "number">;

/** Saves a golden document, settling `settled` in full unless `overrides` says otherwise. */
function saveGolden(name: keyof typeof GOLDEN, overrides: Overrides, settled?: bigint) {
  const { account, ...document } = GOLDEN[name].document;
  const amount = document.amount.plus(document.vat);
  return saveDocument(db, {
    ...document,
    documentDate: "2026-01-15",
    partnerId,
    accountId: accountIds.get(account)!,
    settles: settled === undefined ? [] : [{ documentId: settled, amount }],
    ...overrides,
  });
}

async function linesOf(documentId: bigint) {
  const rows = await db
    .select({ name: accounts.name, debit: journalLines.debit, credit: journalLines.credit })
    .from(documents)
    .innerJoin(journalLines, eq(journalLines.entryId, documents.entryId))
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(eq(documents.id, documentId))
    .orderBy(asc(journalLines.lineNo));
  return rows.map((row) => [row.name, row.debit, row.credit]);
}

const open = async (asOf = "2026-01-31") => (await outstanding(db, asOf)).map((row) => [row.number, row.amount]);

/** The documents must explain the whole balance of the receivable and payable accounts. */
async function expectToMatchLedger(asOf: string) {
  const zero = parseMoney("0");
  const balance = (rows: { name: string; debit: string; credit: string }[], name: AccountName) => {
    const row = rows.find((candidate) => candidate.name === name);
    return row ? parseMoney(row.debit).minus(parseMoney(row.credit)) : zero;
  };
  const rows = await outstanding(db, asOf);
  const sum = (kind: string) =>
    rows.filter((row) => row.kind === kind).reduce((total, row) => total.plus(parseMoney(row.amount)), zero);
  const ledger = await trialBalance(db, asOf);
  expect({ asOf, receivable: formatMoney(sum("invoice")), payable: formatMoney(sum("expense")) }).toEqual({
    asOf,
    receivable: formatMoney(balance(ledger, "ลูกหนี้")),
    payable: formatMoney(balance(ledger, "เจ้าหนี้").negated()),
  });
}

beforeEach(async () => {
  await resetDatabase();
  const rows = await db.insert(accounts).values([...CHART]).returning();
  accountIds = new Map(rows.map((row) => [row.name, row.id]));
  const [partner] = await db.insert(partners).values({ code: "P1", name: "คู่ค้าสมมติ" }).returning();
  partnerId = partner!.id;
  await pool.query("INSERT INTO periods (month) VALUES ('2026-01-01'), ('2026-02-01')");
});
afterAll(() => pool.end());

describe("golden cases from documents only", () => {
  test("G1: invoice", async () => {
    const g1 = await saveGolden("G1", { number: "INV-1" });
    expect(await linesOf(g1)).toEqual(GOLDEN.G1.lines);
    expect(await open()).toEqual([["INV-1", "10700.00"]]);
  });

  test("G2: receipt in full", async () => {
    const g1 = await saveGolden("G1", { number: "INV-1" });
    const g2 = await saveGolden("G2", { number: "R-1" }, g1);
    expect(await linesOf(g2)).toEqual(GOLDEN.G2.lines);
    expect(await open()).toEqual([]);
  });

  test("G3: partial receipt leaves 5,700", async () => {
    const g1 = await saveGolden("G1", { number: "INV-1" });
    const g3 = await saveGolden("G3", { number: "R-1" }, g1);
    expect(await linesOf(g3)).toEqual(GOLDEN.G3.lines);
    expect(await open()).toEqual([["INV-1", "5700.00"]]);
  });

  test("G4: credit note", async () => {
    const g1 = await saveGolden("G1", { number: "INV-1" });
    const g4 = await saveGolden("G4", { number: "CN-1" }, g1);
    expect(await linesOf(g4)).toEqual(GOLDEN.G4.lines);
    expect(await open()).toEqual([["INV-1", "9630.00"]]);
  });

  test("G5 and G9: expense, then payment in full", async () => {
    const g5 = await saveGolden("G5", { number: "B-1" });
    expect(await linesOf(g5)).toEqual(GOLDEN.G5.lines);
    expect(await open()).toEqual([["B-1", "2140.00"]]);

    const g9 = await saveGolden("G9", { number: "P-1" }, g5);
    expect(await linesOf(g9)).toEqual(GOLDEN.G9.lines);
    expect(await open()).toEqual([]);
  });

  test("G6: receipt with tax withheld settles the whole invoice", async () => {
    const invoice = await saveGolden("G1", { number: "INV-1" });
    const g6 = await saveGolden("G6", { number: "R-1" }, invoice);
    expect(await linesOf(g6)).toEqual(GOLDEN.G6.lines);
    expect(await open()).toEqual([]);
  });

  test("G7: voiding G1", async () => {
    const g1 = await saveGolden("G1", { number: "INV-1" });
    await voidDocument(db, g1, { entryDate: "2026-01-20", description: "G7" });
    expect(await open("2026-01-19")).toEqual([["INV-1", "10700.00"]]);
    expect(await open("2026-01-20")).toEqual([]);
    for (const row of await trialBalance(db, "2026-01-20")) {
      expect(row).toMatchObject({ debit: "0.00", credit: "0.00" });
    }
  });

  test("G8: invoice with rounded VAT", async () => {
    expect(await linesOf(await saveGolden("G8", { number: "INV-1" }))).toEqual(GOLDEN.G8.lines);
  });

  test("G10: payment with tax withheld", async () => {
    const bill = await saveGolden("G5", { number: "B-1", amount: parseMoney("10000"), vat: parseMoney("700") });
    const g10 = await saveGolden("G10", { number: "P-1" }, bill);
    expect(await linesOf(g10)).toEqual(GOLDEN.G10.lines);
    expect(await open()).toEqual([]);
  });
});

test("outstanding amounts equal the ledger on every date", async () => {
  const first = await saveGolden("G1", { number: "INV-1", documentDate: "2026-01-05" });
  const second = await saveGolden("G8", { number: "INV-2", documentDate: "2026-01-06" });
  const bill = await saveGolden("G5", { number: "B-1", documentDate: "2026-01-07" });
  await saveGolden("G4", { number: "CN-1", documentDate: "2026-01-08" }, first);
  const receipt = await saveGolden("G3", {
    number: "R-1",
    documentDate: "2026-01-10",
    settles: [
      { documentId: second, amount: parseMoney("356.66") },
      { documentId: first, amount: parseMoney("4643.34") },
    ],
  });
  await saveGolden("G9", { number: "P-1", documentDate: "2026-01-12" }, bill);
  await voidDocument(db, receipt, { entryDate: "2026-01-20", description: "bounced" });
  await voidDocument(db, second, { entryDate: "2026-01-11", description: "voided with an earlier date" });

  expect(await open("2026-01-10")).toEqual([["INV-1", "4986.66"], ["B-1", "2140.00"]]);
  expect(await open("2026-01-31")).toEqual([["INV-1", "9630.00"]]);
  for (let day = 4; day <= 21; day++) await expectToMatchLedger(`2026-01-${String(day).padStart(2, "0")}`);
});

test("a late bill keeps its own date and is posted in an open period", async () => {
  await closePeriod(db, "2026-01-01");
  const id = await saveGolden("G5", { number: "B-1", documentDate: "2026-01-28", entryDate: "2026-02-02" });
  const [row] = await db
    .select({ documentDate: documents.documentDate, entryDate: journalEntries.entryDate })
    .from(documents)
    .innerJoin(journalEntries, eq(journalEntries.id, documents.entryId))
    .where(eq(documents.id, id));
  expect(row).toEqual({ documentDate: "2026-01-28", entryDate: "2026-02-02" });
  expect(await open("2026-01-31")).toEqual([]);
  expect(await open("2026-02-28")).toEqual([["B-1", "2140.00"]]);
});

test("a rejected document leaves no document and no entry", async () => {
  const g1 = await saveGolden("G1", { number: "INV-1" });
  const tooMuch = parseMoney("10700.01");
  await expect(
    saveGolden("G2", { number: "R-1", amount: tooMuch, settles: [{ documentId: g1, amount: tooMuch }] }),
  ).rejects.toMatchObject({ cause: { message: expect.stringContaining("only 10700.00 is outstanding") } });
  await expect(saveGolden("G1", { number: "INV-1" })).rejects.toMatchObject({
    cause: { constraint: "documents_own_number_unique" },
  });
  expect([await db.$count(documents), await db.$count(journalEntries)]).toEqual([1, 1]);
});

test("refuses a document date in another format", async () => {
  await expect(
    saveGolden("G1", { number: "INV-1", documentDate: "15/01/2026", entryDate: "2026-01-15" }),
  ).rejects.toThrow("Invalid date");
});

test("refuses to void a document that does not exist", async () => {
  await expect(voidDocument(db, 999n, { entryDate: "2026-01-15", description: "x" })).rejects.toThrow("does not exist");
});
