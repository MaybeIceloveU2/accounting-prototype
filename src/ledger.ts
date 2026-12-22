import type { Decimal } from "decimal.js";
import { asc, eq, lte, sql } from "drizzle-orm";
import type { NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { accounts, journalEntries, journalLines, periods } from "./db/schema.ts";
import { formatMoney, parseMoney } from "./money.ts";

/** A database or an open transaction, so a document and its entry can be saved together. */
export type Db = PgDatabase<NodePgQueryResultHKT>;

export type Line = { accountId: number } & (
  | { debit: Decimal; credit?: undefined }
  | { credit: Decimal; debit?: undefined }
);

type EntryRow = typeof journalEntries.$inferInsert;
type LineRow = { accountId: number; debit: string; credit: string };

const ZERO = parseMoney("0");

/** PostgreSQL also accepts forms such as 1/2/2026, whose meaning depends on its settings. */
export function assertDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`Invalid date, expected YYYY-MM-DD: ${value}`);
}

async function insertEntry(db: Db, entry: EntryRow, lines: LineRow[]): Promise<bigint> {
  assertDate(entry.entryDate);
  return db.transaction(async (tx) => {
    const [inserted] = await tx.insert(journalEntries).values(entry).returning({ id: journalEntries.id });
    const entryId = inserted!.id;
    await tx.insert(journalLines).values(lines.map((line, index) => ({ entryId, lineNo: index + 1, ...line })));
    return entryId;
  });
}

export async function postEntry(
  db: Db,
  { entryDate, description, lines }: { entryDate: string; description: string; lines: Line[] },
): Promise<bigint> {
  const debit = formatMoney(lines.reduce((sum, line) => sum.plus(line.debit ?? ZERO), ZERO));
  const credit = formatMoney(lines.reduce((sum, line) => sum.plus(line.credit ?? ZERO), ZERO));
  if (debit !== credit) throw new Error(`Entry is not balanced: debit ${debit}, credit ${credit}`);

  return insertEntry(
    db,
    { entryDate, description, total: debit },
    lines.map((line) => ({
      accountId: line.accountId,
      debit: formatMoney(line.debit ?? ZERO),
      credit: formatMoney(line.credit ?? ZERO),
    })),
  );
}

export async function reverseEntry(
  db: Db,
  id: bigint,
  { entryDate, description }: { entryDate: string; description: string },
): Promise<bigint> {
  assertDate(entryDate);
  const [original] = await db.select().from(journalEntries).where(eq(journalEntries.id, id));
  if (!original) throw new Error(`Entry ${id} does not exist`);
  if (entryDate < original.entryDate) {
    throw new Error(`Reversal date ${entryDate} is before the original entry of ${original.entryDate}`);
  }

  const lines = await db.select().from(journalLines).where(eq(journalLines.entryId, id)).orderBy(asc(journalLines.lineNo));
  return insertEntry(
    db,
    { entryDate, description, total: original.total, reversesEntryId: id },
    lines.map((line) => ({ accountId: line.accountId, debit: line.credit, credit: line.debit })),
  );
}

export async function closePeriod(db: Db, month: string): Promise<void> {
  assertDate(month);
  const closed = await db.update(periods).set({ closedAt: sql`now()` }).where(eq(periods.month, month)).returning();
  if (closed.length === 0) throw new Error(`Period ${month} does not exist`);
}

/** Net balance of every account with movement up to and including `asOf`, ordered by code. */
export async function trialBalance(db: Db, asOf: string) {
  assertDate(asOf);
  const net = sql`sum(${journalLines.debit}) - sum(${journalLines.credit})`;
  return db
    .select({
      code: accounts.code,
      name: accounts.name,
      debit: sql<string>`greatest(${net}, 0.00)`,
      credit: sql<string>`greatest(-(${net}), 0.00)`,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.entryId))
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(lte(journalEntries.entryDate, asOf))
    .groupBy(accounts.id)
    .orderBy(asc(accounts.code));
}
