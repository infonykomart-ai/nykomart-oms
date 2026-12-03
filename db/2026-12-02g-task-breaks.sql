-- 2026-12-02g — Phase 5: break records on task sessions.
--
-- Gate (docs/employee-activity-tracking.md): "A task's worked time excludes its
-- breaks; a break is a stored interval (start → end), not a pause of the task
-- timer, because a pause also ends the session and would hide the break."
--
-- Two things this adds:
--
--   1. task_breaks — one row per break interval (started_at, ended_at, seconds),
--      with at most one OPEN break per task (partial unique index), so a double
--      click or two tabs cannot open two breaks.
--   2. tasks.break_seconds — the accumulated closed break time on the task, kept
--      by close_open_task_break(). Keeping it on the task means every reader
--      (task screen, performance report, daily rollup) can compute worked time
--      as time_spent_seconds - break_seconds without joining anything, and RLS
--      on tasks already covers it.
--
-- Behavioural rules, enforced in the database rather than the UI:
--
--   * a break can only start while the task's timer is running (a break without
--     a running session would be time out of nowhere);
--   * stopping the timer (Pause / Done / Cancel, or the Phase 4 automatic Done)
--     CLOSES an open break automatically — a forgotten "resume" can never leave
--     an open break that keeps counting after the work stopped;
--   * seconds are always recomputed from the two timestamps, never trusted from
--     a client;
--   * employee_daily_reports gains break_seconds and task_worked_seconds, so the
--     per-day report states worked time (sessions minus breaks), not just the
--     raw session total.
--
-- Additive and reversible: db/rollback/2026-12-02g-task-breaks-down.sql.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Accumulated break time on the task
-- ---------------------------------------------------------------------------
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS break_seconds int NOT NULL DEFAULT 0;

COMMENT ON COLUMN tasks.break_seconds IS
  'Phase 5 (2026-12-02g). Sum of CLOSED task_breaks.seconds. Worked time = time_spent_seconds - break_seconds (never below 0).';

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_break_seconds_non_negative;
ALTER TABLE tasks ADD CONSTRAINT tasks_break_seconds_non_negative CHECK (break_seconds >= 0);

-- ---------------------------------------------------------------------------
-- 2. task_breaks: one row per Start break → End break interval
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_breaks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id     uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  company_id  uuid REFERENCES companies(id) ON DELETE SET NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  ended_at    timestamptz,
  seconds     int NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_breaks_seconds_non_negative CHECK (seconds >= 0),
  CONSTRAINT task_breaks_ends_after_start CHECK (ended_at IS NULL OR ended_at >= started_at)
);

