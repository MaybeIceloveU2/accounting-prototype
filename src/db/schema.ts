import { sql } from "drizzle-orm";
import {
  bigint, boolean, check, date, foreignKey, index, integer, numeric, pgEnum, pgTable, primaryKey, smallint, text, timestamp,
  unique, uniqueIndex, type AnyPgColumn,
} from "drizzle-orm/pg-core";

// Rules that need triggers are in the custom migrations, drizzle/0002 to 0004, 0006, 0009, 0012, 0014 and 0015.

export const accountType = pgEnum("account_type", ["asset", "liability", "equity", "revenue", "expense"]);

export const controlRole = pgEnum("control_role", [
  "receivable", "payable", "output_vat", "input_vat", "withheld_by_customers", "withheld_from_vendors",
  "opening_balance", "retained_earnings",
]);

export const documentKind = pgEnum("document_kind", ["invoice", "credit_note", "expense", "receipt", "payment"]);

export const differenceCause = pgEnum("difference_cause", ["our_error", "their_error", "timing", "method"]);

export const taxKind = pgEnum("tax_kind", ["vat", "withholding"]);

export const accounts = pgTable("accounts", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  code: text().notNull().unique(),
  name: text().notNull(),
  type: accountType().notNull(),
  /** Set on the accounts that posting rules look up. */
  role: controlRole().unique(),
});

export const periods = pgTable("periods", {
  month: date({ mode: "string" }).primaryKey(),
  closedAt: timestamp("closed_at", { withTimezone: true }),
}, (t) => [check("periods_month_is_first_day", sql`extract(day from ${t.month}) = 1`)]);

/** Inserting an entry posts it. There are no drafts, and posted rows cannot change. */
export const journalEntries = pgTable("journal_entries", {
  id: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  entryDate: date("entry_date", { mode: "string" }).notNull(),
  periodMonth: date("period_month", { mode: "string" }).notNull()
    .generatedAlwaysAs(sql`date_trunc('month', entry_date::timestamp)::date`)
    .references(() => periods.month),
  description: text().notNull(),
  /** The number of a general journal entry. Entries of documents have none, because the document has it. */
  reference: text().unique(),
  total: numeric({ precision: 18, scale: 2 }).notNull(),
  reversesEntryId: bigint("reverses_entry_id", { mode: "bigint" }).unique().references((): AnyPgColumn => journalEntries.id),
  /** Moves the revenue and expenses of a year to retained earnings. The income statement leaves it out. */
  closing: boolean().notNull().default(false),
  postedAt: timestamp("posted_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("journal_entries_total_positive", sql`${t.total} > 0 and ${t.total} <> 'NaN'`),
  // Lets a document prove that its total equals the total of its entry.
  unique("journal_entries_id_total_unique").on(t.id, t.total),
  check("journal_entries_closing_date", sql`not ${t.closing} or (extract(month from ${t.entryDate}) = 12 and extract(day from ${t.entryDate}) = 31)`),
  uniqueIndex("journal_entries_closing_unique").on(t.entryDate).where(sql`closing`),
]);

export const journalLines = pgTable("journal_lines", {
  entryId: bigint("entry_id", { mode: "bigint" }).notNull().references(() => journalEntries.id),
  lineNo: smallint("line_no").notNull(),
  accountId: integer("account_id").notNull().references(() => accounts.id),
  debit: numeric({ precision: 18, scale: 2 }).notNull().default("0"),
  credit: numeric({ precision: 18, scale: 2 }).notNull().default("0"),
}, (t) => [
  primaryKey({ columns: [t.entryId, t.lineNo] }),
  check("journal_lines_one_side", sql`${t.debit} >= 0 and ${t.credit} >= 0 and (${t.debit} = 0) <> (${t.credit} = 0) and ${t.debit} <> 'NaN' and ${t.credit} <> 'NaN'`),
]);

export const partners = pgTable("partners", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  code: text().notNull().unique(),
  name: text().notNull(),
});

