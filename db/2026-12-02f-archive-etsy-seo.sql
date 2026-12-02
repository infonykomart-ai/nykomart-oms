-- 2026-12-02f — retire the Etsy SEO Generator's database objects (reversible).
--
-- The module itself was removed from the app (page, 9 API routes, its AI /
-- research / export library) on 2026-12-02. Its tables still hold real rows —
-- 10 listings, 53 AI-usage logs and the category seed at the time of writing —
-- so this file deliberately does NOT drop anything:
--
--   * every etsy_seo_* table, and the one reader function its RLS policies use,
--     move from `public` into a dedicated `archive_etsy_seo` schema. PostgREST
--     only exposes `public`, so the app can no longer see or address them;
--   * nothing is deleted: the rows, indexes, constraints and RLS policies all
--     travel with their table;
--   * db/rollback/2026-12-02f-archive-etsy-seo-down.sql moves everything back,
--     with the capability and its three role grants, in one transaction.
--
-- Why archive instead of DROP: a DROP is only reversible if the down file
-- recreates the same shape from scratch, and it can never bring the rows back.
-- A schema move is reversible in both directions and keeps a possible later
-- audit ("what did the SEO studio actually generate?") possible. A real
-- DROP SCHEMA can be run later, deliberately, once nobody wants the data.
--
-- The `etsy_seo_generator` capability row and its role grants
-- (Admin / MD / Order Entry) are removed here too. A capability with no screen
-- resolves to nothing in the app, but it kept appearing in Roles & Permissions
-- as a bare code (CAPABILITY_INFO no longer has a label for it) and in the
-- migration panel. The down file restores the row and exactly those grants.
--
-- LEFT ALONE on purpose:
--   * the `etsy-product-images` storage bucket and its objects — storage has no
--     schema to archive into, an exported listing may still point at those
--     images, and an unused bucket costs nothing;
--   * `db/2026-11-18-etsy-seo-generator.sql` and
--     `db/2026-11-24-etsy-seo-generation-speed.sql` — they stay in the ledger as
--     the history of how these objects were created. Their probes were pointed
--     at this archive (see src/lib/migrations/probes.ts).
--
-- Applying: run after 2026-12-02d. Idempotent — running it twice is a no-op.

BEGIN;

CREATE SCHEMA IF NOT EXISTS archive_etsy_seo;

COMMENT ON SCHEMA archive_etsy_seo IS
  'Archived 2026-12-02f. Etsy SEO Generator tables moved out of public when the module was removed from the app. Not exposed through PostgREST; restore with db/rollback/2026-12-02f-archive-etsy-seo-down.sql.';

-- ---------------------------------------------------------------------------
-- 1. Tables (children and parents together — FK constraints follow their table
--    because they are stored by OID, so the move order does not matter)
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
       WHERE n.nspname = 'public'
         AND c.relname = t
         AND c.relkind = 'r'
    ) THEN
      EXECUTE format('ALTER TABLE public.%I SET SCHEMA archive_etsy_seo', t);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. The helper function the archived tables' RLS policies reference. It moves
--    too, so the policies keep resolving (they are stored against the function
--    OID, not its schema-qualified name).
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'etsy_seo_can_read_company'
  ) THEN
    ALTER FUNCTION public.etsy_seo_can_read_company(uuid) SET SCHEMA archive_etsy_seo;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Capability + grants
-- ---------------------------------------------------------------------------
DELETE FROM role_capabilities WHERE capability_code = 'etsy_seo_generator';
DELETE FROM capabilities WHERE code = 'etsy_seo_generator';

-- ---------------------------------------------------------------------------
-- 4. Keep the archive out of reach of the API roles. Only the service role may
--    look inside it (a future audit/report), never an authenticated client.
-- ---------------------------------------------------------------------------
REVOKE ALL ON SCHEMA archive_etsy_seo FROM PUBLIC;
GRANT USAGE ON SCHEMA archive_etsy_seo TO service_role;

COMMIT;
