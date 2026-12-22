ALTER TABLE "journal_entries" ADD COLUMN "reference" text;--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_reference_unique" UNIQUE("reference");