-- Posted entries are immutable. An inserted entry is a posted entry.
CREATE FUNCTION reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % rejected: posted entries are immutable', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END $$;
--> statement-breakpoint
CREATE TRIGGER journal_entries_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON journal_entries
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
--> statement-breakpoint
CREATE TRIGGER journal_lines_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON journal_lines
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
--> statement-breakpoint

-- Debits and credits must both equal the entry total at commit. Because every line is positive,
-- comparing with the total also rejects lines that are added to an entry later.
CREATE FUNCTION check_entry_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  checked_id bigint;
BEGIN
  IF TG_TABLE_NAME = 'journal_entries' THEN
    checked_id := NEW.id;
  ELSE
    checked_id := NEW.entry_id;
  END IF;

  IF NOT EXISTS (
    SELECT FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id
    WHERE e.id = checked_id
    GROUP BY e.id
    HAVING sum(l.debit) = e.total AND sum(l.credit) = e.total
  ) THEN
    RAISE EXCEPTION 'entry % is not balanced', checked_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER journal_entries_balanced AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_entry_balanced();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER journal_lines_balanced AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_entry_balanced();
--> statement-breakpoint

-- FOR SHARE makes posting and closing the same period wait for each other.
-- A missing period is left to the foreign key.
CREATE FUNCTION check_period_open() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  period_closed_at timestamptz;
BEGIN
  SELECT closed_at INTO period_closed_at FROM periods
    WHERE month = date_trunc('month', NEW.entry_date::timestamp)::date
    FOR SHARE;
  IF period_closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'the period of % is closed', NEW.entry_date USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER journal_entries_period_open BEFORE INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION check_period_open();
--> statement-breakpoint

-- Periods close in order and stay closed, so balances up to a closed month never change.
CREATE FUNCTION check_period_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- One period change at a time, otherwise two sessions could each miss the other's row.
  PERFORM pg_advisory_xact_lock('periods'::regclass::bigint);

  IF TG_OP <> 'INSERT' AND OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'period % is closed', OLD.month USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF EXISTS (SELECT FROM periods WHERE month > NEW.month AND closed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'a later period than % is already closed', NEW.month USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.closed_at IS NOT NULL AND EXISTS (SELECT FROM periods WHERE month < NEW.month AND closed_at IS NULL) THEN
    RAISE EXCEPTION 'close earlier periods before %', NEW.month USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER periods_change BEFORE INSERT OR UPDATE OR DELETE ON periods
  FOR EACH ROW EXECUTE FUNCTION check_period_change();
