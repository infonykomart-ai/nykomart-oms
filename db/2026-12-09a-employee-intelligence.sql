-- 2026-12-09a — Employee Intelligence: report confirmation, verified quality,
-- KPI policy, task assignment history, scheduler health, leaving date.
--
-- Must run AFTER: 2026-12-02a-activity-events.sql, 2026-12-02b-daily-reports.sql,
-- 2026-12-02c-task-sessions.sql, 2026-12-04a-work-sessions-and-attendance-breaks.sql.
--
-- ADDITIVE ONLY. No existing table is renamed or dropped. The activity engine
-- (employee_activity_events) stays the one activity store; nothing here
-- duplicates it.
--
-- Honesty rules:
--   * Automatic counts are never overwritten by an employee. Remarks live on
--     the submission row, separate from the derived daily report.
--   * Quality counts only CONFIRMED events, added by an admin with a verifier.
--   * A task keeps its original assignee, its current owner and the employee
--     who actually completed it.
--   * Scheduler runs are recorded; a missing run is visible instead of silent.
--
-- Rollback: db/rollback/2026-12-09a-employee-intelligence-down.sql

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Leaving date — a date after leaving is "not applicable", not Absent.
-- ---------------------------------------------------------------------------
ALTER TABLE employees ADD COLUMN IF NOT EXISTS date_of_leaving date;

-- ---------------------------------------------------------------------------
-- 2. Daily report submission (employee confirms the automatic report)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS employee_daily_report_submissions (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id               uuid NOT NULL REFERENCES companies(id),
  employee_id              uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  report_date              date NOT NULL,
  status                   text NOT NULL DEFAULT 'draft'
                             CHECK (status IN ('draft', 'submitted', 'approved', 'returned')),
  employee_remarks         text,
  submitted_at             timestamptz,
  reviewed_by_employee_id  uuid REFERENCES employees(id),
  reviewed_at              timestamptz,
  review_note              text,
  version                  int NOT NULL DEFAULT 1,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (employee_id, report_date)
);

CREATE INDEX IF NOT EXISTS idx_daily_submissions_company_date
  ON employee_daily_report_submissions(company_id, report_date DESC, status);
CREATE INDEX IF NOT EXISTS idx_daily_submissions_employee_date
  ON employee_daily_report_submissions(employee_id, report_date DESC);

ALTER TABLE employee_daily_report_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_daily_report_submissions FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE employee_daily_report_submissions IS
  '2026-12-09a. The employee''s confirmation of the automatic daily report. Remarks are stored here, never written into the derived report.';

