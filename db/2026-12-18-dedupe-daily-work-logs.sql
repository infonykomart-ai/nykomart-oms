-- 2026-12-18 — Safe cleanup of duplicate unsubmitted daily_work_logs rows.
--
-- What it does
--   1. PREVIEW: lists rows that would be removed. Nothing is changed.
--   2. DELETE: removes ONLY extra copies of an identical UNSUBMITTED draft row
--      for the same employee, date and content. The earliest copy is kept.
--
-- Safety rules
--   * Submitted reports (submitted_at IS NOT NULL) are never touched.
--   * A row is deleted only when every content field matches the kept row:
--     category, description, qty_done, remark_sku, work_status, target_qty,
--     estimated_time_minutes, time_spent_seconds, priority.
--   * Rows referenced by another row (carried_from_log_id) are never deleted in
--     that pass. Run the DELETE block again if the first pass leaves duplicates
--     that point to a deleted carried-forward copy.
--   * Related daily_work_log_edits rows cascade with the deleted copy.
--   * Run the PREVIEW first. Then run the DELETE block and check the counts.
--
-- This file is safe to run more than once (a second run deletes nothing).

-- ===========================================================================
-- STEP 1 — PREVIEW (read only)
-- ===========================================================================
WITH ranked AS (
  SELECT
    id,
    employee_id,
    log_date,
    category,
    description,
    remark_sku,
    time_spent_seconds,
    created_at,
    row_number() OVER (
      PARTITION BY
        employee_id,
        log_date,
        category,
        description,
        qty_done,
        remark_sku,
        work_status,
        target_qty,
        estimated_time_minutes,
        time_spent_seconds,
        priority
      ORDER BY created_at ASC, id ASC
    ) AS rn
  FROM daily_work_logs
  WHERE submitted_at IS NULL
)
SELECT
  id,
  employee_id,
  log_date,
  category,
  left(replace(description, E'\n', ' '), 90) AS description_preview,
  remark_sku,
  time_spent_seconds,
  created_at,
  rn AS copy_number
FROM ranked
WHERE rn > 1
ORDER BY employee_id, log_date, created_at;

-- Optional: total number of extra copies that will be removed.
WITH ranked AS (
  SELECT
    row_number() OVER (
      PARTITION BY
        employee_id,
        log_date,
        category,
        description,
        qty_done,
        remark_sku,
        work_status,
        target_qty,
        estimated_time_minutes,
        time_spent_seconds,
        priority
      ORDER BY created_at ASC, id ASC
    ) AS rn
  FROM daily_work_logs
  WHERE submitted_at IS NULL
)
SELECT count(*) AS extra_duplicate_rows_to_delete
FROM ranked
WHERE rn > 1;

-- ===========================================================================
-- STEP 2 — DELETE (uncomment or select this block alone after checking preview)
-- ===========================================================================
-- BEGIN;
--
-- WITH ranked AS (
--   SELECT
--     id,
--     row_number() OVER (
--       PARTITION BY
--         employee_id,
--         log_date,
--         category,
--         description,
--         qty_done,
--         remark_sku,
--         work_status,
--         target_qty,
--         estimated_time_minutes,
--         time_spent_seconds,
--         priority
--       ORDER BY created_at ASC, id ASC
--     ) AS rn
--   FROM daily_work_logs
--   WHERE submitted_at IS NULL
-- )
-- DELETE FROM daily_work_logs AS d
-- USING ranked AS r
-- WHERE d.id = r.id
--   AND r.rn > 1
--   AND d.submitted_at IS NULL
--   AND NOT EXISTS (
--     SELECT 1 FROM daily_work_logs AS child WHERE child.carried_from_log_id = d.id
--   );
--
-- COMMIT;

-- ===========================================================================
-- STEP 3 — VERIFY (read only, run after the DELETE)
-- ===========================================================================
-- 1) Remaining duplicate groups (should return 0 rows):
-- WITH ranked AS (
--   SELECT
--     employee_id, log_date, description,
--     row_number() OVER (
--       PARTITION BY employee_id, log_date, category, description, qty_done,
--         remark_sku, work_status, target_qty, estimated_time_minutes,
--         time_spent_seconds, priority
--       ORDER BY created_at ASC, id ASC
--     ) AS rn
--   FROM daily_work_logs
--   WHERE submitted_at IS NULL
-- )
-- SELECT employee_id, log_date, count(*) AS extra_copies
-- FROM ranked WHERE rn > 1
-- GROUP BY employee_id, log_date;
--
-- 2) Example check for one employee/date (replace ids/date):
-- SELECT id, category, remark_sku, time_spent_seconds, submitted_at, created_at
-- FROM daily_work_logs
-- WHERE employee_id = 'aa4fda8c-ec7a-4255-a27c-34b3760c909c'
--   AND log_date = '2026-12-18'
-- ORDER BY created_at;
