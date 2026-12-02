-- 2026-12-02c — Phase 4: task lifecycle sessions, status history, duplicate guard.
--
-- Gate (docs/employee-activity-tracking.md, §7): "Task start/pause/resume/done
-- produce sessions + report rows; cancelled/reopened tasks keep history; no
-- duplicate task per source record."
--
-- The app already had a live Start/Pause timer on tasks (timer_started_at,
-- time_spent_seconds, task_daily_time_log). What it never stored was the
-- SESSION: one row per work interval, with when it started, when it ended and
-- how long it lasted. Those rows are what the daily report counts, so the
-- numbers no longer depend on someone remembering to press Pause at midnight.
--
-- Everything here is driven by TRIGGERS on tasks, not by the UI, so a session is
-- recorded no matter which path flips the timer (employee UI, admin edit, a
-- future auto-task action, or a cron repair).
--
-- Additive and reversible: db/rollback/2026-12-02c-task-sessions-down.sql.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. tasks: source identity (for auto-task de-duplication) + cancel metadata
-- ---------------------------------------------------------------------------
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS source_table text;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS source_id    uuid;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS cancel_reason text;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS reopened_count int NOT NULL DEFAULT 0;

COMMENT ON COLUMN tasks.source_table IS 'Phase 4 (2026-12-02c). Table a task was generated from (e.g. purchase_bills) — one task per source record, enforced by uniq_tasks_source. NULL for hand-assigned tasks.';
COMMENT ON COLUMN tasks.cancel_reason IS 'Phase 4. Why the task was cancelled; the full from→to trail lives in task_status_history.';

-- "no duplicate task per source record": a generated task can only ever exist
-- once for a given (company_id, source_table, source_id). Hand-assigned tasks
-- have no source_id, so the partial index leaves them alone.
--
-- 2026-12-02d — company_id joined the key. A source record belongs to one
-- company, and the same source id can legitimately exist in two companies;
-- keying on (source_table, source_id) alone made the second company's task
-- insert fail with a unique violation.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_tasks_source
  ON tasks (company_id, source_table, source_id)
  WHERE source_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. task_sessions: one row per Start→Pause/Done interval
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id     uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  company_id  uuid REFERENCES companies(id) ON DELETE SET NULL,
  started_at  timestamptz NOT NULL,
  ended_at    timestamptz,
  seconds     int NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_sessions_seconds_non_negative CHECK (seconds >= 0),
  CONSTRAINT task_sessions_ends_after_start CHECK (ended_at IS NULL OR ended_at >= started_at)
);