-- ---------------------------------------------------------------------------
-- 3. Review trail (submit / approve / return / resubmit)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS employee_daily_report_review_events (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id      uuid NOT NULL REFERENCES employee_daily_report_submissions(id) ON DELETE CASCADE,
  action             text NOT NULL CHECK (action IN ('submit', 'approve', 'return', 'resubmit')),
  actor_employee_id  uuid REFERENCES employees(id),
  note               text,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_daily_review_submission
  ON employee_daily_report_review_events(submission_id, created_at);

ALTER TABLE employee_daily_report_review_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_daily_report_review_events FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE employee_daily_report_review_events IS
  '2026-12-09a. Append-only trail for every submit / approve / return on a daily report submission.';

-- ---------------------------------------------------------------------------
-- 4. Verified quality events — only a verifier can create one.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS employee_quality_events (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id               uuid NOT NULL REFERENCES companies(id),
  employee_id              uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  event_date               date NOT NULL,
  kind                     text NOT NULL CHECK (kind IN
                             ('confirmed_error', 'correction', 'duplicate', 'reopened', 'dispatch_error')),
  source_table             text,
  source_id                text,
  note                     text,
  verified_by_employee_id  uuid NOT NULL REFERENCES employees(id),
  verified_at              timestamptz NOT NULL DEFAULT now(),
  created_at               timestamptz NOT NULL DEFAULT now()
);

-- The same confirmed mistake cannot be counted twice.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_quality_source
  ON employee_quality_events(company_id, source_table, source_id, kind)
  WHERE source_table IS NOT NULL AND source_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_quality_employee_date
  ON employee_quality_events(employee_id, event_date DESC);
CREATE INDEX IF NOT EXISTS idx_quality_company_date
  ON employee_quality_events(company_id, event_date DESC, kind);

ALTER TABLE employee_quality_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_quality_events FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE employee_quality_events IS
  '2026-12-09a. Confirmed quality events only. A normal order update or a customer-requested change must never be inserted here.';

-- ---------------------------------------------------------------------------
-- 5. KPI policy per company / department (weights are configurable)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS employee_kpi_policies (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  department_id  uuid REFERENCES departments(id),
  weights        jsonb NOT NULL DEFAULT
                   '{"output":25,"quality":30,"timeliness":20,"attendance":15,"compliance":10}'::jsonb,
  min_samples    int NOT NULL DEFAULT 5 CHECK (min_samples >= 1),
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(weights) = 'object')
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_kpi_policy_scope
  ON employee_kpi_policies(company_id, COALESCE(department_id, '00000000-0000-0000-0000-000000000000'::uuid));

ALTER TABLE employee_kpi_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_kpi_policies FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE employee_kpi_policies IS
  '2026-12-09a. Configurable scorecard weights. The app rejects a policy whose weights do not sum to 100.';

-- ---------------------------------------------------------------------------
-- 6. Task assignment history + original/current/completing employee
-- ---------------------------------------------------------------------------
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS original_assignee_employee_id uuid REFERENCES employees(id);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS completed_by_employee_id uuid REFERENCES employees(id);

UPDATE tasks
   SET original_assignee_employee_id = assigned_to_employee_id
 WHERE original_assignee_employee_id IS NULL;

UPDATE tasks
   SET completed_by_employee_id = assigned_to_employee_id
 WHERE completed_by_employee_id IS NULL
   AND completed_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS task_assignment_history (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id                 uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_employee_id        uuid REFERENCES employees(id),
  to_employee_id          uuid REFERENCES employees(id),
  changed_by_employee_id  uuid REFERENCES employees(id),
  changed_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_task_assignment_history_task
  ON task_assignment_history(task_id, changed_at DESC);

ALTER TABLE task_assignment_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_assignment_history FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE task_assignment_history IS
  '2026-12-09a. Every change of tasks.assigned_to_employee_id, so a reassigned task keeps who owned it before.';

CREATE OR REPLACE FUNCTION set_task_original_assignee()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.original_assignee_employee_id IS NULL THEN
    NEW.original_assignee_employee_id := NEW.assigned_to_employee_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tasks_original_assignee ON tasks;
CREATE TRIGGER trg_tasks_original_assignee
  BEFORE INSERT ON tasks
  FOR EACH ROW
  EXECUTE FUNCTION set_task_original_assignee();

CREATE OR REPLACE FUNCTION log_task_assignment_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid;
BEGIN
  v_actor := NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;

  IF NEW.assigned_to_employee_id IS DISTINCT FROM OLD.assigned_to_employee_id THEN
    INSERT INTO task_assignment_history (task_id, from_employee_id, to_employee_id, changed_by_employee_id)
    VALUES (NEW.id, OLD.assigned_to_employee_id, NEW.assigned_to_employee_id, v_actor);
  END IF;

  IF NEW.status = 'Done' AND NEW.completed_by_employee_id IS NULL THEN
    NEW.completed_by_employee_id := NEW.assigned_to_employee_id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tasks_assignment_history ON tasks;
CREATE TRIGGER trg_tasks_assignment_history
  BEFORE UPDATE OF assigned_to_employee_id, status ON tasks
  FOR EACH ROW
  EXECUTE FUNCTION log_task_assignment_change();

-- ---------------------------------------------------------------------------
-- 7. Scheduler health — one row per cron run.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS scheduler_job_runs (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_name       text NOT NULL,
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  status         text NOT NULL DEFAULT 'running'
                   CHECK (status IN ('running', 'success', 'failed', 'partial')),
  processed      int NOT NULL DEFAULT 0,
  failed         int NOT NULL DEFAULT 0,
  detail         jsonb,
  error_message  text
);

CREATE INDEX IF NOT EXISTS idx_scheduler_job_runs_name
  ON scheduler_job_runs(job_name, started_at DESC);

ALTER TABLE scheduler_job_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduler_job_runs FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE scheduler_job_runs IS
  '2026-12-09a. Run history for cron jobs. A missing run is visible, so "the cron works" can be checked instead of assumed.';

-- ---------------------------------------------------------------------------
-- 8. Report submit / review RPCs — one write path, atomic with the trail.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION submit_employee_daily_report(
  p_employee_id uuid,
  p_company_id  uuid,
  p_report_date date,
  p_remarks     text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_employee_id IS NULL OR p_company_id IS NULL OR p_report_date IS NULL THEN
    RAISE EXCEPTION 'submit_employee_daily_report: employee, company and date are required';
  END IF;

  -- The employee must belong to the company or have an explicit grant.
  IF NOT EXISTS (
    SELECT 1 FROM employees e
     WHERE e.id = p_employee_id
       AND e.active = true
       AND (e.company_id = p_company_id
            OR EXISTS (SELECT 1 FROM employee_company_access a
                        WHERE a.employee_id = e.id AND a.company_id = p_company_id))
  ) THEN
    RAISE EXCEPTION 'submit_employee_daily_report: employee % has no access to company %', p_employee_id, p_company_id;
  END IF;

  INSERT INTO employee_daily_report_submissions
    (company_id, employee_id, report_date, status, employee_remarks, submitted_at)
  VALUES
    (p_company_id, p_employee_id, p_report_date, 'submitted', NULLIF(btrim(p_remarks), ''), now())
  ON CONFLICT (employee_id, report_date) DO UPDATE SET
    status           = 'submitted',
    employee_remarks = EXCLUDED.employee_remarks,
    submitted_at     = now(),
    reviewed_by_employee_id = NULL,
    reviewed_at      = NULL,
    review_note      = NULL,
    version          = employee_daily_report_submissions.version + 1,
    updated_at       = now()
  RETURNING id INTO v_id;

  INSERT INTO employee_daily_report_review_events (submission_id, action, actor_employee_id, note)
  VALUES (v_id, 'submit', p_employee_id, NULLIF(btrim(p_remarks), ''));

  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION review_employee_daily_report(
  p_submission_id uuid,
  p_actor_id      uuid,
  p_action        text,
  p_note          text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sub employee_daily_report_submissions%ROWTYPE;
  v_status text;
BEGIN
  IF p_action NOT IN ('approve', 'return') THEN
    RAISE EXCEPTION 'review_employee_daily_report: action must be approve or return';
  END IF;

  SELECT * INTO v_sub FROM employee_daily_report_submissions WHERE id = p_submission_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'review_employee_daily_report: submission % not found', p_submission_id;
  END IF;
  IF v_sub.status <> 'submitted' THEN
    RAISE EXCEPTION 'review_employee_daily_report: only a submitted report can be reviewed';
  END IF;

  v_status := CASE WHEN p_action = 'approve' THEN 'approved' ELSE 'returned' END;

  UPDATE employee_daily_report_submissions
     SET status = v_status,
         reviewed_by_employee_id = p_actor_id,
         reviewed_at = now(),
         review_note = NULLIF(btrim(p_note), ''),
         updated_at = now()
   WHERE id = p_submission_id;

  INSERT INTO employee_daily_report_review_events (submission_id, action, actor_employee_id, note)
  VALUES (p_submission_id, p_action, p_actor_id, NULLIF(btrim(p_note), ''));

  RETURN p_submission_id;
END;
$$;

REVOKE ALL ON FUNCTION submit_employee_daily_report(uuid, uuid, date, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION review_employee_daily_report(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION submit_employee_daily_report(uuid, uuid, date, text) TO service_role;
GRANT EXECUTE ON FUNCTION review_employee_daily_report(uuid, uuid, text, text) TO service_role;

COMMIT;
