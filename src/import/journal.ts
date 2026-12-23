import type { Decimal } from "decimal.js";
import { asc, eq, sql } from "drizzle-orm";
import { accounts, journalEntries, journalLines } from "../db/schema.ts";
import { postEntry, type Db } from "../ledger.ts";
import { formatMoney } from "../money.ts";
import type { ControlRole } from "../posting.ts";
import { parseDate, parseNet, parseTable, requireValue, type ImportError, type Row } from "./parse.ts";
import { allOrNothing, explain } from "./run.ts";

export const JOURNAL_COLUMNS = {
  required: ["reference", "date", "description", "account_code", "debit", "credit"], optional: [],
} as const;
type JournalRow = Row<(typeof JOURNAL_COLUMNS)["required"][number]>;

/** `net` is the debit minus the credit, and is never zero. */
type JournalLine = { line: number; accountCode: string; net: Decimal };
type JournalEntry = { line: number; reference: string; entryDate: string; description: string; lines: JournalLine[] };

/** The columns that must agree on every row of one entry. */
const SHARED_COLUMNS = ["date", "description"] as const;

/** The amounts still owed are worked out from documents, so these accounts may only move with them. */
const DOCUMENT_ROLES: readonly (ControlRole | null)[] = ["receivable", "payable", "opening_balance"];

function parseRow({ line, values }: JournalRow): JournalEntry {
  const net = parseNet(values);
  if (net.isZero()) throw new Error("The amount is zero");
  return {
    line,
    reference: values.reference,
    entryDate: parseDate(requireValue(values, "date")),
    description: requireValue(values, "description"),
    lines: [{ line, accountCode: requireValue(values, "account_code"), net }],
  };
}

/** Rows with the same reference are one entry. One bad row drops its whole entry. */
function parseJournal(bytes: Uint8Array): { entries: JournalEntry[]; errors: ImportError[] } {
  const { rows, errors } = parseTable(bytes, JOURNAL_COLUMNS);
  // A row that is misaligned or has no reference could belong to any of the entries.
  const misaligned = errors.length > 0;
  const nameless = rows.filter(({ values }) => !values.reference);
  if (misaligned || nameless.length > 0) {
    errors.push(...nameless.map(({ line }) => ({ line, message: "Missing reference" })));
    return { entries: [], errors };
  }

  const found = new Map<string, { entry: JournalEntry; first: JournalRow }>();
  const broken = new Set<string>();
  for (const row of rows) {
    const { reference } = row.values;
    try {
      const entry = parseRow(row);
      const earlier = found.get(reference);
      if (!earlier) {
        found.set(reference, { entry, first: row });
        continue;
      }
      const different = SHARED_COLUMNS.filter((column) => row.values[column] !== earlier.first.values[column]);
      if (different.length > 0) {
        throw new Error(`${reference} differs from line ${earlier.first.line}: ${different.join(", ")}`);
      }
      earlier.entry.lines.push(...entry.lines);
    } catch (error) {
      broken.add(reference);
      errors.push({ line: row.line, message: (error as Error).message });
    }
  }
  return { entries: [...found.values()].map(({ entry }) => entry).filter(({ reference }) => !broken.has(reference)), errors };
}

const describeLines = (lines: { accountId: number; net: string }[]) =>
  lines.map(({ accountId, net }) => `${accountId} ${net}`).sort().join("\n");

/** Returns false when the same entry was saved before. */
async function saveEntry(
  db: Db, { reference, entryDate, description }: JournalEntry, lines: { accountId: number; net: Decimal }[],
): Promise<boolean> {
  const [saved] = await db
    .select({ entry: journalEntries, isReversed: sql<boolean>`is_reversed(${journalEntries.id})` })
    .from(journalEntries).where(eq(journalEntries.reference, reference));
  if (!saved) {
    await postEntry(db, {
      reference, entryDate, description,
      lines: lines.map(({ accountId, net }) => (net.isPositive() ? { accountId, debit: net } : { accountId, credit: net.negated() })),
    });
    return true;
  }

  if (saved.isReversed) throw new Error(`${reference} was reversed`);
  const savedLines = await db
    .select({ accountId: journalLines.accountId, net: sql<string>`${journalLines.debit} - ${journalLines.credit}` })
    .from(journalLines).where(eq(journalLines.entryId, saved.entry.id)).orderBy(asc(journalLines.lineNo));
  const same = {
    date: saved.entry.entryDate === entryDate,
    description: saved.entry.description === description,
    lines: describeLines(savedLines) === describeLines(lines.map(({ accountId, net }) => ({ accountId, net: formatMoney(net) }))),
  };
  const different = Object.entries(same).filter(([, isSame]) => !isSame).map(([column]) => column);
  if (different.length > 0) throw new Error(`${reference} is already saved with another ${different.join(", ")}`);
  return false;
}

/** Imports entries that have no document, such as salaries, depreciation and tax payments. */
export async function importJournal(db: Db, bytes: Uint8Array, { commit }: { commit: boolean }) {
  const { entries, errors } = parseJournal(bytes);
  const result = { saved: 0, skipped: 0, errors };

  const committed = await allOrNothing(db, commit, errors, async (tx) => {
    const chart = new Map((await tx.select().from(accounts)).map((account) => [account.code, account]));
    for (const entry of entries) {
      const lines: { accountId: number; net: Decimal }[] = [];
      for (const { line, accountCode, net } of entry.lines) {
        const account = chart.get(accountCode);
        if (!account) errors.push({ line, message: `There is no account ${accountCode}` });
        else if (DOCUMENT_ROLES.includes(account.role)) {
          errors.push({ line, message: `Account ${accountCode} only moves with documents` });
        } else lines.push({ accountId: account.id, net });
      }
      if (lines.length < entry.lines.length) continue;

      try {
        const isNew = await tx.transaction((savepoint) => saveEntry(savepoint, entry, lines));
        if (isNew) result.saved += 1;
        else result.skipped += 1;
      } catch (error) {
        errors.push({ line: entry.line, message: explain(error, entry.entryDate) });
      }
    }
    errors.sort((a, b) => a.line - b.line);
  });
  return { committed, ...result };
}
