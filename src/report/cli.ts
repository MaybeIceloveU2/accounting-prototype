import type { Decimal } from "decimal.js";
import { fail, withDatabase } from "../command.ts";
import { lastDayOf } from "../import/parse.ts";
import type { Db } from "../ledger.ts";
import { formatMoney } from "../money.ts";
import { balanceSheet, incomeStatement, type Section } from "./statements.ts";
import { vatReport, withholdingReport, type TaxSide } from "./tax.ts";

const USAGE = `Usage: npm run report -- <report>
  profit <first month> <last month>   income statement
  balance <month>                     balance sheet at the end of the month
  vat <month>                         output and input VAT
  withholding <month>                 tax withheld by customers and from vendors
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

const taxLine = (label: string, base: string, tax: Decimal, rest = "") =>
  console.log(`${label.padEnd(32)}${base.padStart(20)}${formatMoney(tax).padStart(20)}  ${rest}`.trimEnd());

/** Prints one side of a tax report, and returns how many warnings it has. */
function printTaxSide(title: string, { rows, untaxed, base, tax, others, ledger, difference }: TaxSide): number {
  console.log(`\n${title}`);
  for (const row of rows) {
    const note = [row.isVoid && "void", row.rate].filter(Boolean).join(", ");
    taxLine(`  ${row.entryDate}  ${row.number}`, row.base ? formatMoney(row.base) : "unknown", row.tax, `${row.partner}${note && ` (${note})`}`);
    for (const warning of row.warnings) console.log(`    ! ${warning}`);
  }
  taxLine(`Total ${title.charAt(0).toLowerCase()}${title.slice(1)}`, formatMoney(base), tax);
  if (untaxed > 0) console.log(`Not listed, because they have no such tax: ${untaxed}`);
  for (const entry of others) taxLine(`  ${entry.entryDate}  ${entry.reference}`, "no document", entry.amount, entry.description);
  taxLine("Change of the account", "", ledger);
  taxLine("Difference", "", difference);
  if (!difference.isZero()) fail(`${title}: the documents do not explain the account`);
  return rows.reduce((count, row) => count + row.warnings.length, 0);
}

function printTaxReport(title: string, asOf: string, print: () => number) {
  console.log(`${title}, ${asOf.slice(0, 7)}\nFor checking only, not for filing.`);
  console.log(`\nWarnings: ${print()}`);
}

async function vat(db: Db, [month]: string[]) {
  const asOf = lastDayOf(month!);
  const { output, input, payable } = await vatReport(db, `${asOf.slice(0, 7)}-01`);
  printTaxReport("VAT", asOf, () => {
    const warnings = printTaxSide("Output VAT", output) + printTaxSide("Input VAT", input);
    console.log("");
    taxLine("Output minus input VAT", "", payable);
    return warnings;
  });
}

async function withholding(db: Db, [month]: string[]) {
  const asOf = lastDayOf(month!);
  const { byCustomers, fromVendors } = await withholdingReport(db, `${asOf.slice(0, 7)}-01`);
  printTaxReport("Withholding tax", asOf, () =>
    printTaxSide("Withheld by customers", byCustomers) + printTaxSide("Withheld from vendors", fromVendors));
}

const REPORTS: Record<string, { args: number; run: (db: Db, args: string[]) => Promise<void> }> = {
  profit: { args: 2, run: profit },
  balance: { args: 1, run: balance },
  vat: { args: 1, run: vat },
  withholding: { args: 1, run: withholding },
};

const [name = "", ...args] = process.argv.slice(2);
const report = Object.hasOwn(REPORTS, name) ? REPORTS[name] : undefined;
if (report?.args === args.length) {
  // One snapshot, so an entry that is posted meanwhile cannot show up as a difference.
  await withDatabase((db) => db.transaction((tx) => report.run(tx, args), { isolationLevel: "repeatable read", accessMode: "read only" }));
} else fail(USAGE);
