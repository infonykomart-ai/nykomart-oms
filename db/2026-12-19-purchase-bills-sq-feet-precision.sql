-- 2026-12-19 — Keep purchase_bills.sq_feet precision (2dp -> 6dp).
--
-- WHY: purchase_bills.sq_feet was numeric(10,2). When a line is billed per
-- piece but its area repeats (e.g. 2.083333 ft per piece, qty 25, rate 80):
--   entry form:  25 × 2.083333 × 80 = 4166.67
--   saved row:   sq_feet stored as 2.08 → 25 × 2.08 × 80 = 4160.00
-- The saved row's generated total_amount / g_total_plus_gst then disagreed
-- with the entry form and the round-off preview by rupees (invoice 120:
-- ₹21,616 shown vs ₹21,598.92 saved). area_value (the measured engine path)
-- was already numeric(18,6); the manual sq_feet path was still 2dp.
--
-- This widens sq_feet to numeric(18,6), matching area_value, so
-- qty × sq_feet × unit_rate keeps the entered decimals. Generated columns
-- (total_sq_feet, total_amount, g_total_plus_gst) and the reporting views that
-- read them are dropped and recreated with the exact same formulas (same
-- pattern as db/2026-11-05-refund-edit-delete-and-measurement.sql).
--
-- Existing rows keep their stored 2dp values — their true extra decimals were
-- already lost on save. Re-open and re-save those lines with the full size
-- (e.g. 2.083333) after running this file; see the UI hint in Document Entry.
--
-- Idempotent — safe to re-run.

BEGIN;

DO $$
DECLARE
  v record;
  v_sql text[] := ARRAY[]::text[];
  i integer;
BEGIN
  -- Capture the views that read purchase_bills (net_revenue_view and the P&L
  -- dashboard views) so they can be recreated after the generated columns
  -- are rebuilt. Only leaf views are captured — a view used by another view
  -- must be recreated first, and this app has no nested purchase_bills view.
  FOR v IN
    SELECT DISTINCT c.oid, c.relname, pg_get_viewdef(c.oid, true) AS def
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    WHERE c.relkind = 'v'
      AND EXISTS (
        SELECT 1
        FROM pg_rewrite r
        JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
        WHERE r.ev_class = c.oid
          AND d.refobjid = 'public.purchase_bills'::regclass
      )
      AND NOT EXISTS (
        SELECT 1
        FROM pg_rewrite r2
        JOIN pg_depend d2 ON d2.classid = 'pg_rewrite'::regclass AND d2.objid = r2.oid
        JOIN pg_class c2 ON c2.oid = r2.ev_class AND c2.relkind = 'v'
        WHERE d2.refobjid = c.oid AND c2.oid <> c.oid
      )
  LOOP
    v_sql := v_sql || (
      'CREATE OR REPLACE VIEW ' || quote_ident(v.relname) || ' AS ' || rtrim(v.def, ';')
    );
    EXECUTE 'DROP VIEW ' || quote_ident(v.relname);
  END LOOP;

  ALTER TABLE public.purchase_bills DROP COLUMN IF EXISTS g_total_plus_gst;
  ALTER TABLE public.purchase_bills DROP COLUMN IF EXISTS total_amount;
  ALTER TABLE public.purchase_bills DROP COLUMN IF EXISTS total_sq_feet;

  -- The core fix: keep 6 decimals on the manual size path (like area_value).
  ALTER TABLE public.purchase_bills
    ALTER COLUMN sq_feet TYPE numeric(18,6);

  ALTER TABLE public.purchase_bills
    ADD COLUMN total_sq_feet numeric(14,4)
      GENERATED ALWAYS AS (qty * COALESCE(area_value, sq_feet)) STORED,
    ADD COLUMN total_amount numeric(14,2)
      GENERATED ALWAYS AS (qty * COALESCE(area_value, sq_feet) * unit_rate) STORED,
    ADD COLUMN g_total_plus_gst numeric(14,2)
      GENERATED ALWAYS AS (
        (qty * COALESCE(area_value, sq_feet) * unit_rate)
        + (qty * COALESCE(area_value, sq_feet) * unit_rate)
          * (CASE WHEN gst_rate_pct IS NOT NULL THEN gst_rate_pct * 2 ELSE 5 END / 100)
        + round_off_amt
      ) STORED;

  IF array_length(v_sql, 1) IS NOT NULL THEN
    FOR i IN 1..array_length(v_sql, 1) LOOP
      EXECUTE v_sql[i];
    END LOOP;
  END IF;
END $$;

COMMENT ON COLUMN public.purchase_bills.sq_feet IS
  'Billed size/area as entered, in qty_unit. 6dp (numeric(18,6)) so repeating sizes like 2.083333 are not rounded to 2dp before qty × sq_feet × unit_rate.';

COMMIT;

-- Verify after running (read-only):
--   SELECT numeric_precision, numeric_scale
--     FROM information_schema.columns
--    WHERE table_schema = 'public' AND table_name = 'purchase_bills' AND column_name = 'sq_feet';
-- Expect numeric_precision = 18, numeric_scale = 6.