CREATE INDEX IF NOT EXISTS idx_task_breaks_task ON task_breaks(task_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_breaks_employee_day ON task_breaks(employee_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_breaks_company_day ON task_breaks(company_id, started_at DESC);

-- Only one OPEN break per task. This is what makes a duplicate Start a no-op.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_task_breaks_open
  ON task_breaks (task_id)
  WHERE ended_at IS NULL;

ALTER TABLE task_breaks ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_breaks FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE task_breaks IS
  'Phase 5 (2026-12-02g). Break intervals per task: started_at → ended_at, seconds recomputed from the timestamps. Tasks count worked time as time_spent_seconds - tasks.break_seconds.';

-- ---------------------------------------------------------------------------
-- 3. Close an open break (the one writer of ended_at/seconds/break_seconds)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION close_open_task_break(p_task_id uuid, p_ended timestamptz DEFAULT now())
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ended timestamptz := COALESCE(p_ended, now());
  v_secs  int;
BEGIN
  UPDATE task_breaks
     SET ended_at = v_ended,
         seconds  = GREATEST(0, floor(extract(epoch FROM (v_ended - started_at))))::int
   WHERE task_id = p_task_id
     AND ended_at IS NULL
  RETURNING seconds INTO v_secs;

  IF v_secs IS NULL THEN
    RETURN 0;
  END IF;

  IF v_secs > 0 THEN
    UPDATE tasks
       SET break_seconds = break_seconds + v_secs
     WHERE id = p_task_id;
  END IF;

  RETURN v_secs;
END;
$$;

REVOKE ALL ON FUNCTION close_open_task_break(uuid, timestamptz) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 4. Timer stop closes the break (Pause / Done / Cancel / auto-Done)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sync_task_break_on_stop()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF OLD.timer_started_at IS NOT NULL AND NEW.timer_started_at IS NULL THEN
    PERFORM close_open_task_break(NEW.id, COALESCE(NEW.last_paused_at, now()));
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_tasks_close_break ON tasks;
CREATE TRIGGER trg_tasks_close_break
  AFTER UPDATE OF timer_started_at ON tasks
  FOR EACH ROW
  EXECUTE FUNCTION sync_task_break_on_stop();

-- ---------------------------------------------------------------------------
-- 5. Start / end break — the only two entry points the app calls
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION start_task_break(p_task_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_task tasks%ROWTYPE;
  v_row  task_breaks%ROWTYPE;
BEGIN
  SELECT * INTO v_task FROM tasks WHERE id = p_task_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'start_task_break: task % not found', p_task_id;
  END IF;
  IF v_task.status IN ('Done', 'Cancelled') THEN
    RAISE EXCEPTION 'start_task_break: a % task cannot take a break', v_task.status;
  END IF;
  IF v_task.timer_started_at IS NULL THEN
    RAISE EXCEPTION 'start_task_break: start the task timer first — a break only exists inside a running session';
  END IF;

  INSERT INTO task_breaks (task_id, employee_id, company_id, started_at)
  VALUES (p_task_id, v_task.assigned_to_employee_id, v_task.company_id, now())
  ON CONFLICT (task_id) WHERE ended_at IS NULL DO NOTHING
  RETURNING * INTO v_row;

  IF v_row.id IS NULL THEN
    SELECT * INTO v_row FROM task_breaks WHERE task_id = p_task_id AND ended_at IS NULL;
  END IF;

  RETURN jsonb_build_object(
    'breakStartedAt', v_row.started_at,
    'breakSeconds', v_task.break_seconds
  );
END;
$$;

CREATE OR REPLACE FUNCTION end_task_break(p_task_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_closed int;
  v_total  int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tasks WHERE id = p_task_id) THEN
    RAISE EXCEPTION 'end_task_break: task % not found', p_task_id;
  END IF;

  v_closed := close_open_task_break(p_task_id, now());

  SELECT break_seconds INTO v_total FROM tasks WHERE id = p_task_id;

  RETURN jsonb_build_object(
    'closedSeconds', v_closed,
    'breakSeconds', COALESCE(v_total, 0),
    'breakStartedAt', NULL
  );
END;
$$;

REVOKE ALL ON FUNCTION start_task_break(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION end_task_break(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION start_task_break(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION end_task_break(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 6. Daily report rows: breaks and worked time next to the session total
-- ---------------------------------------------------------------------------
ALTER TABLE employee_daily_reports ADD COLUMN IF NOT EXISTS break_seconds        int NOT NULL DEFAULT 0;
ALTER TABLE employee_daily_reports ADD COLUMN IF NOT EXISTS task_worked_seconds  int NOT NULL DEFAULT 0;

COMMENT ON COLUMN employee_daily_reports.break_seconds IS
  'Phase 5 (2026-12-02g). Sum of closed task_breaks that STARTED on this IST day.';
COMMENT ON COLUMN employee_daily_reports.task_worked_seconds IS
  'Phase 5. task_seconds minus break_seconds, floored at 0 — the honest "worked on tasks" figure for the day.';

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
  -- Phase 5: break time that STARTED on the same IST day, so the day's worked
  -- figure is sessions minus breaks and never credits a break to another day.
  brk AS (
    SELECT employee_id,
           (started_at AT TIME ZONE 'Asia/Kolkata')::date AS d,
           (array_agg(company_id ORDER BY started_at DESC))[1] AS company_id,
           sum(seconds)::int AS break_seconds
      FROM task_breaks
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
    SELECT employee_id, d FROM brk
    UNION
    SELECT employee_id, d FROM done
  )
  INSERT INTO employee_daily_reports (
    company_id, employee_id, report_date, events_total, active_minutes,
    first_event_at, last_event_at, modules, actions,
    orders_created, bills_created, failures, task_seconds, break_seconds,
    task_worked_seconds, tasks_completed, generated_at
  )
  SELECT COALESCE(b.company_id, s.company_id, bk.company_id, dn.company_id),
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
         COALESCE(bk.break_seconds, 0),
         GREATEST(0, COALESCE(s.task_seconds, 0) - COALESCE(bk.break_seconds, 0)),
         COALESCE(dn.tasks_completed, 0),
         now()
    FROM keys k
    LEFT JOIN base b  ON b.employee_id = k.employee_id AND b.d = k.d
    LEFT JOIN sess s  ON s.employee_id = k.employee_id AND s.d = k.d
    LEFT JOIN brk bk  ON bk.employee_id = k.employee_id AND bk.d = k.d
    LEFT JOIN done dn ON dn.employee_id = k.employee_id AND dn.d = k.d
    LEFT JOIN mods m  ON m.employee_id = k.employee_id AND m.d = k.d
    LEFT JOIN acts a  ON a.employee_id = k.employee_id AND a.d = k.d
  ON CONFLICT (employee_id, report_date) DO UPDATE SET
    company_id          = COALESCE(EXCLUDED.company_id, employee_daily_reports.company_id),
    events_total        = EXCLUDED.events_total,
    active_minutes      = EXCLUDED.active_minutes,
    first_event_at      = EXCLUDED.first_event_at,
    last_event_at       = EXCLUDED.last_event_at,
    modules             = EXCLUDED.modules,
    actions             = EXCLUDED.actions,
    orders_created      = EXCLUDED.orders_created,
    bills_created       = EXCLUDED.bills_created,
    failures            = EXCLUDED.failures,
    task_seconds        = EXCLUDED.task_seconds,
    break_seconds       = EXCLUDED.break_seconds,
    task_worked_seconds = EXCLUDED.task_worked_seconds,
    tasks_completed     = EXCLUDED.tasks_completed,
    generated_at        = now();

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION rebuild_employee_daily_reports(date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rebuild_employee_daily_reports(date, date) TO service_role;

COMMIT;
