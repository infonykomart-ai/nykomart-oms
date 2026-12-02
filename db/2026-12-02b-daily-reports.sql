-- 2026-12-02 — PHASE 3: employee daily reports, derived from the Phase 2 event
-- stream (one row per employee per IST day).
--
-- Why a derived table and not a live query: the daily report is read on every
-- manager dashboard open and by the payroll/productivity screens, while the
-- event log grows without bound. Rebuilding the last couple of days from the
-- events (idempotent upsert) keeps one cheap, stable row per day and can never
-- disagree with the log, because nothing is typed in by hand.
--
-- Honesty rules carried over from the plan:
--   * active_minutes counts DISTINCT MINUTES WITH ACTIVITY, capped at 1440. It
--     is not "time spent" and never pretends to be — a plain save has no
--     measured duration (duration_source = 'none' in the event log).
--   * failures counts events that recorded an error, so a day where saves were
--     failing is visible instead of silently short.
--   * page views are NOT work: they are excluded from the module/action
--     breakdown (event_source = 'page_view') so browsing cannot inflate a day.
--
-- Run after db/2026-12-02a-activity-events.sql. Reversible:
-- db/rollback/2026-12-02b-daily-reports-down.sql.

CREATE TABLE IF NOT EXISTS employee_daily_reports (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid REFERENCES companies(id),
  employee_id     uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  report_date     date NOT NULL,
  events_total    int NOT NULL DEFAULT 0,
  active_minutes  int NOT NULL DEFAULT 0,
  first_event_at  timestamptz,
  last_event_at   timestamptz,
  modules         jsonb NOT NULL DEFAULT '{}'::jsonb,
  actions         jsonb NOT NULL DEFAULT '{}'::jsonb,
  orders_created  int NOT NULL DEFAULT 0,
  bills_created   int NOT NULL DEFAULT 0,
  failures        int NOT NULL DEFAULT 0,
  generated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT employee_daily_reports_unique_day UNIQUE (employee_id, report_date),
  CONSTRAINT employee_daily_reports_nonneg CHECK (
    events_total >= 0 AND active_minutes >= 0 AND active_minutes <= 1440
    AND orders_created >= 0 AND bills_created >= 0 AND failures >= 0
  )
);

CREATE INDEX IF NOT EXISTS idx_daily_reports_date ON employee_daily_reports(report_date DESC);
CREATE INDEX IF NOT EXISTS idx_daily_reports_employee ON employee_daily_reports(employee_id, report_date DESC);
CREATE INDEX IF NOT EXISTS idx_daily_reports_company_date ON employee_daily_reports(company_id, report_date DESC);

ALTER TABLE employee_daily_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_daily_reports FORCE ROW LEVEL SECURITY;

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

COMMENT ON TABLE employee_daily_reports IS 'Phase 3 (2026-12-02). One derived row per employee per IST day, rebuilt from employee_activity_events by rebuild_employee_daily_reports(). Never typed in by hand.';
COMMENT ON COLUMN employee_daily_reports.active_minutes IS 'Distinct minutes in which the employee completed at least one action, capped at 1440. Not time spent — a plain save has no measured duration.';
COMMENT ON COLUMN employee_daily_reports.failures IS 'Actions that recorded an error that day. Page views are excluded from every count on this row.';
