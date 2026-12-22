-- Same function as in 0002, plus the missing-month check. A forgotten month could never be added
-- after a later one had closed, so its entries could not be posted.
CREATE OR REPLACE FUNCTION check_period_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous_month date := (NEW.month - interval '1 month')::date;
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
  IF NEW.closed_at IS NOT NULL THEN
    IF EXISTS (SELECT FROM periods WHERE month < NEW.month AND closed_at IS NULL) THEN
      RAISE EXCEPTION 'close earlier periods before %', NEW.month USING ERRCODE = 'check_violation';
    END IF;
    -- The very first period has no month before it.
    IF EXISTS (SELECT FROM periods WHERE month < NEW.month)
      AND NOT EXISTS (SELECT FROM periods WHERE month = previous_month) THEN
      RAISE EXCEPTION 'period % is missing', previous_month USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Changing the type would move old balances to another part of the financial statements.
CREATE FUNCTION check_account_type_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM journal_lines WHERE account_id = OLD.id) THEN
    RAISE EXCEPTION 'account % has posted entries, so its type cannot change', OLD.code
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER accounts_type_change BEFORE UPDATE ON accounts
  FOR EACH ROW WHEN (OLD.type <> NEW.type) EXECUTE FUNCTION check_account_type_change();
