import type { Decimal } from "decimal.js";
import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import { accounts, accountType, journalEntries, journalLines } from "../db/schema.ts";
import { assertDate, type Db } from "../ledger.ts";
import { parseMoney } from "../money.ts";

type AccountType = (typeof accountType.enumValues)[number];

export type Section = { lines: { code: string; name: string; amount: Decimal }[]; total: Decimal };

const ZERO = parseMoney("0");
const NORMAL_DEBIT: readonly AccountType[] = ["asset", "expense"];

/** Accounts with movement in the period, by type. Amounts are positive on the normal side of the type. */
async function sectionsOf(db: Db, { from, to }: { from?: string; to: string }): Promise<Record<AccountType, Section>> {
  const rows = await db
    .select({
      type: accounts.type, code: accounts.code, name: accounts.name,
      net: sql<string>`sum(${journalLines.debit} - ${journalLines.credit})`,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.entryId))
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(and(
      lte(journalEntries.entryDate, to),
      // A closing entry empties the accounts of a year, but does not change what the year earned.
      from === undefined ? undefined : and(gte(journalEntries.entryDate, from), eq(journalEntries.closing, false)),
    ))
    .groupBy(accounts.id)
    .orderBy(asc(accounts.code));

  const section = (type: AccountType): Section => {
    const lines = rows.filter((row) => row.type === type).map(({ code, name, net }) => {
      const amount = parseMoney(net);
      return { code, name, amount: NORMAL_DEBIT.includes(type) ? amount : ZERO.minus(amount) };
    });
    return { lines, total: lines.reduce((sum, { amount }) => sum.plus(amount), ZERO) };
  };
  return {
    asset: section("asset"), liability: section("liability"), equity: section("equity"),
    revenue: section("revenue"), expense: section("expense"),
  };
}

export async function incomeStatement(db: Db, from: string, to: string) {
  assertDate(from);
  assertDate(to);
  if (to < from) throw new Error(`The period ends before it starts: ${from} to ${to}`);
  const { revenue, expense } = await sectionsOf(db, { from, to });
  return { revenue, expense, profit: revenue.total.minus(expense.total) };
}

export async function balanceSheet(db: Db, asOf: string) {
  assertDate(asOf);
  const { asset, liability, equity, revenue, expense } = await sectionsOf(db, { to: asOf });
  /** The profit that no year-end closing has moved to retained earnings yet. */
  const openProfit = revenue.total.minus(expense.total);
  const totalLiabilitiesAndEquity = liability.total.plus(equity.total).plus(openProfit);
  return {
    assets: asset, liabilities: liability, equity, openProfit, totalLiabilitiesAndEquity,
    difference: asset.total.minus(totalLiabilitiesAndEquity),
  };
}
