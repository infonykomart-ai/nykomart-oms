-- Rollback for db/2026-12-02g-task-breaks.sql.
--
-- Restores the Phase 4 shape: the daily rollup goes back to the version from
-- 2026-12-02c (session totals only), and every Phase 5 break object is removed.
-- Dropping task_breaks discards the recorded break intervals — the accumulated
-- tasks.break_seconds column goes with them, so do not run this to "fix a
-- display bug"; it is the undo for the phase, not a reset button.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Daily rollup back to the 2026-12-02c definition (task_seconds only)
-- ---------------------------------------------------------------------------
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
  ),
  sess AS (
    SELECT employee_id,
           (started_at AT TIME ZONE 'Asia/Kolkata')::date AS d,
           (array_agg(company_id ORDER BY started_at DESC))[1] AS company_id,
           sum(seconds)::int AS task_seconds
      FROM task_sessions
     WHERE ended_at IS NOT NULL
       AND employee_id IS NOT NULL
       AND (started_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN p_from AND p_to
     GROUP BY 1, 2
  ),
  done AS (
    SELECT assigned_to_employee_id AS employee_id,
           (completed_at AT TIME ZONE 'Asia/Kolkata')::date AS d,
           (array_agg(company_id ORDER BY completed_at DESC))[1] AS company_id,
           count(*)::int AS tasks_completed
      FROM tasks
     WHERE completed_at IS NOT NULL
       AND (completed_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN p_from AND p_to
     GROUP BY 1, 2
  ),
  keys AS (
    SELECT employee_id, d FROM base
    UNION
    SELECT employee_id, d FROM sess
    UNION
    SELECT employee_id, d FROM done
  )
  INSERT INTO employee_daily_reports (
    company_id, employee_id, report_date, events_total, active_minutes,
    first_event_at, last_event_at, modules, actions,
    orders_created, bills_created, failures, task_seconds, tasks_completed, generated_at
  )
  SELECT COALESCE(b.company_id, s.company_id, dn.company_id),
         k.employee_id,
         k.d,
         COALESCE(b.events_total, 0),
         COALESCE(b.active_minutes, 0),
         b.first_event_at,
         b.last_event_at,
         COALESCE(m.modules, '{}'::jsonb),
         COALESCE(a.actions, '{}'::jsonb),
         COALESCE(b.orders_created, 0),
         COALESCE(b.bills_created, 0),
         COALESCE(b.failures, 0),
         COALESCE(s.task_seconds, 0),
         COALESCE(dn.tasks_completed, 0),
         now()
    FROM keys k
    LEFT JOIN base b  ON b.employee_id = k.employee_id AND b.d = k.d
    LEFT JOIN sess s  ON s.employee_id = k.employee_id AND s.d = k.d
    LEFT JOIN done dn ON dn.employee_id = k.employee_id AND dn.d = k.d
    LEFT JOIN mods m  ON m.employee_id = k.employee_id AND m.d = k.d
    LEFT JOIN acts a  ON a.employee_id = k.employee_id AND a.d = k.d
  ON CONFLICT (employee_id, report_date) DO UPDATE SET
    company_id      = COALESCE(EXCLUDED.company_id, employee_daily_reports.company_id),
    events_total    = EXCLUDED.events_total,
    active_minutes  = EXCLUDED.active_minutes,
    first_event_at  = EXCLUDED.first_event_at,
    last_event_at   = EXCLUDED.last_event_at,
    modules         = EXCLUDED.modules,
    actions         = EXCLUDED.actions,
    orders_created  = EXCLUDED.orders_created,
    bills_created   = EXCLUDED.bills_created,
    failures        = EXCLUDED.failures,
    task_seconds    = EXCLUDED.task_seconds,
    tasks_completed = EXCLUDED.tasks_completed,
    generated_at    = now();

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION rebuild_employee_daily_reports(date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rebuild_employee_daily_reports(date, date) TO service_role;

ALTER TABLE employee_daily_reports DROP COLUMN IF EXISTS task_worked_seconds;
ALTER TABLE employee_daily_reports DROP COLUMN IF EXISTS break_seconds;

-- ---------------------------------------------------------------------------
-- 2. Break machinery
-- ---------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_tasks_close_break ON tasks;

DROP FUNCTION IF EXISTS start_task_break(uuid);
DROP FUNCTION IF EXISTS end_task_break(uuid);
DROP FUNCTION IF EXISTS sync_task_break_on_stop();
DROP FUNCTION IF EXISTS close_open_task_break(uuid, timestamptz);

DROP TABLE IF EXISTS task_breaks;

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_break_seconds_non_negative;
ALTER TABLE tasks DROP COLUMN IF EXISTS break_seconds;

COMMIT;
