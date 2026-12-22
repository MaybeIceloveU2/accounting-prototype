import type { Decimal } from "decimal.js";
import { asc } from "drizzle-orm";
import { reconciliationNotes } from "../db/schema.ts";
import type { Db } from "../ledger.ts";
import { formatMoney } from "../money.ts";

export type Cause = (typeof reconciliationNotes.$inferSelect)["cause"];
type Line = { accountCode: string; difference: Decimal };

/** Records why a document differs, or an account when `reference` is null. */
export async function saveNote(
  db: Db, reference: string | null, lines: Line[], { cause, note }: { cause: Cause; note: string },
): Promise<void> {
  await db.insert(reconciliationNotes).values(
    lines.map((line) => ({ reference, accountCode: line.accountCode, difference: formatMoney(line.difference), cause, note })),
  );
}

export type FoundNote = {
  cause: Cause;
  note: string;
  /** False when a difference has changed since, so somebody has to look again. */
  current: boolean;
};

const keyOf = (reference: string | null, accountCode: string) => JSON.stringify([reference, accountCode]);

export async function loadNotes(db: Db) {
  const last = new Map<string, typeof reconciliationNotes.$inferSelect>();
  for (const row of await db.select().from(reconciliationNotes).orderBy(asc(reconciliationNotes.id))) {
    last.set(keyOf(row.reference, row.accountCode), row);
  }
  return {
    find(reference: string | null, lines: Line[]): FoundNote | undefined {
      const rows = lines.map((line) => last.get(keyOf(reference, line.accountCode)));
      const newest = rows.reduce((a, b) => (!a || (b && b.id > a.id) ? b : a), undefined);
      if (!newest) return undefined;
      const current = lines.every((line, index) => rows[index]?.difference === formatMoney(line.difference));
      return { cause: newest.cause, note: newest.note, current };
    },
  };
}
