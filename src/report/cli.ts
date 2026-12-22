import type { Decimal } from "decimal.js";
import { fail, withDatabase } from "../command.ts";
import { lastDayOf } from "../import/parse.ts";
import type { Db } from "../ledger.ts";
import { formatMoney } from "../money.ts";
import { balanceSheet, incomeStatement, type Section } from "./statements.ts";

const USAGE = `Usage: npm run report -- <report>
  profit <first month> <last month>   income statement
  balance <month>                     balance sheet at the end of the month
Write a month like 2569-01.`;

const printTotal = (label: string, amount: Decimal) => console.log(`${label.padEnd(30)}${formatMoney(amount).padStart(20)}`);

function printSection(title: string, { lines, total }: Section) {
  console.log(`\n${title}`);
  // The name comes last, because Thai letters do not line up in columns.
  for (const { code, name, amount } of lines) console.log(`  ${code.padEnd(28)}${formatMoney(amount).padStart(20)}  ${name}`);
  printTotal(`Total ${title.toLowerCase()}`, total);
}

async function profit(db: Db, [first, last]: string[]) {
  const [from, to] = [`${lastDayOf(first!).slice(0, 7)}-01`, lastDayOf(last!)];
  const statement = await incomeStatement(db, from, to);
  console.log(`Income statement, ${from} to ${to}`);
  printSection("Revenue", statement.revenue);
  printSection("Expenses", statement.expense);
  console.log("");
  printTotal("Profit", statement.profit);
}

async function balance(db: Db, [month]: string[]) {
  const asOf = lastDayOf(month!);
  const sheet = await balanceSheet(db, asOf);
  console.log(`Balance sheet on ${asOf}`);
  printSection("Assets", sheet.assets);
  printSection("Liabilities", sheet.liabilities);
  printSection("Equity", sheet.equity);
  console.log("");
  printTotal("Profit not closed yet", sheet.openProfit);
  printTotal("Total liabilities and equity", sheet.totalLiabilitiesAndEquity);
  printTotal("Difference", sheet.difference);
  if (!sheet.difference.isZero()) fail("The balance sheet does not balance");
}

const REPORTS: Record<string, { args: number; run: (db: Db, args: string[]) => Promise<void> }> = {
  profit: { args: 2, run: profit },
  balance: { args: 1, run: balance },
};

const [name = "", ...args] = process.argv.slice(2);
const report = Object.hasOwn(REPORTS, name) ? REPORTS[name] : undefined;
if (report?.args === args.length) await withDatabase((db) => report.run(db, args));
else fail(USAGE);
