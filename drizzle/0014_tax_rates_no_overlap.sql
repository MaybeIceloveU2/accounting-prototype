-- One category has at most one rate on any day. The extension lets the index compare the tax and
-- the category with "=", next to the date range.
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
ALTER TABLE tax_rates ADD CONSTRAINT tax_rates_no_overlap
  EXCLUDE USING gist (tax WITH =, category WITH =, daterange(valid_from, valid_to, '[]') WITH &&);
