import { and, desc, eq, sql, TransactionRollbackError } from "drizzle-orm";
import { accounts, documents, journalEntries, partners, settlements } from "../db/schema";
import { saveDocument } from "../documents";
import type { Db } from "../ledger";
import { formatMoney } from "../money";
import type { DocumentKind } from "../posting";
import { parseDocuments, type ImportDocument, type ImportError } from "./parse";

export type ImportResult = {
  committed: boolean;
  saved: number;
  /** Documents that were already saved with the same content. */
  skipped: number;
  newPartners: string[];
  errors: ImportError[];
};

type Partner = { id: number; name: string };
type Known = { accounts: Map<string, number>; partners: Map<string, Partner> };

/** Documents with this number, live ones first. Only expenses need the vendor to tell them apart. */
function findSaved(db: Db, kind: DocumentKind, number: string, partnerId: number | undefined) {
  if (kind === "expense" && partnerId === undefined) return [];
  const isVoid = sql<boolean>`is_reversed(${documents.entryId})`;
  return db
    .select({ document: documents, entryDate: journalEntries.entryDate, isVoid })
    .from(documents)
    .innerJoin(journalEntries, eq(journalEntries.id, documents.entryId))
    .where(and(
      eq(documents.kind, kind),
      eq(documents.number, number),
      kind === "expense" ? eq(documents.partnerId, partnerId!) : undefined,
    ))
    .orderBy(isVoid, desc(documents.id));
}

const describeSettles = (settles: { number: string; amount: string }[]) =>
  settles.map(({ number, amount }) => `${number} ${amount}`).sort().join("\n");

/** The columns in which a saved document differs from the file. */
async function differences(
  db: Db, { document: saved, entryDate }: Awaited<ReturnType<typeof findSaved>>[number],
  document: ImportDocument, partnerId: number | undefined, accountId: number,
) {
  const savedSettles = await db
    .select({ number: documents.number, amount: settlements.amount })
    .from(settlements)
    .innerJoin(documents, eq(documents.id, settlements.settlesId))
    .where(eq(settlements.documentId, saved.id));
  const settles = document.settles.map(({ number, amount }) => ({ number, amount: formatMoney(amount) }));

  const same = {
    date: saved.documentDate === document.documentDate,
    entry_date: entryDate === document.entryDate,
    partner_code: saved.partnerId === partnerId,
    account_code: saved.accountId === accountId,
    amount: saved.amount === formatMoney(document.amount),
    vat: saved.vat === formatMoney(document.vat),
    withheld: saved.withheld === formatMoney(document.withheld),
    settles: describeSettles(savedSettles) === describeSettles(settles),
  };
  return Object.entries(same).filter(([, isSame]) => !isSame).map(([column]) => column);
}

/** Returns the partner when it is new, and "skipped" when the document was already saved. */
async function importDocument(db: Db, document: ImportDocument, known: Known): Promise<Partner | "skipped" | undefined> {
  const { kind, number, partnerCode, partnerName } = document;
  const accountId = known.accounts.get(document.accountCode);
  if (accountId === undefined) throw new Error(`There is no account ${document.accountCode}`);
  const partner = known.partners.get(partnerCode);
  if (partner && partner.name !== partnerName) {
    throw new Error(`Partner ${partnerCode} is already saved as ${partner.name}`);
  }

  const [saved] = await findSaved(db, kind, number, partner?.id);
  if (saved?.isVoid) throw new Error(`${kind} ${number} was voided`);
  if (saved) {
    const columns = await differences(db, saved, document, partner?.id, accountId);
    if (columns.length > 0) throw new Error(`${kind} ${number} is already saved with another ${columns.join(", ")}`);
    return "skipped";
  }

  const newPartner = partner
    ? undefined
    : (await db.insert(partners).values({ code: partnerCode, name: partnerName }).returning())[0]!;
  const partnerId = (partner ?? newPartner)!.id;

  const settles = [];
  for (const { number: target, amount } of document.settles) {
    const targetKind = kind === "payment" ? "expense" : "invoice";
    const [found] = await findSaved(db, targetKind, target, partnerId);
    if (!found) throw new Error(`There is no ${targetKind} ${target} to settle`);
    settles.push({ documentId: found.document.id, amount });
  }
  const { documentDate, entryDate, amount, vat, withheld } = document;
  await saveDocument(db, { kind, number, documentDate, entryDate, partnerId, accountId, amount, vat, withheld, settles });
  // Rules that wait for the commit must fail here, on the row that broke them.
  await db.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
  await db.execute(sql`SET CONSTRAINTS ALL DEFERRED`);
  return newPartner;
}

/** Explains an error that the data caused. Anything else, such as a lost connection, is thrown again. */
function explain(error: unknown, { entryDate }: ImportDocument): string {
  if (!(error instanceof Error)) throw error;
  if (error.cause === undefined && !("code" in error)) return error.message;
  const { code, constraint, message } = (error.cause ?? error) as { code?: string; constraint?: string; message: string };
  if (constraint === "journal_entries_period_month_periods_month_fk") return `There is no accounting period for ${entryDate}`;
  // Classes 22 and 23 are bad values and broken rules.
  if (code && /^2[23]/.test(code)) return message;
  throw error;
}

/**
 * Imports a file completely or not at all. Without `commit` it does the same work and undoes it, so a
 * preview finds every problem that the real import would.
 */
export async function importDocuments(db: Db, bytes: Uint8Array, { commit }: { commit: boolean }): Promise<ImportResult> {
  const parsed = parseDocuments(bytes);
  const result: ImportResult = { committed: false, saved: 0, skipped: 0, newPartners: [], errors: parsed.errors };
  // Invoices and expenses first, because the other documents settle them.
  const ordered = [
    ...parsed.documents.filter((document) => document.settles.length === 0),
    ...parsed.documents.filter((document) => document.settles.length > 0),
  ];

  try {
    await db.transaction(async (tx) => {
      const known: Known = {
        accounts: new Map((await tx.select().from(accounts)).map(({ code, id }) => [code, id])),
        partners: new Map((await tx.select().from(partners)).map((partner) => [partner.code, partner])),
      };
      for (const document of ordered) {
        try {
          const outcome = await tx.transaction((savepoint) => importDocument(savepoint, document, known));
          if (outcome === "skipped") {
            result.skipped += 1;
            continue;
          }
          result.saved += 1;
          if (outcome) {
            known.partners.set(document.partnerCode, outcome);
            result.newPartners.push(document.partnerCode);
          }
        } catch (error) {
          result.errors.push({ line: document.line, message: explain(error, document) });
        }
      }
      if (!commit || result.errors.length > 0) tx.rollback();
    });
    result.committed = true;
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) throw error;
  }
  result.errors.sort((a, b) => a.line - b.line);
  return result;
}
