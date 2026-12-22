-- Causes are part of the history of the parallel run, so they are added and never rewritten.
CREATE FUNCTION reject_note_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % rejected: add a new note instead', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END $$;
--> statement-breakpoint
CREATE TRIGGER reconciliation_notes_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON reconciliation_notes
  FOR EACH STATEMENT EXECUTE FUNCTION reject_note_change();
