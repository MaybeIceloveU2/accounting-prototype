CREATE TRIGGER documents_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON documents
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
--> statement-breakpoint
CREATE TRIGGER settlements_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON settlements
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
--> statement-breakpoint

CREATE FUNCTION is_reversed(checked_id bigint) RETURNS boolean LANGUAGE sql STABLE
RETURN EXISTS (SELECT FROM journal_entries WHERE reverses_entry_id = checked_id);
--> statement-breakpoint

-- A vendor's number may be entered again only after the first document was voided.
CREATE FUNCTION check_expense_number() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- One expense per vendor at a time, otherwise two sessions could each miss the other's row.
  PERFORM FROM partners WHERE id = NEW.partner_id FOR NO KEY UPDATE;
  IF EXISTS (
    SELECT FROM documents
    WHERE kind = 'expense' AND partner_id = NEW.partner_id AND number = NEW.number AND NOT is_reversed(entry_id)
  ) THEN
    RAISE EXCEPTION 'expense % of this partner already exists', NEW.number USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER documents_expense_number BEFORE INSERT ON documents
  FOR EACH ROW WHEN (NEW.kind = 'expense') EXECUTE FUNCTION check_expense_number();
--> statement-breakpoint

-- Locking the settled document makes settling and voiding it wait for each other.
CREATE FUNCTION check_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source documents;
  target documents;
  outstanding numeric;
BEGIN
  SELECT * INTO target FROM documents WHERE id = NEW.settles_id FOR UPDATE;
  SELECT * INTO source FROM documents WHERE id = NEW.document_id;

  IF (source.kind, target.kind) NOT IN (('receipt', 'invoice'), ('credit_note', 'invoice'), ('payment', 'expense')) THEN
    RAISE EXCEPTION '% cannot settle %', source.kind, target.kind USING ERRCODE = 'check_violation';
  END IF;
  IF source.partner_id <> target.partner_id THEN
    RAISE EXCEPTION '% belongs to another partner', target.number USING ERRCODE = 'check_violation';
  END IF;
  IF is_reversed(target.entry_id) THEN
    RAISE EXCEPTION '% is void', target.number USING ERRCODE = 'check_violation';
  END IF;
  IF (SELECT entry_date FROM journal_entries WHERE id = source.entry_id)
    < (SELECT entry_date FROM journal_entries WHERE id = target.entry_id) THEN
    RAISE EXCEPTION '% cannot be settled before its date', target.number USING ERRCODE = 'check_violation';
  END IF;

  SELECT target.total - coalesce(sum(s.amount), 0) INTO outstanding
    FROM settlements s JOIN documents d ON d.id = s.document_id
    WHERE s.settles_id = target.id AND NOT is_reversed(d.entry_id);
  IF NEW.amount > outstanding THEN
    RAISE EXCEPTION 'only % is outstanding on %', outstanding, target.number USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER settlements_check BEFORE INSERT ON settlements
  FOR EACH ROW EXECUTE FUNCTION check_settlement();
--> statement-breakpoint

-- Checked at commit. Settlements are positive, so this also rejects ones that are added later.
CREATE FUNCTION check_fully_allocated() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source documents;
  allocated numeric;
BEGIN
  IF TG_TABLE_NAME = 'documents' THEN
    source := NEW;
  ELSE
    SELECT * INTO source FROM documents WHERE id = NEW.document_id;
  END IF;

  SELECT coalesce(sum(amount), 0) INTO allocated FROM settlements WHERE document_id = source.id;
  IF source.kind IN ('receipt', 'payment', 'credit_note') AND allocated <> source.total THEN
    RAISE EXCEPTION '% is not fully allocated: % of %', source.number, allocated, source.total
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER documents_fully_allocated AFTER INSERT ON documents
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_fully_allocated();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER settlements_fully_allocated AFTER INSERT ON settlements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_fully_allocated();
--> statement-breakpoint

-- Reversing the entry of a document voids the document.
CREATE FUNCTION check_document_void() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target documents;
BEGIN
  SELECT * INTO target FROM documents WHERE entry_id = NEW.reverses_entry_id FOR UPDATE;
  IF EXISTS (
    SELECT FROM settlements s JOIN documents d ON d.id = s.document_id
    WHERE s.settles_id = target.id AND NOT is_reversed(d.entry_id)
  ) THEN
    RAISE EXCEPTION 'void the documents that settle % first', target.number USING ERRCODE = 'restrict_violation';
  END IF;

  IF EXISTS (
    SELECT FROM journal_entries reversal JOIN documents d ON d.entry_id = reversal.reverses_entry_id
    WHERE reversal.id = NEW.reverses_entry_id
  ) THEN
    RAISE EXCEPTION 'a void document cannot be restored' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER journal_entries_document_void BEFORE INSERT ON journal_entries
  FOR EACH ROW WHEN (NEW.reverses_entry_id IS NOT NULL) EXECUTE FUNCTION check_document_void();
--> statement-breakpoint

-- The role is protected like the type: moving it would separate old documents from their balance.
CREATE OR REPLACE FUNCTION check_account_type_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM journal_lines WHERE account_id = OLD.id) THEN
    RAISE EXCEPTION 'account % has posted entries, so its type and role cannot change', OLD.code
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER accounts_role_change BEFORE UPDATE ON accounts
  FOR EACH ROW WHEN (OLD.role IS NOT NULL AND OLD.role IS DISTINCT FROM NEW.role)
  EXECUTE FUNCTION check_account_type_change();
