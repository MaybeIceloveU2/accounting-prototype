-- The app and its commands use this role. It owns nothing, so it cannot switch off the triggers that
-- protect the ledger. Roles belong to the whole server, so another database may have added it already.
-- `npm run db:migrate` sets the password, and new tables need their own grants.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'accounting_app') THEN
    CREATE ROLE accounting_app NOLOGIN;
  END IF;
END $$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO accounting_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON accounts, periods, journal_entries, journal_lines, partners, documents, settlements,
  reconciliation_notes, tax_rates TO accounting_app;
--> statement-breakpoint
-- An import of rates replaces them all.
GRANT DELETE ON tax_rates TO accounting_app;
--> statement-breakpoint
GRANT UPDATE (closed_at) ON periods TO accounting_app;
--> statement-breakpoint
-- Locking a row needs the right to update some column. An identity column is the safest choice,
-- because no value can be written to it.
GRANT UPDATE (id) ON partners, documents TO accounting_app;
--> statement-breakpoint
-- The import of opening balances locks the table.
GRANT MAINTAIN ON journal_entries TO accounting_app;
