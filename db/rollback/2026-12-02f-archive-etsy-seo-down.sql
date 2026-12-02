-- Rollback for db/2026-12-02f-archive-etsy-seo.sql.
--
-- Puts the Etsy SEO Generator back exactly where it was: the ten tables and the
-- RLS helper function return to `public`, and the `etsy_seo_generator`
-- capability comes back with the three role grants it had when it was archived
-- (Admin, MD, Order Entry).
--
-- This is a data-preserving rollback — the rows never left the database, they
-- only changed schema, so nothing has to be re-created or re-imported. Run the
-- whole file in one transaction; if the archive schema still holds anything
-- unexpected (a table added after the archive) the final DROP SCHEMA fails and
-- the transaction rolls back instead of losing it.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Tables back to public
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'etsy_seo_settings',
    'etsy_seo_credentials',
    'etsy_seo_projects',
    'etsy_seo_listings',
    'etsy_seo_listing_versions',
    'etsy_seo_keywords',
    'etsy_seo_competitors',
    'etsy_seo_jobs',
    'etsy_seo_usage_logs',
    'etsy_seo_categories'
  ] LOOP
    IF EXISTS (
      SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'archive_etsy_seo'
         AND c.relname = t
         AND c.relkind = 'r'
    ) THEN
      EXECUTE format('ALTER TABLE archive_etsy_seo.%I SET SCHEMA public', t);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. RLS helper function back to public
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'archive_etsy_seo'
       AND p.proname = 'etsy_seo_can_read_company'
  ) THEN
    ALTER FUNCTION archive_etsy_seo.etsy_seo_can_read_company(uuid) SET SCHEMA public;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Capability + the exact grants it carried (verified before archiving:
--    Admin, MD, Order Entry)
-- ---------------------------------------------------------------------------
INSERT INTO capabilities (code, description) VALUES
  ('etsy_seo_generator', 'Etsy International SEO Generator — research, generate, validate and export 10 localized listings')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, 'etsy_seo_generator'
  FROM roles r
 WHERE r.name IN ('Admin', 'MD', 'Order Entry')
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- 4. Empty archive schema goes away. Deliberately RESTRICT (no CASCADE): if a
--    later file put something else in here, this fails and nothing is dropped.
-- ---------------------------------------------------------------------------
DROP SCHEMA IF EXISTS archive_etsy_seo;

COMMIT;
