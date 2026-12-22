import { asc } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { accounts, journalEntries, journalLines } from "../src/db/schema";
import { closePeriod, postEntry, reverseEntry, trialBalance, type Line } from "../src/ledger";
import { parseMoney, roundMoney } from "../src/money";
import { pool, resetDatabase } from "./db";

const db = drizzle(pool);

// Synthetic chart of accounts. Codes are made up; names follow docs/GOLDEN_CASES.md.
const CHART = [
  { code: "1000", name: "ธนาคาร", type: "asset" },
  { code: "1100", name: "ลูกหนี้", type: "asset" },
  { code: "1200", name: "ภาษีซื้อ", type: "asset" },
  { code: "1300", name: "ภาษีถูกหัก ณ ที่จ่าย", type: "asset" },
  { code: "2000", name: "เจ้าหนี้", type: "liability" },
  { code: "2100", name: "ภาษีขาย", type: "liability" },
  { code: "4000", name: "รายได้", type: "revenue" },
  { code: "4100", name: "รับคืน/ส่วนลด", type: "revenue" },
  { code: "5000", name: "ค่าใช้จ่าย", type: "expense" },
] as const;
type AccountName = (typeof CHART)[number]["name"];

let accountIds: Map<string, number>;
const id = (name: AccountName) => accountIds.get(name)!;
const debit = (name: AccountName, amount: string): Line => ({ accountId: id(name), debit: parseMoney(amount) });
const credit = (name: AccountName, amount: string): Line => ({ accountId: id(name), credit: parseMoney(amount) });

const post = (description: string, lines: Line[], entryDate = "2026-01-15") =>
  postEntry(db, { entryDate, description, lines });
const postG1 = () => post("G1", [debit("ลูกหนี้", "10700"), credit("รายได้", "10000"), credit("ภาษีขาย", "700")]);

/** [account, debit, credit] for every account with movement, ordered by code. */
const balances = async (asOf = "2026-01-31") =>
  (await trialBalance(db, asOf)).map((row) => [row.name, row.debit, row.credit]);
const countEntries = () => db.$count(journalEntries);

beforeEach(async () => {
  await resetDatabase();
  const rows = await db.insert(accounts).values([...CHART]).returning();
  accountIds = new Map(rows.map((row) => [row.name, row.id]));
  await pool.query("INSERT INTO periods (month) VALUES ('2026-01-01'), ('2026-02-01')");
});
afterAll(() => pool.end());

describe("golden cases", () => {
  test("G1: credit sale", async () => {
    await postG1();
    expect(await balances()).toEqual([
      ["ลูกหนี้", "10700.00", "0.00"],
      ["ภาษีขาย", "0.00", "700.00"],
      ["รายได้", "0.00", "10000.00"],
    ]);
  });

  test("G2: customer pays G1 in full", async () => {
    await postG1();
    await post("G2", [debit("ธนาคาร", "10700"), credit("ลูกหนี้", "10700")]);
    expect(await balances()).toEqual([
      ["ธนาคาร", "10700.00", "0.00"],
      ["ลูกหนี้", "0.00", "0.00"],
      ["ภาษีขาย", "0.00", "700.00"],
      ["รายได้", "0.00", "10000.00"],
    ]);
  });

  test("G3: customer pays part of G1", async () => {
    await postG1();
    await post("G3", [debit("ธนาคาร", "5000"), credit("ลูกหนี้", "5000")]);
    expect(await balances()).toEqual([
      ["ธนาคาร", "5000.00", "0.00"],
      ["ลูกหนี้", "5700.00", "0.00"],
      ["ภาษีขาย", "0.00", "700.00"],
      ["รายได้", "0.00", "10000.00"],
    ]);
  });

  test("G4: credit note for G1", async () => {
    await postG1();
    await post("G4", [debit("รับคืน/ส่วนลด", "1000"), debit("ภาษีขาย", "70"), credit("ลูกหนี้", "1070")]);
    expect(await balances()).toEqual([
      ["ลูกหนี้", "9630.00", "0.00"],
      ["ภาษีขาย", "0.00", "630.00"],
      ["รายได้", "0.00", "10000.00"],
      ["รับคืน/ส่วนลด", "1000.00", "0.00"],
    ]);
  });

  test("G5: expense on credit", async () => {
    await post("G5", [debit("ค่าใช้จ่าย", "2000"), debit("ภาษีซื้อ", "140"), credit("เจ้าหนี้", "2140")]);
    expect(await balances()).toEqual([
      ["ภาษีซื้อ", "140.00", "0.00"],
      ["เจ้าหนี้", "0.00", "2140.00"],
      ["ค่าใช้จ่าย", "2000.00", "0.00"],
    ]);
  });

  test("G6: receipt with 3% tax withheld", async () => {
    await post("G6", [
      debit("ธนาคาร", "10400"),
      debit("ภาษีถูกหัก ณ ที่จ่าย", "300"),
      credit("ลูกหนี้", "10700"),
    ]);
    expect(await balances()).toEqual([
      ["ธนาคาร", "10400.00", "0.00"],
      ["ลูกหนี้", "0.00", "10700.00"],
      ["ภาษีถูกหัก ณ ที่จ่าย", "300.00", "0.00"],
    ]);
  });

  test("G7: reversal of G1", async () => {
    const original = await postG1();
    const reversal = await reverseEntry(db, original, { entryDate: "2026-01-20", description: "G7" });

    const lines = await db.select().from(journalLines).orderBy(asc(journalLines.entryId), asc(journalLines.lineNo));
    expect(lines.filter((line) => line.entryId === reversal)).toEqual([
      { entryId: reversal, lineNo: 1, accountId: id("ลูกหนี้"), debit: "0.00", credit: "10700.00" },
      { entryId: reversal, lineNo: 2, accountId: id("รายได้"), debit: "10000.00", credit: "0.00" },
      { entryId: reversal, lineNo: 3, accountId: id("ภาษีขาย"), debit: "700.00", credit: "0.00" },
    ]);
    expect(await balances()).toEqual([
      ["ลูกหนี้", "0.00", "0.00"],
      ["ภาษีขาย", "0.00", "0.00"],
      ["รายได้", "0.00", "0.00"],
    ]);
  });

  test("G8: VAT rounded to 23.33", async () => {
    const base = parseMoney("333.33");
    const vat = roundMoney(base.times("0.07"));
    await post("G8", [
      { accountId: id("ลูกหนี้"), debit: base.plus(vat) },
      { accountId: id("รายได้"), credit: base },
      { accountId: id("ภาษีขาย"), credit: vat },
    ]);
    expect(await balances()).toEqual([
      ["ลูกหนี้", "356.66", "0.00"],
      ["ภาษีขาย", "0.00", "23.33"],
      ["รายได้", "0.00", "333.33"],
    ]);
  });
});

