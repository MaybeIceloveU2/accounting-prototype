import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, expect, test } from "vitest";
import { importDocuments } from "../src/import/documents";
import { importJournal } from "../src/import/journal";
import { importAccounts, openYear } from "../src/import/setup";
import { formatMoney } from "../src/money";
import { balanceSheet, incomeStatement, type Section } from "../src/report/statements";
import { pool, resetDatabase } from "./db";

const db = drizzle(pool);
const fixture = (name: string) => readFileSync(`test/fixtures/${name}.csv`);
const commit = { commit: true };

const show = ({ lines, total }: Section) => [...lines.map((line) => [line.code, formatMoney(line.amount)]), formatMoney(total)];
async function profit(from: string, to: string) {
  const { revenue, expense, profit } = await incomeStatement(db, from, to);
  return { revenue: show(revenue), expense: show(expense), profit: formatMoney(profit) };
}
async function balance(asOf: string) {
  const { assets, liabilities, equity, openProfit, difference } = await balanceSheet(db, asOf);
  return {
    assets: show(assets), liabilities: show(liabilities), equity: show(equity),
    openProfit: formatMoney(openProfit), difference: formatMoney(difference),
  };
}

beforeEach(async () => {
  await resetDatabase();
  await importAccounts(db, fixture("accounts"), commit);
  await openYear(db, "2025");
});
afterAll(() => pool.end());

test("F1: the statements of one month", async () => {
  expect((await importDocuments(db, fixture("statement-documents"), commit)).errors).toEqual([]);
  expect(await profit("2025-01-01", "2025-01-31")).toEqual({
    revenue: [["4000", "20000.00"], ["4100", "-1000.00"], "19000.00"], expense: [["5000", "12000.00"], "12000.00"], profit: "7000.00",
  });
  expect(await balance("2025-01-31")).toEqual({
    assets: [["1000", "2860.00"], ["1100", "4630.00"], ["1200", "840.00"], ["1300", "300.00"], "8630.00"],
    liabilities: [["2000", "0.00"], ["2100", "1330.00"], ["2200", "300.00"], "1630.00"],
    equity: ["0.00"], openProfit: "7000.00", difference: "0.00",
  });
});

test("the income statement covers its first and last day and nothing else", async () => {
  const sale = (date: string, amount: number) => [`${date},${date},sale,1000,${amount},`, `${date},${date},sale,4000,,${amount}`];
  await importJournal(db, new TextEncoder().encode([
    "reference,date,description,account_code,debit,credit",
    ...sale("2025-01-31", 1), ...sale("2025-02-01", 10), ...sale("2025-02-28", 100), ...sale("2025-03-01", 1000),
  ].join("\n")), commit);
  expect((await profit("2025-02-01", "2025-02-28")).profit).toBe("110.00");
  expect((await balance("2025-02-28")).openProfit).toBe("111.00");
});

test("assets equal liabilities plus equity on every day", async () => {
  await importDocuments(db, fixture("statement-documents"), commit);
  for (let day = 1; day <= 31; day += 1) {
    expect(await balance(`2025-01-${String(day).padStart(2, "0")}`)).toMatchObject({ difference: "0.00" });
  }
});

test("an empty ledger has empty statements", async () => {
  expect(await profit("2025-01-01", "2025-12-31")).toEqual({ revenue: ["0.00"], expense: ["0.00"], profit: "0.00" });
  expect(await balance("2025-12-31")).toMatchObject({ assets: ["0.00"], difference: "0.00" });
});

test("refuses dates in another form, and a period that ends before it starts", async () => {
  await expect(incomeStatement(db, "2025-1-1", "2025-01-31")).rejects.toThrow("Invalid date");
  await expect(incomeStatement(db, "2025-02-01", "2025-01-31")).rejects.toThrow("ends before it starts");
  await expect(balanceSheet(db, "31/01/2568")).rejects.toThrow("Invalid date");
});
