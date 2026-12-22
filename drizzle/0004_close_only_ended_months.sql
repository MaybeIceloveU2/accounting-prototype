-- Closing cannot be undone, so a month can only be closed after it has ended in Thailand.
CREATE FUNCTION month_has_ended(month date, at timestamptz) RETURNS boolean LANGUAGE sql STABLE
RETURN (at AT TIME ZONE 'Asia/Bangkok')::date >= (month + interval '1 month')::date;
--> statement-breakpoint
CREATE FUNCTION check_period_ended() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT month_has_ended(NEW.month, now()) THEN
    RAISE EXCEPTION 'period % has not ended', NEW.month USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER periods_ended BEFORE INSERT OR UPDATE ON periods
  FOR EACH ROW WHEN (NEW.closed_at IS NOT NULL) EXECUTE FUNCTION check_period_ended();
