-- The app may not add users or change a password, a role or whether a user is disabled. Those need the
-- owner of the database, so a hole in the app gives nobody more rights.
GRANT SELECT ON users TO accounting_app;
--> statement-breakpoint
GRANT UPDATE (failed_logins, locked_until) ON users TO accounting_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON sessions TO accounting_app;
--> statement-breakpoint

-- Runs as the owner, because the app has no rights on the audit log. The argument is the action.
-- The app says who is acting with set_config('app.user_id', ...). A command on this computer does not.
CREATE FUNCTION record_audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  changed jsonb := CASE TG_OP WHEN 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
BEGIN
  INSERT INTO audit_log (user_id, action, record)
    VALUES (nullif(current_setting('app.user_id', true), '')::integer, TG_ARGV[0], changed - 'password_hash' - 'token_hash');
  RETURN NULL;
END $$;
--> statement-breakpoint
-- Otherwise the app could put this trigger on a temporary table and write anything in the audit log.
REVOKE EXECUTE ON FUNCTION record_audit() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER journal_entries_audit AFTER INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION record_audit('post entry');
--> statement-breakpoint
CREATE TRIGGER periods_open_audit AFTER INSERT ON periods
  FOR EACH ROW EXECUTE FUNCTION record_audit('open period');
--> statement-breakpoint
CREATE TRIGGER periods_close_audit AFTER UPDATE ON periods
  FOR EACH ROW EXECUTE FUNCTION record_audit('close period');
--> statement-breakpoint
CREATE TRIGGER tax_rates_add_audit AFTER INSERT ON tax_rates
  FOR EACH ROW EXECUTE FUNCTION record_audit('add rate');
--> statement-breakpoint
CREATE TRIGGER tax_rates_remove_audit AFTER DELETE ON tax_rates
  FOR EACH ROW EXECUTE FUNCTION record_audit('remove rate');
--> statement-breakpoint
CREATE TRIGGER users_add_audit AFTER INSERT ON users
  FOR EACH ROW EXECUTE FUNCTION record_audit('add user');
--> statement-breakpoint
CREATE TRIGGER users_password_audit AFTER UPDATE ON users FOR EACH ROW
  WHEN (NEW.password_hash <> OLD.password_hash) EXECUTE FUNCTION record_audit('change password');
--> statement-breakpoint
CREATE TRIGGER users_change_audit AFTER UPDATE ON users FOR EACH ROW
  WHEN ((NEW.username, NEW.role, NEW.disabled_at) IS DISTINCT FROM (OLD.username, OLD.role, OLD.disabled_at))
  EXECUTE FUNCTION record_audit('change user');
--> statement-breakpoint
CREATE TRIGGER users_failed_login_audit AFTER UPDATE ON users FOR EACH ROW
  WHEN (NEW.failed_logins > 0 AND NEW.failed_logins <> OLD.failed_logins) EXECUTE FUNCTION record_audit('login failed');
--> statement-breakpoint
CREATE TRIGGER sessions_start_audit AFTER INSERT ON sessions
  FOR EACH ROW EXECUTE FUNCTION record_audit('login');
--> statement-breakpoint
CREATE TRIGGER sessions_end_audit AFTER DELETE ON sessions
  FOR EACH ROW EXECUTE FUNCTION record_audit('session ended');
--> statement-breakpoint

CREATE FUNCTION reject_audit_change() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% rejected: the audit log only grows', TG_OP USING ERRCODE = 'restrict_violation';
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_log_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION reject_audit_change();
