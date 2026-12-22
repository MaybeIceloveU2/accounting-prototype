-- Temporary tables are normally found before real ones. Without this, the role of the app could create
-- a temporary table named "periods" and make a closed period look open to the triggers.
-- New functions need the same setting. Functions of extensions are left alone.
DO $$
DECLARE
  own_function regprocedure;
BEGIN
  FOR own_function IN
    SELECT p.oid FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public, pg_temp', own_function);
  END LOOP;
END $$;
