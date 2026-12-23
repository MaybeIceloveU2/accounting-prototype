import { desc, max } from "drizzle-orm";
import { notFound } from "next/navigation";
import { journalEntries, periods } from "../db/schema.ts";
import type { Db } from "../ledger.ts";

export type Query = Promise<Record<string, string | string[] | undefined>>;

/** The open and closed months of the ledger as YYYY-MM, newest first, and the last one with entries. */
export async function loadMonths(db: Db): Promise<{ months: string[]; latest: string | undefined }> {
  const rows = await db.select({ month: periods.month }).from(periods).orderBy(desc(periods.month));
  const [last] = await db.select({ month: max(journalEntries.periodMonth) }).from(journalEntries);
  const months = rows.map(({ month }) => month.slice(0, 7));
  return { months, latest: last?.month?.slice(0, 7) ?? months.at(-1) };
}

/** The month in the address, which must be one of the ledger, or the last one with entries. */
export function chooseMonth({ months, latest }: Awaited<ReturnType<typeof loadMonths>>, asked: string | string[] | undefined) {
  if (asked === undefined) return latest;
  return months.find((month) => month === asked) ?? notFound();
}
