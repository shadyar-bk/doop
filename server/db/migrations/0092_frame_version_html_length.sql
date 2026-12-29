-- An ALTER waiting behind a reader also blocks later reads. Give the table half a
-- second to become free without queuing, then let ALTER wait normally so a steady
-- stream of readers cannot starve startup. Respect configured timeouts as-is.
DO $$
BEGIN
  IF current_setting('lock_timeout') = '0' AND current_setting('statement_timeout') = '0'
     AND has_function_privilege('pg_catalog.pg_sleep(double precision)', 'EXECUTE') THEN
    FOR attempt IN 1..20 LOOP
      BEGIN
        LOCK TABLE "frame_versions" IN ACCESS EXCLUSIVE MODE NOWAIT;
        EXIT;
      EXCEPTION WHEN lock_not_available THEN
        PERFORM pg_sleep(0.025);
      END;
    END LOOP;
  END IF;

  -- Retrying after another server must preserve saved counts. Older writers omit the column.
  ALTER TABLE "frame_versions" ADD COLUMN IF NOT EXISTS "html_length" integer;
END $$;
