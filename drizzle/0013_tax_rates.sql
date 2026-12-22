CREATE TYPE "public"."tax_kind" AS ENUM('vat', 'withholding');--> statement-breakpoint
CREATE TABLE "tax_rates" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "tax_rates_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"tax" "tax_kind" NOT NULL,
	"category" text NOT NULL,
	"rate" numeric(5, 2) NOT NULL,
	"valid_from" date NOT NULL,
	"valid_to" date,
	"source" text NOT NULL,
	CONSTRAINT "tax_rates_rate" CHECK ("tax_rates"."rate" > 0 and "tax_rates"."rate" <= 100),
	CONSTRAINT "tax_rates_dates" CHECK ("tax_rates"."valid_to" >= "tax_rates"."valid_from")
);
