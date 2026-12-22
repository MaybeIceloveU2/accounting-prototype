import type { Decimal } from "decimal.js";
import { eq, sql } from "drizzle-orm";
import { accounts, accountType, controlRole, journalEntries } from "../db/schema.ts";
import { postEntry, type Db, type Line } from "../ledger.ts";
import { formatMoney, parseMoney } from "../money.ts";
import type { ControlRole } from "../posting.ts";
import { saveDocuments } from "./documents.ts";
import {
  parseAmount, parseDate, parseDocuments, parseTable, requireValue, type ImportDocument, type ImportError,
} from "./parse.ts";
import { allOrNothing, explain } from "./run.ts";

type Account = typeof accounts.$inferSelect;

function oneOf<Value extends string>(values: readonly Value[], column: string, value: string): Value {
  const found = values.find((candidate) => candidate === value);
  if (!found) throw new Error(`Unknown ${column}: ${value}`);
  return found;
}

/** Adds accounts. Ones that exist are skipped when they are the same, and are errors otherwise. */
export async function importAccounts(db: Db, bytes: Uint8Array, { commit }: { commit: boolean }) {
  const { rows, errors } = parseTable(bytes, { required: ["code", "name", "type"], optional: ["role"] });
  const result = { saved: 0, skipped: 0, errors };

  const committed = await allOrNothing(db, commit, errors, async (tx) => {
    for (const { line, values } of rows) {
      try {
        const account = {
          code: requireValue(values, "code"),
          name: requireValue(values, "name"),
          type: oneOf(accountType.enumValues, "type", values.type),
          role: values.role ? oneOf(controlRole.enumValues, "role", values.role) : null,
        };
        const [saved] = await tx.select().from(accounts).where(eq(accounts.code, account.code));
        if (saved) {
          const different = (["name", "type", "role"] as const).filter((column) => saved[column] !== account[column]);
          if (different.length > 0) {
            throw new Error(`Account ${account.code} is already saved with another ${different.join(", ")}`);
          }
          result.skipped += 1;
          continue;
        }
        await tx.transaction((savepoint) => savepoint.insert(accounts).values(account));
        result.saved += 1;
      } catch (error) {
        errors.push({ line, message: explain(error) });
      }
    }
    errors.sort((a, b) => a.line - b.line);
  });
  return { committed, ...result };
}

/** Months that exist are left alone, because a closed one cannot change. */
const openMonths = (db: Db, first: string, count: number) =>
  db.execute(sql`
    INSERT INTO periods (month)
    SELECT added::date FROM generate_series(${first}::timestamp, ${first}::timestamp + ${count - 1} * interval '1 month', '1 month') added
    WHERE NOT EXISTS (SELECT FROM periods WHERE month = added::date)`);

/** Opens the twelve months of a year, written in the Buddhist or the common era. */
export async function openYear(db: Db, year: string): Promise<void> {
  if (!/^\d{4}$/.test(year)) throw new Error(`Invalid year: ${year}`);
  await openMonths(db, parseDate(`${year}-01-01`), 12);
}

export type OpeningError = ImportError & { file: "balances" | "documents" };

const ZERO = parseMoney("0");

function parseBalances(bytes: Uint8Array, byCode: Map<string, Account>, clearing: Account) {
  const { rows, errors } = parseTable(bytes, { required: ["account_code", "debit", "credit"], optional: [] });
  const seen = new Map<string, number>();
  const lines: Line[] = [];
  /** What the open invoices and expenses must add up to. */
  const expected = { receivable: ZERO, payable: ZERO };

  for (const { line, values } of rows) {
    try {
      const account = byCode.get(requireValue(values, "account_code"));
      if (!account) throw new Error(`There is no account ${values.account_code}`);
      if (account === clearing) throw new Error(`Account ${account.code} is filled in by the import`);
      if (Boolean(values.debit) === Boolean(values.credit)) throw new Error("Enter a debit or a credit");
      const amount = parseAmount(values.debit || values.credit);
      if (seen.has(account.code)) throw new Error(`Account ${account.code} is already on line ${seen.get(account.code)}`);
      seen.set(account.code, line);

      // The open documents fill these two accounts, so their balance waits in the clearing account.
      const waits = account.role === "receivable" || account.role === "payable";
      if (account.role === "receivable") expected.receivable = values.debit ? amount : amount.negated();
      if (account.role === "payable") expected.payable = values.credit ? amount : amount.negated();
      const accountId = waits ? clearing.id : account.id;
      if (!amount.isZero()) lines.push(values.debit ? { accountId, debit: amount } : { accountId, credit: amount });
    } catch (error) {
      errors.push({ line, message: explain(error) });
    }
  }
  return { lines, expected, errors: errors.sort((a, b) => a.line - b.line) };
}