test("R1: refuses an unbalanced entry and names both totals", async () => {
  await expect(post("R1", [debit("ธนาคาร", "100"), credit("รายได้", "99.99")])).rejects.toThrow(
    "debit 100.00, credit 99.99",
  );
});

test("refuses an amount that was not rounded", async () => {
  const amount = parseMoney("333.33").times("0.07");
  await expect(
    postEntry(db, {
      entryDate: "2026-01-15",
      description: "unrounded",
      lines: [{ accountId: id("ธนาคาร"), debit: amount }, { accountId: id("รายได้"), credit: amount }],
    }),
  ).rejects.toThrow("not rounded");
  expect(await countEntries()).toBe(0);
});

test("a failing line leaves nothing behind", async () => {
  const unknown: Line = { accountId: 999, credit: parseMoney("100") };
  await expect(post("unknown account", [debit("ธนาคาร", "100"), unknown])).rejects.toMatchObject({
    cause: { constraint: "journal_lines_account_id_accounts_id_fk" },
  });
  expect(await countEntries()).toBe(0);
});

test("posting is undone when the caller's transaction fails", async () => {
  await expect(
    db.transaction(async (tx) => {
      await postEntry(tx, {
        entryDate: "2026-01-15",
        description: "part of a document",
        lines: [debit("ธนาคาร", "100"), credit("รายได้", "100")],
      });
      throw new Error("document failed");
    }),
  ).rejects.toThrow("document failed");
  expect(await countEntries()).toBe(0);
});

test("R3: refuses to post into a closed period, but accepts a reversal in an open one", async () => {
  const original = await postG1();
  await closePeriod(db, "2026-01-01");
  await expect(postG1()).rejects.toMatchObject({ cause: { message: expect.stringContaining("is closed") } });

  await reverseEntry(db, original, { entryDate: "2026-02-01", description: "correction" });
  expect((await balances("2026-01-31"))[0]).toEqual(["ลูกหนี้", "10700.00", "0.00"]);
  expect((await balances("2026-02-28"))[0]).toEqual(["ลูกหนี้", "0.00", "0.00"]);
});

test("refuses to close a period that does not exist", async () => {
  await expect(closePeriod(db, "2030-01-01")).rejects.toThrow("does not exist");
});

test("R4: refuses to reverse an entry twice, but a reversal can be reversed", async () => {
  const original = await postG1();
  const reversal = await reverseEntry(db, original, { entryDate: "2026-01-20", description: "first" });
  await expect(
    reverseEntry(db, original, { entryDate: "2026-01-21", description: "second" }),
  ).rejects.toMatchObject({ cause: { constraint: "journal_entries_reverses_entry_id_unique" } });

  await reverseEntry(db, reversal, { entryDate: "2026-01-22", description: "undo" });
  expect((await balances())[0]).toEqual(["ลูกหนี้", "10700.00", "0.00"]);
});

test("refuses a reversal dated before the original", async () => {
  const original = await postG1();
  await expect(
    reverseEntry(db, original, { entryDate: "2026-01-14", description: "too early" }),
  ).rejects.toThrow("before the original");
  await expect(
    reverseEntry(db, original, { entryDate: "2026-01-15", description: "same day" }),
  ).resolves.toBeDefined();
});

test("refuses to reverse an entry that does not exist", async () => {
  await expect(reverseEntry(db, 999n, { entryDate: "2026-01-15", description: "x" })).rejects.toThrow("does not exist");
});

test.each(["15/01/2026", "2026-1-5", "today", "2026-01-15T00:00:00Z"])("refuses the date %s", async (date) => {
  await expect(post("bad date", [debit("ธนาคาร", "1"), credit("รายได้", "1")], date)).rejects.toThrow("Invalid date");
  await expect(trialBalance(db, date)).rejects.toThrow("Invalid date");
});

test("the trial balance includes its own date and nothing later", async () => {
  await post("day 15", [debit("ธนาคาร", "100"), credit("รายได้", "100")], "2026-01-15");
  await post("day 16", [debit("ธนาคาร", "1"), credit("รายได้", "1")], "2026-01-16");
  expect(await balances("2026-01-14")).toEqual([]);
  expect((await balances("2026-01-15"))[0]).toEqual(["ธนาคาร", "100.00", "0.00"]);
  expect((await balances("2026-01-16"))[0]).toEqual(["ธนาคาร", "101.00", "0.00"]);
});
