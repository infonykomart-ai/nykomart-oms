-- 2026-12-02d — Phase 4: automatic tasks from the four things that need doing.
--
-- The brief: "auto-tasks = Purchase bill awaiting finance, return awaiting
-- approval, order on hold, low stock". One task per source RECORD, never two —
-- enforced by uniq_tasks_source (company_id, source_table, source_id) from
-- db/2026-12-02c-task-sessions.sql, so sync_auto_tasks() can run as often as
-- the cron likes.
--
-- Two directions, in one function:
--   1. open the task for a source that needs attention,
--   2. mark the auto task Done once its source is resolved — an approved bill,
--      a decided return, a released order, replenished stock. Nobody has to
--      clean the task list by hand.
--
-- What counts as each source (documented because the schema allows more than one
-- reading):
--   * Purchase bill awaiting finance — bill_pass_register.approval_status =
--     'Pending'. Bills are approved L1 -> L2 in Finance, so "pending" is exactly
--     "finance has not passed it yet".
--   * Return awaiting approval — return_requests.status outside the decided
--     states (Rejected / Approved / Cancelled / Completed).
--   * Order on hold — orders.status = 'Hold'.
--   * Low stock — an active inventory_products row with min_stock_pcs > 0 whose
--     inventory_balances total (pcs, all warehouses) is below that minimum.
--     There is no FK from inventory_balances.variant_id to the product, so the
--     join runs by value through inventory_product_variants.
--
-- Assignee: the company's Finance employee for a bill awaiting finance (that is
-- whose queue it is), otherwise the company's first active Admin/Owner, and if a
-- company has neither, its first active employee.
--
-- SKIPPED: a task row needs an assignee (tasks.assigned_to_employee_id is NOT
-- NULL), so a source that belongs to a company with no active employee cannot
-- become a task. Those are counted and returned as `skipped` instead of being
-- dropped silently — today 54 of the 64 pending bills sit in two companies that
-- have no employees at all.
--
-- Called from /api/cron/activity-drain (same CRON_SECRET, safe to repeat).
-- Additive and reversible: db/rollback/2026-12-02d-auto-tasks-down.sql.
BEGIN;

CREATE OR REPLACE FUNCTION sync_auto_tasks()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_created int := 0;
  v_completed int := 0;
  v_skipped int := 0;