function openingProblem({ kind, documentDate, entryDate, accountCode, vat }: ImportDocument, date: string, clearing: Account) {
  if (kind !== "invoice" && kind !== "expense") return "Only invoices and expenses can be open";
  if (documentDate > date) return "The date is after the opening date";
  if (entryDate !== documentDate) return "Leave entry_date empty, because the opening date is used";
  if (accountCode !== clearing.code) return `An open document must use account ${clearing.code}`;
  if (!vat.isZero()) return "Enter the open amount including VAT, and leave vat empty";
  return undefined;
}

/**
 * Starts the ledger with the balances of `date`. The receivable and payable balances go through the
 * clearing account, which the open documents then empty, so old invoices can be settled later.
 */
export async function importOpening(
  db: Db, { date, balances, documents }: { date: string; balances: Uint8Array; documents: Uint8Array },
  { commit }: { commit: boolean },
) {
  const errors: OpeningError[] = [];
  const result = { saved: 0, skipped: 0, newPartners: [] as string[], errors: [] as ImportError[] };

  const committed = await allOrNothing(db, commit, errors, async (tx) => {
    // Nobody may post between this check and the commit.
    await tx.execute(sql`LOCK TABLE journal_entries IN SHARE ROW EXCLUSIVE MODE`);
    if ((await tx.$count(journalEntries)) > 0) throw new Error("Opening balances must be the first entries");

    const chart = await tx.select().from(accounts);
    const withRole = (role: ControlRole) => {
      const account = chart.find((candidate) => candidate.role === role);
      if (!account) throw new Error(`No account has the role ${role}`);
      return account;
    };
    const clearing = withRole("opening_balance");
    await openMonths(tx, `${date.slice(0, 7)}-01`, 1);

    const opening = parseBalances(balances, new Map(chart.map((account) => [account.code, account])), clearing);
    if (opening.errors.length === 0) {
      try {
        await tx.transaction((savepoint) => postEntry(savepoint, { entryDate: date, description: "opening balances", lines: opening.lines }));
      } catch (error) {
        opening.errors.push({ line: 1, message: explain(error, date) });
      }
    }

    const parsed = parseDocuments(documents);
    result.errors = parsed.errors;
    const valid: ImportDocument[] = [];
    for (const document of parsed.documents) {
      const message = openingProblem(document, date, clearing);
      if (message) result.errors.push({ line: document.line, message });
      else valid.push({ ...document, entryDate: date });
    }
    await saveDocuments(tx, valid, result);

    if (opening.errors.length === 0 && result.errors.length === 0) {
      const total = (kind: string) =>
        valid.reduce((sum: Decimal, document) => (document.kind === kind ? sum.plus(document.amount) : sum), ZERO);
      for (const [kind, role] of [["invoice", "receivable"], ["expense", "payable"]] as const) {
        const [sum, balance] = [formatMoney(total(kind)), formatMoney(opening.expected[role])];
        if (sum === balance) continue;
        const { code } = withRole(role);
        result.errors.push({ line: 1, message: `The ${kind}s add up to ${sum}, but account ${code} has ${balance}` });
      }
    }
    errors.push(
      ...opening.errors.map((error) => ({ file: "balances" as const, ...error })),
      ...result.errors.map((error) => ({ file: "documents" as const, ...error })),
    );
  });
  return { committed, saved: result.saved, newPartners: result.newPartners, errors };
}