/** A source document and its journal entry. It is void once that entry has been reversed. */
export const documents = pgTable("documents", {
  id: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  kind: documentKind().notNull(),
  number: text().notNull(),
  /** The date on the paper. The accounting date is the entry date. */
  documentDate: date("document_date", { mode: "string" }).notNull(),
  partnerId: integer("partner_id").notNull().references(() => partners.id),
  accountId: integer("account_id").notNull().references(() => accounts.id),
  amount: numeric({ precision: 18, scale: 2 }).notNull(),
  vat: numeric({ precision: 18, scale: 2 }).notNull().default("0"),
  withheld: numeric({ precision: 18, scale: 2 }).notNull().default("0"),
  total: numeric({ precision: 18, scale: 2 }).notNull().generatedAlwaysAs(sql`amount + vat`),
  entryId: bigint("entry_id", { mode: "bigint" }).notNull().unique(),
}, (t) => [
  foreignKey({ name: "documents_entry_total_fk", columns: [t.entryId, t.total], foreignColumns: [journalEntries.id, journalEntries.total] }),
  // Vendors choose their own numbers, so expenses are checked per vendor by a trigger.
  uniqueIndex("documents_own_number_unique").on(t.kind, t.number).where(sql`kind <> 'expense'`),
  check("documents_amounts", sql`${t.amount} > 0 and ${t.amount} <> 'NaN' and ${t.vat} >= 0 and ${t.vat} <> 'NaN' and ${t.withheld} >= 0 and ${t.withheld} < ${t.amount}`),
  check("documents_vat_or_withheld", sql`case when ${t.kind} in ('receipt', 'payment') then ${t.vat} = 0 else ${t.withheld} = 0 end`),
]);

/** How much of an invoice or expense a receipt, payment or credit note settles. */
export const settlements = pgTable("settlements", {
  documentId: bigint("document_id", { mode: "bigint" }).notNull().references(() => documents.id),
  settlesId: bigint("settles_id", { mode: "bigint" }).notNull().references(() => documents.id),
  amount: numeric({ precision: 18, scale: 2 }).notNull(),
}, (t) => [
  primaryKey({ columns: [t.documentId, t.settlesId] }),
  index("settlements_settles_id_index").on(t.settlesId),
  check("settlements_amount_positive", sql`${t.amount} > 0 and ${t.amount} <> 'NaN'`),
]);

/**
 * Why a reconciliation found a difference, with one row for each account. Later rows replace earlier
 * ones. A cause only counts while the difference is still the same.
 */
export const reconciliationNotes = pgTable("reconciliation_notes", {
  id: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  /** The number of the document, or null for the part of an account that no document explains. */
  reference: text(),
  /** Not a foreign key, because the other program may use accounts that we do not have. */
  accountCode: text("account_code").notNull(),
  difference: numeric({ precision: 18, scale: 2 }).notNull(),
  cause: differenceCause().notNull(),
  note: text().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("reconciliation_notes_difference_not_zero", sql`${t.difference} <> 0 and ${t.difference} <> 'NaN'`),
  check("reconciliation_notes_note_not_blank", sql`${t.note} ~ '[^[:space:]]'`),
]);

/** Rates by law. Reports use them to check documents, and never to change an amount. */
export const taxRates = pgTable("tax_rates", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  tax: taxKind().notNull(),
  category: text().notNull(),
  /** In percent. */
  rate: numeric({ precision: 5, scale: 2 }).notNull(),
  validFrom: date("valid_from", { mode: "string" }).notNull(),
  /** The last day, or null while no end is known. */
  validTo: date("valid_to", { mode: "string" }),
  source: text().notNull(),
}, (t) => [
  check("tax_rates_rate", sql`${t.rate} > 0 and ${t.rate} <= 100`),
  check("tax_rates_dates", sql`${t.validTo} >= ${t.validFrom}`),
]);
