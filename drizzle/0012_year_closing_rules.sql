-- December only closes when the year has been moved to retained earnings. Earlier months are closed
-- by then, so this covers the whole year.
CREATE FUNCTION check_year_closed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  open_account text;
BEGIN
  SELECT a.code INTO open_account
    FROM journal_lines l
    JOIN journal_entries e ON e.id = l.entry_id
    JOIN accounts a ON a.id = l.account_id
    WHERE a.type IN ('revenue', 'expense') AND e.entry_date < NEW.month + interval '1 month'
    GROUP BY a.code HAVING sum(l.debit) <> sum(l.credit)
    ORDER BY a.code LIMIT 1;
  IF open_account IS NOT NULL THEN
    RAISE EXCEPTION 'account % still has a balance, so close the year instead of only %', open_account, NEW.month
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER periods_year_closed BEFORE INSERT OR UPDATE ON periods
  FOR EACH ROW WHEN (NEW.closed_at IS NOT NULL AND extract(month from NEW.month) = 12)
  EXECUTE FUNCTION check_year_closed();
--> statement-breakpoint

-- Checked at commit. Without the first rule, later entries could no longer be moved, because a year
-- has only one closing entry. The role is compared as text, because a new enum value cannot be used
-- in the transaction that adds it.
CREATE FUNCTION check_closing_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM periods WHERE month = NEW.period_month AND closed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'closing entry % must also close its period', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT FROM journal_lines l JOIN accounts a ON a.id = l.account_id
    WHERE l.entry_id = NEW.id AND a.type NOT IN ('revenue', 'expense')
      AND NOT (a.type = 'equity' AND a.role::text IS NOT DISTINCT FROM 'retained_earnings')
  ) THEN
    RAISE EXCEPTION 'closing entry % may use only revenue, expense and retained earnings accounts', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER journal_entries_closing AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.closing) EXECUTE FUNCTION check_closing_entry();
--> statement-breakpoint

-- The year stays closed, so its closing entry stays too.
CREATE FUNCTION check_closing_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT closing FROM journal_entries WHERE id = NEW.reverses_entry_id) THEN
    RAISE EXCEPTION 'a closing entry cannot be reversed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER journal_entries_closing_reversal BEFORE INSERT ON journal_entries
  FOR EACH ROW WHEN (NEW.reverses_entry_id IS NOT NULL) EXECUTE FUNCTION check_closing_reversal();
