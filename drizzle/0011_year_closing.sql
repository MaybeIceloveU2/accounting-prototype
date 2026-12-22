ALTER TYPE "public"."control_role" ADD VALUE 'retained_earnings';--> statement-breakpoint
ALTER TABLE "journal_entries" ADD COLUMN "closing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "journal_entries_closing_unique" ON "journal_entries" USING btree ("entry_date") WHERE closing;--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_closing_date" CHECK (not "journal_entries"."closing" or (extract(month from "journal_entries"."entry_date") = 12 and extract(day from "journal_entries"."entry_date") = 31));