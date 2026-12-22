import { TransactionRollbackError } from "drizzle-orm";
import type { Db } from "../ledger.ts";

/** Explains an error that the data caused. Anything else, such as a lost connection, is thrown again. */
export function explain(error: unknown, entryDate?: string): string {
  if (!(error instanceof Error)) throw error;
  if (error.cause === undefined && !("code" in error)) return error.message;
  const { code, constraint, message } = (error.cause ?? error) as { code?: string; constraint?: string; message: string };
  if (constraint === "journal_entries_period_month_periods_month_fk") return `There is no accounting period for ${entryDate}`;
  // Classes 22 and 23 are bad values and broken rules.
  if (code && /^2[23]/.test(code)) return message;
  throw error;
}

/**
 * Does the work, and undoes it again unless `commit` is set and nothing was added to `errors`.
 * Returns whether the work was kept.
 */
export async function allOrNothing(
  db: Db, commit: boolean, errors: readonly unknown[], work: (tx: Db) => Promise<void>,
): Promise<boolean> {
  try {
    await db.transaction(async (tx) => {
      await work(tx);
      if (!commit || errors.length > 0) tx.rollback();
    });
    return true;
  } catch (error) {
    if (error instanceof TransactionRollbackError) return false;
    throw error;
  }
}
