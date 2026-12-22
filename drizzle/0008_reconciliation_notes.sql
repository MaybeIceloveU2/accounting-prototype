CREATE TYPE "public"."difference_cause" AS ENUM('our_error', 'their_error', 'timing', 'method');--> statement-breakpoint
CREATE TABLE "reconciliation_notes" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "reconciliation_notes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"reference" text,
	"account_code" text NOT NULL,
	"difference" numeric(18, 2) NOT NULL,
	"cause" "difference_cause" NOT NULL,
	"note" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reconciliation_notes_difference_not_zero" CHECK ("reconciliation_notes"."difference" <> 0 and "reconciliation_notes"."difference" <> 'NaN'),
	CONSTRAINT "reconciliation_notes_note_not_blank" CHECK ("reconciliation_notes"."note" ~ '[^[:space:]]')
);
