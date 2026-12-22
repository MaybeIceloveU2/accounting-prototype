import type { Decimal } from "decimal.js";
import { eq, isNotNull, sql } from "drizzle-orm";
import { accounts, documents, settlements } from "./db/schema.ts";
import { assertDate, postEntry, reverseEntry, type Db } from "./ledger.ts";
import { formatMoney, parseMoney } from "./money.ts";
import { postingLines, type Controls, type DocumentKind } from "./posting.ts";

export type NewDocument = {
  kind: DocumentKind;
  number: string;
  documentDate: string;
  /** The accounting date, when it differs from the date on the paper. */
  entryDate?: string;
  partnerId: number;
  accountId: number;
  amount: Decimal;
  vat?: Decimal;
  withheld?: Decimal;
  /** The invoices or expenses that a receipt, payment or credit note settles. */
  settles?: { documentId: bigint; amount: Decimal }[];
};

const ZERO = parseMoney("0");

async function loadControls(db: Db): Promise<Controls> {
  const rows = await db.select({ role: accounts.role, id: accounts.id }).from(accounts).where(isNotNull(accounts.role));
  return Object.fromEntries(rows.map((row) => [row.role, row.id]));
}

/** Saves the document, its journal entry and its settlements together, or nothing at all. */
export async function saveDocument(
  db: Db,
  { settles = [], entryDate, vat = ZERO, withheld = ZERO, ...document }: NewDocument,
): Promise<bigint> {
  assertDate(document.documentDate);
  return db.transaction(async (tx) => {
    const entryId = await postEntry(tx, {
      entryDate: entryDate ?? document.documentDate,
      description: `${document.kind} ${document.number}`,
      lines: postingLines({ ...document, vat, withheld }, await loadControls(tx)),
    });
    const [saved] = await tx
      .insert(documents)
      .values({
        ...document,
        amount: formatMoney(document.amount),
        vat: formatMoney(vat),
        withheld: formatMoney(withheld),
        entryId,
      })
      .returning({ id: documents.id });
    const documentId = saved!.id;

    // One order for everyone, so two receipts for the same invoices cannot lock each other out.
    const ordered = settles.toSorted((a, b) => (a.documentId < b.documentId ? -1 : 1));
    for (const { documentId: settlesId, amount } of ordered) {
      await tx.insert(settlements).values({ documentId, settlesId, amount: formatMoney(amount) });
    }
    return documentId;
  });
}

export async function voidDocument(
  db: Db,
  id: bigint,
  reversal: { entryDate: string; description: string },
): Promise<void> {
  const [document] = await db.select({ entryId: documents.entryId }).from(documents).where(eq(documents.id, id));
  if (!document) throw new Error(`Document ${id} does not exist`);
  await reverseEntry(db, document.entryId, reversal);
}

export type Outstanding = { id: bigint; kind: DocumentKind; number: string; partner: string; amount: string };

/**
 * Invoices and expenses that are not fully settled on `asOf`, by accounting date.
 * Voiding counts from the date of the reversal, so the total always equals the ledger.
 */
export async function outstanding(db: Db, asOf: string): Promise<Outstanding[]> {
  assertDate(asOf);
  const { rows } = await db.execute<Omit<Outstanding, "id"> & { id: string }>(sql`
    WITH effect AS (
      SELECT d.*, e.entry_date,
        (e.entry_date <= ${asOf})::int - coalesce((r.entry_date <= ${asOf})::int, 0) AS counts
      FROM documents d
      JOIN journal_entries e ON e.id = d.entry_id
      LEFT JOIN journal_entries r ON r.reverses_entry_id = e.id
    ), settled AS (
      SELECT s.settles_id, sum(s.amount * effect.counts) AS amount
      FROM settlements s JOIN effect ON effect.id = s.document_id
      GROUP BY s.settles_id
    ), balances AS (
      SELECT effect.id, effect.kind, effect.number, effect.partner_id, effect.entry_date,
        effect.total * effect.counts - coalesce(settled.amount, 0) AS amount
      FROM effect LEFT JOIN settled ON settled.settles_id = effect.id
      WHERE effect.kind IN ('invoice', 'expense')
    )
    SELECT b.id, b.kind, b.number, p.name AS partner, b.amount
    FROM balances b JOIN partners p ON p.id = b.partner_id
    WHERE b.amount <> 0
    ORDER BY b.entry_date, b.id`);
  return rows.map((row) => ({ ...row, id: BigInt(row.id) }));
}
