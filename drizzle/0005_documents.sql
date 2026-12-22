CREATE TYPE "public"."control_role" AS ENUM('receivable', 'payable', 'output_vat', 'input_vat', 'withheld_by_customers', 'withheld_from_vendors');--> statement-breakpoint
CREATE TYPE "public"."document_kind" AS ENUM('invoice', 'credit_note', 'expense', 'receipt', 'payment');--> statement-breakpoint
CREATE TABLE "documents" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "documents_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"kind" "document_kind" NOT NULL,
	"number" text NOT NULL,
	"document_date" date NOT NULL,
	"partner_id" integer NOT NULL,
	"account_id" integer NOT NULL,
	"amount" numeric(18, 2) NOT NULL,
	"vat" numeric(18, 2) DEFAULT '0' NOT NULL,
	"withheld" numeric(18, 2) DEFAULT '0' NOT NULL,
	"total" numeric(18, 2) GENERATED ALWAYS AS (amount + vat) STORED NOT NULL,
	"entry_id" bigint NOT NULL,
	CONSTRAINT "documents_entry_id_unique" UNIQUE("entry_id"),
	CONSTRAINT "documents_amounts" CHECK ("documents"."amount" > 0 and "documents"."amount" <> 'NaN' and "documents"."vat" >= 0 and "documents"."vat" <> 'NaN' and "documents"."withheld" >= 0 and "documents"."withheld" < "documents"."amount"),
	CONSTRAINT "documents_vat_or_withheld" CHECK (case when "documents"."kind" in ('receipt', 'payment') then "documents"."vat" = 0 else "documents"."withheld" = 0 end)
);
--> statement-breakpoint
CREATE TABLE "partners" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "partners_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"code" text NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "partners_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "settlements" (
	"document_id" bigint NOT NULL,
	"settles_id" bigint NOT NULL,
	"amount" numeric(18, 2) NOT NULL,
	CONSTRAINT "settlements_document_id_settles_id_pk" PRIMARY KEY("document_id","settles_id"),
	CONSTRAINT "settlements_amount_positive" CHECK ("settlements"."amount" > 0 and "settlements"."amount" <> 'NaN')
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "role" "control_role";--> statement-breakpoint
-- Moved up by hand: documents_entry_total_fk needs this constraint.
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_id_total_unique" UNIQUE("id","total");--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_entry_total_fk" FOREIGN KEY ("entry_id","total") REFERENCES "public"."journal_entries"("id","total") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_settles_id_documents_id_fk" FOREIGN KEY ("settles_id") REFERENCES "public"."documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "documents_own_number_unique" ON "documents" USING btree ("kind","number") WHERE kind <> 'expense';--> statement-breakpoint
CREATE INDEX "settlements_settles_id_index" ON "settlements" USING btree ("settles_id");--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_role_unique" UNIQUE("role");