CREATE INDEX IF NOT EXISTS idx_task_sessions_task ON task_sessions(task_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_sessions_employee_day ON task_sessions(employee_id, started_at DESC);

-- Only one interval can be open per task at a time. This is what stops a
-- double Start (two clicks, two tabs) from producing two sessions.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_task_sessions_open
  ON task_sessions (task_id)
  WHERE ended_at IS NULL;

ALTER TABLE task_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_sessions FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE task_sessions IS
  'Phase 4 (2026-12-02c). Work intervals derived from tasks.timer_started_at by trg_tasks_sync_session. A session that ran past midnight IST stays ONE row here; task_daily_time_log remains the per-IST-day split of the same time.';

-- ---------------------------------------------------------------------------
-- 3. task_status_history: cancelled / reopened keep their trail
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_status_history (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id                uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_status            text,
  to_status              text NOT NULL,
  changed_by_employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  note                   text,
  changed_at             timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_task_status_history_task ON task_status_history(task_id, changed_at DESC);

ALTER TABLE task_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_status_history FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE task_status_history IS
  'Phase 4 (2026-12-02c). Every status change of a task, oldest first per task — the audit trail for Cancelled and Reopened.';

-- ---------------------------------------------------------------------------
-- 4. Triggers on tasks — sessions and history are written by the database
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sync_task_session()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ended timestamptz;
BEGIN
  -- Start (or restart) → open a session. The partial unique index means a
  -- duplicate Start is a no-op instead of a second open interval.
  IF NEW.timer_started_at IS NOT NULL AND OLD.timer_started_at IS DISTINCT FROM NEW.timer_started_at THEN
    INSERT INTO task_sessions (task_id, employee_id, company_id, started_at)
    VALUES (NEW.id, NEW.assigned_to_employee_id, NEW.company_id, NEW.timer_started_at)
    ON CONFLICT (task_id) WHERE ended_at IS NULL DO NOTHING;
  END IF;

  -- Pause / Done / Cancel → close whatever interval is open.
  IF OLD.timer_started_at IS NOT NULL AND NEW.timer_started_at IS NULL THEN
    v_ended := COALESCE(NEW.last_paused_at, now());
    UPDATE task_sessions
       SET ended_at = v_ended,
           seconds  = GREATEST(0, floor(extract(epoch FROM (v_ended - started_at))))::int
     WHERE task_id = NEW.id
       AND ended_at IS NULL;
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_tasks_sync_session ON tasks;
CREATE TRIGGER trg_tasks_sync_session
  AFTER UPDATE OF timer_started_at ON tasks
  FOR EACH ROW
  EXECUTE FUNCTION sync_task_session();

CREATE OR REPLACE FUNCTION log_task_status_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO task_status_history (task_id, from_status, to_status, changed_by_employee_id, note)
    VALUES (
      NEW.id,
      OLD.status,
      NEW.status,
      NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid,
      NEW.cancel_reason
    );
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_tasks_log_status ON tasks;
CREATE TRIGGER trg_tasks_log_status
  AFTER UPDATE OF status ON tasks
  FOR EACH ROW
  EXECUTE FUNCTION log_task_status_change();

-- ---------------------------------------------------------------------------
-- 5. Cancel / reopen — one place that moves the status and the clock together
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cancel_task(p_task_id uuid, p_reason text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_task tasks%ROWTYPE;
  v_elapsed int := 0;
BEGIN
  SELECT * INTO v_task FROM tasks WHERE id = p_task_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cancel_task: task % not found', p_task_id;
  END IF;
  IF v_task.status = 'Done' THEN
    RAISE EXCEPTION 'cancel_task: a completed task cannot be cancelled — reopen it first';
  END IF;

  -- Bank the running interval so cancelling never loses worked time.
  IF v_task.timer_started_at IS NOT NULL THEN
    v_elapsed := GREATEST(0, floor(extract(epoch FROM (now() - v_task.timer_started_at))))::int;
  END IF;

  UPDATE tasks
     SET status            = 'Cancelled',
         cancelled_at      = now(),
         cancel_reason     = NULLIF(btrim(p_reason), ''),
         timer_started_at  = NULL,
         last_paused_at    = CASE WHEN v_task.timer_started_at IS NOT NULL THEN now() ELSE last_paused_at END,
         time_spent_seconds = time_spent_seconds + v_elapsed
   WHERE id = p_task_id;
END;
$$;

CREATE OR REPLACE FUNCTION reopen_task(p_task_id uuid, p_reason text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_task tasks%ROWTYPE;
BEGIN
  SELECT * INTO v_task FROM tasks WHERE id = p_task_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reopen_task: task % not found', p_task_id;
  END IF;
  IF v_task.status IN ('Pending', 'In Progress') THEN
    RAISE EXCEPTION 'reopen_task: task % is already open', p_task_id;
  END IF;

  UPDATE tasks
     SET status         = CASE WHEN v_task.time_spent_seconds > 0 THEN 'In Progress' ELSE 'Pending' END,
         completed_at   = NULL,
         cancelled_at   = NULL,
         cancel_reason  = NULLIF(btrim(p_reason), ''),
         reopened_count = reopened_count + 1
   WHERE id = p_task_id;
END;
$$;

REVOKE ALL ON FUNCTION cancel_task(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION reopen_task(uuid, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 6. Daily report rows now carry the task half of the day
-- ---------------------------------------------------------------------------
ALTER TABLE employee_daily_reports ADD COLUMN IF NOT EXISTS task_seconds     int NOT NULL DEFAULT 0;
ALTER TABLE employee_daily_reports ADD COLUMN IF NOT EXISTS tasks_completed  int NOT NULL DEFAULT 0;

COMMENT ON COLUMN employee_daily_reports.task_seconds IS
  'Phase 4 (2026-12-02c). Sum of closed task_sessions that STARTED on this IST day. A session spanning midnight credits its start day here; task_daily_time_log holds the per-day split.';
COMMENT ON COLUMN employee_daily_reports.tasks_completed IS
  'Phase 4. Tasks whose completed_at falls on this IST day.';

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
  -- Phase 4: task time and completed tasks are part of the same day's report,
  -- and an employee who only worked on tasks (no tracked action) still gets a row.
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

COMMIT;
