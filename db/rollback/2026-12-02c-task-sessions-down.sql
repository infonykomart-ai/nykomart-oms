-- Rollback for db/2026-12-02c-task-sessions.sql (Phase 4).
-- Removes the session/history tables, the triggers, the source columns and the
-- task columns on employee_daily_reports, and restores the Phase 3 rebuild
-- function exactly as db/2026-12-02b-daily-reports.sql left it.
BEGIN;

DROP TRIGGER IF EXISTS trg_tasks_log_status ON tasks;
DROP TRIGGER IF EXISTS trg_tasks_sync_session ON tasks;
DROP FUNCTION IF EXISTS log_task_status_change();
DROP FUNCTION IF EXISTS sync_task_session();
DROP FUNCTION IF EXISTS reopen_task(uuid, text);
DROP FUNCTION IF EXISTS cancel_task(uuid, text);

DROP TABLE IF EXISTS task_status_history;
DROP TABLE IF EXISTS task_sessions;

DROP INDEX IF EXISTS uniq_tasks_source;
ALTER TABLE tasks DROP COLUMN IF EXISTS source_table;
ALTER TABLE tasks DROP COLUMN IF EXISTS source_id;
ALTER TABLE tasks DROP COLUMN IF EXISTS cancelled_at;
ALTER TABLE tasks DROP COLUMN IF EXISTS cancel_reason;
ALTER TABLE tasks DROP COLUMN IF EXISTS reopened_count;

ALTER TABLE employee_daily_reports DROP COLUMN IF EXISTS task_seconds;
ALTER TABLE employee_daily_reports DROP COLUMN IF EXISTS tasks_completed;

CREATE OR REPLACE FUNCTION rebuild_employee_daily_reports(p_from date, p_to date)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows int := 0;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN
    RAISE EXCEPTION 'rebuild_employee_daily_reports: invalid range % .. %', p_from, p_to;
  END IF;

  WITH ev AS (
    SELECT employee_id,
           company_id,
           (completed_at AT TIME ZONE 'Asia/Kolkata')::date AS d,
           completed_at,
           module,
           action_code,
           verb,
           status,
           error_message
      FROM employee_activity_events
     WHERE employee_id IS NOT NULL
       AND COALESCE(event_source, 'server_action') <> 'page_view'
       AND (completed_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN p_from AND p_to
  ),
  mods AS (
    SELECT employee_id, d, jsonb_object_agg(module, c) AS modules
      FROM (SELECT employee_id, d, module, count(*) AS c FROM ev GROUP BY 1, 2, 3) t
     GROUP BY 1, 2
  ),
  acts AS (
    SELECT employee_id, d, jsonb_object_agg(action_code, c) AS actions
      FROM (SELECT employee_id, d, action_code, count(*) AS c FROM ev GROUP BY 1, 2, 3) t
     GROUP BY 1, 2
  ),
  base AS (
    SELECT employee_id,
           d,
           (array_agg(company_id ORDER BY completed_at DESC))[1] AS company_id,
           count(*)::int AS events_total,
           least(1440, count(DISTINCT date_trunc('minute', completed_at)))::int AS active_minutes,
           min(completed_at) AS first_event_at,
           max(completed_at) AS last_event_at,
           count(*) FILTER (WHERE action_code = 'orders.create')::int AS orders_created,
           count(*) FILTER (WHERE verb = 'create' AND module = 'documents')::int AS bills_created,
           count(*) FILTER (WHERE status = 'failed' OR error_message IS NOT NULL)::int AS failures
      FROM ev
     GROUP BY 1, 2
  )
  INSERT INTO employee_daily_reports (
    company_id, employee_id, report_date, events_total, active_minutes,
    first_event_at, last_event_at, modules, actions,
    orders_created, bills_created, failures, generated_at
  )
  SELECT b.company_id, b.employee_id, b.d, b.events_total, b.active_minutes,
         b.first_event_at, b.last_event_at, m.modules, a.actions,
         b.orders_created, b.bills_created, b.failures, now()
    FROM base b
    JOIN mods m ON m.employee_id = b.employee_id AND m.d = b.d
    JOIN acts a ON a.employee_id = b.employee_id AND a.d = b.d
  ON CONFLICT (employee_id, report_date) DO UPDATE SET
    company_id     = EXCLUDED.company_id,
    events_total   = EXCLUDED.events_total,
    active_minutes = EXCLUDED.active_minutes,
    first_event_at = EXCLUDED.first_event_at,
    last_event_at  = EXCLUDED.last_event_at,
    modules        = EXCLUDED.modules,
    actions        = EXCLUDED.actions,
    orders_created = EXCLUDED.orders_created,
    bills_created  = EXCLUDED.bills_created,
    failures       = EXCLUDED.failures,
    generated_at   = now();

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION rebuild_employee_daily_reports(date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rebuild_employee_daily_reports(date, date) TO service_role;

COMMIT;
