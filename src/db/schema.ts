import { sql } from "drizzle-orm";
import { bigint, check, date, integer, numeric, pgEnum, pgTable, primaryKey, smallint, text, timestamp, type AnyPgColumn } from "drizzle-orm/pg-core";

// Rules that need triggers are in the custom migrations, drizzle/0002 and 0003.

export const accountType = pgEnum("account_type", ["asset", "liability", "equity", "revenue", "expense"]);

export const accounts = pgTable("accounts", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  code: text().notNull().unique(),
  name: text().notNull(),
  type: accountType().notNull(),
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
  total: numeric({ precision: 18, scale: 2 }).notNull(),
  reversesEntryId: bigint("reverses_entry_id", { mode: "bigint" }).unique().references((): AnyPgColumn => journalEntries.id),
  postedAt: timestamp("posted_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [check("journal_entries_total_positive", sql`${t.total} > 0 and ${t.total} <> 'NaN'`)]);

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