BEGIN
  -- One row per source record that currently needs attention. Built once so the
  -- insert and the "close what is resolved" pass can never disagree.
  CREATE TEMP TABLE IF NOT EXISTS tmp_auto_src (
    source_table text NOT NULL,
    source_id    uuid NOT NULL,
    company_id   uuid,
    finance      boolean NOT NULL DEFAULT false,
    description  text NOT NULL,
    priority     text NOT NULL
  ) ON COMMIT DROP;
  TRUNCATE tmp_auto_src;

  INSERT INTO tmp_auto_src (source_table, source_id, company_id, finance, description, priority)
  -- 1. Purchase bill awaiting finance
  -- Party + amount in the description: several rows of the same vendor invoice
  -- otherwise produce ten indistinguishable "Purchase bill 06" lines.
  SELECT 'bill_pass_register',
         b.id,
         b.company_id,
         true,
         'Purchase bill ' || COALESCE(NULLIF(btrim(b.invoice_no), ''), b.vendor_invoice_no, '') ||
           COALESCE(' · ' || p.name, '') ||
           ' · ₹' || to_char(COALESCE(b.total_amt, 0), 'FM999G999G990D00') ||
           ' is awaiting finance approval',
         'High'
    FROM bill_pass_register b
    LEFT JOIN parties p ON p.id = b.party_id
   WHERE b.approval_status = 'Pending'
  UNION ALL
  -- 2. Return awaiting approval
  SELECT 'return_requests',
         r.id,
         r.company_id,
         false,
         'Return for order ' || COALESCE(o.ref_no, r.order_id::text) || ' is awaiting approval',
         'High'
    FROM return_requests r
    LEFT JOIN orders o ON o.id = r.order_id
   WHERE r.status NOT IN ('Rejected', 'Approved', 'Cancelled', 'Completed')
  UNION ALL
  -- 3. Order on hold
  SELECT 'orders',
         o.id,
         o.company_id,
         false,
         'Order ' || COALESCE(o.ref_no, o.id::text) || ' is on hold',
         'High'
    FROM orders o
   WHERE o.status = 'Hold'
  UNION ALL
  -- 4. Low stock (per product, all warehouses)
  SELECT 'inventory_products',
         p.id,
         p.company_id,
         false,
         'Low stock: ' || COALESCE(p.name, p.product_code),
         'Medium'
    FROM inventory_products p
   WHERE p.active
     AND p.min_stock_pcs > 0
     AND COALESCE((
           SELECT sum(b.pcs)
             FROM inventory_balances b
             JOIN inventory_product_variants v ON v.id = b.variant_id
            WHERE v.product_id = p.id
         ), 0) < p.min_stock_pcs;

  WITH admins AS (
    SELECT DISTINCT ON (e.company_id) e.company_id, e.id
      FROM employees e
      JOIN roles r ON r.id = e.role_id
     WHERE e.active AND lower(r.name) IN ('owner', 'admin')
     ORDER BY e.company_id, e.created_at
  ),
  finances AS (
    SELECT DISTINCT ON (e.company_id) e.company_id, e.id
      FROM employees e
      JOIN roles r ON r.id = e.role_id
     WHERE e.active AND lower(r.name) = 'finance'
     ORDER BY e.company_id, e.created_at
  ),
  staff AS (
    SELECT DISTINCT ON (e.company_id) e.company_id, e.id
      FROM employees e
     WHERE e.active
     ORDER BY e.company_id, e.created_at
  ),
  assignee AS (
    SELECT s.source_table, s.source_id, COALESCE(f.id, a.id, st.id) AS employee_id
      FROM tmp_auto_src s
      LEFT JOIN finances f ON f.company_id = s.company_id AND s.finance
      LEFT JOIN admins a ON a.company_id = s.company_id
      LEFT JOIN staff st ON st.company_id = s.company_id
  )
  INSERT INTO tasks (
    company_id, assigned_by_employee_id, assigned_to_employee_id,
    description, priority, status, source_table, source_id
  )
  SELECT s.company_id, asg.employee_id, asg.employee_id,
         s.description, s.priority, 'Pending', s.source_table, s.source_id
    FROM tmp_auto_src s
    JOIN assignee asg ON asg.source_table = s.source_table AND asg.source_id = s.source_id
   WHERE asg.employee_id IS NOT NULL
  ON CONFLICT (company_id, source_table, source_id) WHERE source_id IS NOT NULL DO NOTHING;

  GET DIAGNOSTICS v_created = ROW_COUNT;

  -- Sources with nobody to assign to: counted, never silently dropped.
  SELECT count(*) INTO v_skipped
    FROM tmp_auto_src s
   WHERE NOT EXISTS (
           SELECT 1 FROM tasks t
            WHERE t.source_table = s.source_table AND t.source_id = s.source_id
         )
     AND NOT EXISTS (
           SELECT 1 FROM employees e
            WHERE e.company_id = s.company_id AND e.active
         );

  -- Close the auto task once its source is resolved. Only source records this
  -- function owns are touched; hand-assigned tasks (source_id null) are not.
  UPDATE tasks t
     SET status = 'Done',
         completed_at = COALESCE(t.completed_at, now())
   WHERE t.source_id IS NOT NULL
     AND t.status IN ('Pending', 'In Progress')
     AND t.source_table IN ('bill_pass_register', 'return_requests', 'orders', 'inventory_products')
     AND NOT EXISTS (
           SELECT 1 FROM tmp_auto_src s
            WHERE s.source_table = t.source_table AND s.source_id = t.source_id
         );

  GET DIAGNOSTICS v_completed = ROW_COUNT;

  RETURN jsonb_build_object('created', v_created, 'completed', v_completed, 'skipped', v_skipped);
END;
$$;

REVOKE ALL ON FUNCTION sync_auto_tasks() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sync_auto_tasks() TO service_role;

COMMENT ON FUNCTION sync_auto_tasks() IS
  'Phase 4 (2026-12-02d). Opens one task per source record that needs attention (bill awaiting finance, return awaiting approval, order on hold, low stock) and marks the auto task Done once its source is resolved. Idempotent: uniq_tasks_source stops a second task per source record. Returns {created, completed, skipped}; skipped counts sources whose company has no active employee to assign to.';

COMMIT;
