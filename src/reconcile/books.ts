import type { Decimal } from "decimal.js";
import { sql } from "drizzle-orm";
import { parseAmount, parseDate, parseTable, requireValue, type ImportError } from "../import/parse.ts";
import type { Db } from "../ledger.ts";
import { parseMoney } from "../money.ts";
import type { BookLine } from "./compare.ts";

/** The last day of a month, written as YYYY-MM in the Buddhist or the common era. */
export function lastDayOf(month: string): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error(`Invalid month: ${month}`);
  const [year, number] = parseDate(`${month}-01`).split("-").map(Number);
  return new Date(Date.UTC(year!, number!, 0)).toISOString().slice(0, 10);
}

/** The debit minus the credit. Some programs print 0.00 on the side that is not used. */
function parseNet({ debit, credit }: { debit: string; credit: string }): Decimal {
  if (!debit && !credit) throw new Error("Enter a debit or a credit");
  const [debited, credited] = [parseAmount(debit || "0"), parseAmount(credit || "0")];
  if (!debited.isZero() && !credited.isZero()) throw new Error("Enter a debit or a credit, not both");
  return debited.minus(credited);
}

export function parseTrialBalance(bytes: Uint8Array): { balances: Map<string, Decimal>; errors: ImportError[] } {
  const { rows, errors } = parseTable(bytes, { required: ["account_code", "debit", "credit"], optional: [] });
  const balances = new Map<string, Decimal>();
  const seen = new Map<string, number>();
  for (const { line, values } of rows) {
    try {
      const code = requireValue(values, "account_code");
      const net = parseNet(values);
      if (seen.has(code)) throw new Error(`Account ${code} is already on line ${seen.get(code)}`);
      seen.set(code, line);
      balances.set(code, net);
    } catch (error) {
      errors.push({ line, message: (error as Error).message });
    }
  }
  return { balances, errors: errors.sort((a, b) => a.line - b.line) };
}

/** Reads the ledger of the other program, from the first day after the opening balances. */
export function parseLedger(bytes: Uint8Array, openingDate: string | undefined): { lines: BookLine[]; errors: ImportError[] } {
  const { rows, errors } = parseTable(bytes, {
    required: ["date", "reference", "account_code", "debit", "credit"], optional: [],
  });
  const lines: BookLine[] = [];
  for (const { line, values } of rows) {
    try {
      const date = parseDate(requireValue(values, "date"));
      if (openingDate && date <= openingDate) throw new Error(`The date is not after the opening date ${openingDate}`);
      lines.push({
        date, reference: requireValue(values, "reference"), accountCode: requireValue(values, "account_code"), net: parseNet(values),
      });
    } catch (error) {
      errors.push({ line, message: (error as Error).message });
    }
  }
  return { lines, errors: errors.sort((a, b) => a.line - b.line) };
}

export type OurBooks = {
  opening: Map<string, Decimal>;
  openingDate: string | undefined;
  lines: BookLine[];
  /** Numbers that several documents use. Their amounts are compared together. */
  sharedNumbers: string[];
};

/**
 * Our whole ledger. A reversal has the reference of the entry it started from, so a voided document
 * adds up to zero. The opening entries are the first ones on the clearing account.
 */
export async function loadOurBooks(db: Db): Promise<OurBooks> {
  const { rows } = await db.execute<{ date: string; reference: string; code: string; net: string; opening: boolean }>(sql`
    WITH RECURSIVE chain AS (
      SELECT id, id AS first_id FROM journal_entries WHERE reverses_entry_id IS NULL
      UNION ALL
      SELECT e.id, chain.first_id FROM journal_entries e JOIN chain ON e.reverses_entry_id = chain.id
    ), clearing AS (
      SELECT e.id, e.entry_date FROM journal_entries e
      JOIN journal_lines l ON l.entry_id = e.id JOIN accounts a ON a.id = l.account_id
      WHERE a.role = 'opening_balance' AND e.reverses_entry_id IS NULL
    )
    SELECT e.entry_date::text AS date, coalesce(d.number, 'entry #' || chain.first_id) AS reference, a.code,
      (l.debit - l.credit)::text AS net,
      e.id IN (SELECT id FROM clearing WHERE entry_date = (SELECT min(entry_date) FROM clearing)) AS opening
    FROM journal_lines l
    JOIN journal_entries e ON e.id = l.entry_id
    JOIN chain ON chain.id = e.id
    JOIN accounts a ON a.id = l.account_id
    LEFT JOIN documents d ON d.entry_id = chain.first_id
    ORDER BY e.entry_date, e.id, l.line_no`);
  const shared = await db.execute<{ number: string }>(sql`
    SELECT number FROM documents GROUP BY number HAVING count(DISTINCT (kind, partner_id)) > 1 ORDER BY number`);

  const books: OurBooks = {
    opening: new Map(), openingDate: undefined, lines: [], sharedNumbers: shared.rows.map((row) => row.number),
  };
  for (const { date, reference, code, net, opening } of rows) {
    const amount = parseMoney(net);
    if (opening) {
      books.openingDate = date;
      books.opening.set(code, books.opening.get(code)?.plus(amount) ?? amount);
    } else {
      books.lines.push({ date, reference, accountCode: code, net: amount });
    }
  }
  return books;
}
