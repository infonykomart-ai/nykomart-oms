-- 2026-12-19 — Scope notification_policies to the caller's linked companies.
--
-- WHY: db/2026-12-17b-employee-notifications.sql created notification_policies
-- with a permissive policy:
--   notification_policies_read ON notification_policies FOR SELECT TO
--   authenticated USING (true);
-- The db/2026-11-27-company-scoped-rls.sql loop only drops
-- `allow_authenticated_all` and `company_scope_all`, so that policy stayed.
-- Because permissive policies are OR-ed together, every signed-in user could
-- still read every company's policy row through the REST API.
--
-- WHY A NEW FILE: db/2026-11-27-company-scoped-rls.sql may already be applied,
-- and the migration ledger records its SHA-256. Editing it would make the
-- ledger report drift on existing databases. This new dated file keeps the
-- old hash intact and gives existing databases one idempotent file to run.
--
-- SAFE FOR EXISTING DATABASES:
--   * Does nothing if notification_policies does not exist yet (database built
--     before 2026-12-17b).
--   * Aborts with a clear message if auth_company_ids() is missing (run
--     2026-11-27 first).
--   * Drops the old permissive policies and recreates `company_scope_all`
--     with the same group scope as the other company tables.
--   * `company_id` is the PRIMARY KEY, so it can never be NULL.
--
-- DELIBERATELY NOT SCOPED HERE — company_id is nullable on these tables added
-- after 2026-11-27 and a NULL is a real shared/system row, not an orphan.
-- This is the reviewed decision for the nullable-company_id coverage test:
--   activity_rules         — NULL = global default rule (shared).
--   portal_mappings        — NULL = seeded global portal mapping (shared).
--   learning_rules         — NULL = global-scope learned correction.
--   employee_notifications — own-row select policy (employee_notifications_own_select).
--   work_block_audit_logs  — own-row select policy (work_audit_own_select).
--
-- Idempotent — safe to re-run.

BEGIN;

-- Does nothing until notification_policies exists (it is created by
-- db/2026-12-17b-employee-notifications.sql).
DO $$
DECLARE
  has_policy_table boolean;
BEGIN
  SELECT to_regclass('public.notification_policies') IS NOT NULL INTO has_policy_table;
  IF NOT has_policy_table THEN
    RAISE NOTICE 'notification_policies does not exist yet — nothing to scope.';
    RETURN;
  END IF;

  IF to_regprocedure('public.auth_company_ids()') IS NULL THEN
    RAISE EXCEPTION
      'public.auth_company_ids() is missing. Run db/2026-11-27-company-scoped-rls.sql first, then re-run this file.';
  END IF;

  EXECUTE 'ALTER TABLE public.notification_policies ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE public.notification_policies FORCE ROW LEVEL SECURITY';

  -- Remove the old permissive SELECT policy from 2026-12-17b, plus any
  -- blanket policy from earlier RLS files.
  EXECUTE 'DROP POLICY IF EXISTS allow_authenticated_all ON public.notification_policies';
  EXECUTE 'DROP POLICY IF EXISTS notification_policies_read ON public.notification_policies';
  EXECUTE 'DROP POLICY IF EXISTS company_scope_all ON public.notification_policies';

  EXECUTE 'CREATE POLICY company_scope_all ON public.notification_policies '
       || 'FOR ALL TO authenticated '
       || 'USING (company_id = any (public.auth_company_ids())) '
       || 'WITH CHECK (company_id = any (public.auth_company_ids()))';
END $$;

COMMIT;

-- Verify after running (read-only):
--
-- Expect only company_scope_all on notification_policies (no USING (true)):
--   SELECT policyname, cmd, qual, with_check
--     FROM pg_policies
--    WHERE schemaname = 'public' AND tablename = 'notification_policies';
