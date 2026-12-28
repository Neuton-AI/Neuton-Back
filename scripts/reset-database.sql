-- Permanently clear Neuton application data in the connected PostgreSQL database.
-- Pause application writes and verify the target database before running this file.
BEGIN;

DO $reset$
DECLARE
    tables_to_truncate text;
BEGIN
    IF to_regclass('public.__neuton_migrations') IS NULL
        OR to_regclass('public.users') IS NULL
        OR to_regclass('public.recipes') IS NULL THEN
        RAISE EXCEPTION 'Expected a migrated Neuton database';
    END IF;

    SELECT string_agg(format('%I.%I', n.nspname, c.relname), ', ' ORDER BY c.relname)
    INTO tables_to_truncate
    FROM pg_catalog.pg_class AS c
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND NOT c.relispartition
      AND c.relname <> '__neuton_migrations'
      AND NOT EXISTS (
          SELECT 1
          FROM pg_catalog.pg_depend AS d
          WHERE d.classid = 'pg_catalog.pg_class'::regclass
            AND d.objid = c.oid
            AND d.deptype = 'e'
      );

    EXECUTE 'TRUNCATE TABLE ' || tables_to_truncate || ' RESTART IDENTITY RESTRICT';
END;
$reset$;

COMMIT;
