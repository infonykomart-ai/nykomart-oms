-- =====================================================================
-- Employee Activity Tracking — Phase 2 (centralised engine), 2026-12-02.
--
-- WHY: the master plan requires every meaningful employee action in the
-- OMS to produce one activity event (who / module / page / action / record
-- / start / completion / duration / status), without employees typing any
-- of it. audit_log (db/2026-08-24-audit-log.sql) already captures ~93
-- call sites, but only the completion instant and no module/page/duration,
-- so it cannot answer "how long did this take" or "who worked on what
-- today". It stays exactly as it is (the Audit Log screen keeps working);
-- this is an ADDITIVE event store next to it.
--
-- DESIGN
--   employee_activity_events : immutable log, one row per observed write.
--   activity_event_queue     : transactional outbox. The RPC below inserts
--                              the event AND its queue row in one
--                              transaction, so a committed action can never
--                              lose its event (Phase 2 hard requirement).
--   record_activity_event()  : the single write path. p_enqueue = false is
--                              used for high-volume page views, which are
--                              logged but need no derived work yet.
--
-- Nothing existing is dropped or renamed. Every statement is idempotent
-- (IF NOT EXISTS / CREATE OR REPLACE), so it is safe to re-run; the reversal
-- lives in db/down/2026-12-02a-activity-events.down.sql.
--
-- RLS: enabled + FORCE, and deliberately NO permissive policy — this table
-- is written and read only through the service-role client from
-- capability-checked server code (same trust boundary as `attendance`).
-- No anon/authenticated role can read another employee's activity through
-- the REST API even with a leaked anon key.
-- =====================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS employee_activity_events (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Idempotency: generated once by the writer and reused by every retry of
  -- the SAME event, so a retried delivery can never double-count.
  event_key        text NOT NULL UNIQUE,
  company_id       uuid REFERENCES companies(id),
  employee_id      uuid REFERENCES employees(id),
  -- Denormalized so the log stays readable after a rename/deactivation,
  -- exactly like audit_log.employee_name.
  employee_name    text NOT NULL DEFAULT '',
  department_id    uuid REFERENCES departments(id),

  module           text NOT NULL,              -- 'orders' / 'documents' / 'inventory' ...
  page_path        text,                       -- '/dashboard/orders/new'
  action_code      text NOT NULL,              -- 'orders.create', 'documents.update'
  verb             text NOT NULL,              -- create / update / delete / view
  entity_type      text,                       -- physical table, e.g. purchase_bills
  entity_id        text,
  entity_label     text,                       -- ref_no / invoice_no / CN no / name
  order_id         uuid,                       -- when the action touched a specific order
  po_ref           text,                       -- PO / RF / RG reference when known
  sku              text,

  status           text NOT NULL DEFAULT 'completed',  -- completed / failed
  event_source     text NOT NULL DEFAULT 'server_action', -- server_action / page_view / api / system
  started_at       timestamptz,                -- only when a real start exists
  completed_at     timestamptz NOT NULL DEFAULT now(),
  duration_seconds int,
  -- 'none' is honest: a bare OMS write has no measured start, and the plan
  -- forbids inventing one. 'form_open' / 'task' / 'workflow_step' once the
  -- beacon and task links supply a start.
  duration_source  text NOT NULL DEFAULT 'none',
  error_message    text,
  metadata         jsonb,
  session_key      text,                       -- per-tab key, Phase 5 sessions
  task_id          uuid REFERENCES tasks(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT employee_activity_events_duration_nonneg
    CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  CONSTRAINT employee_activity_events_verb_check
    CHECK (verb IN ('create', 'update', 'delete', 'approve', 'reject', 'issue', 'view', 'sync'))
);

COMMENT ON TABLE employee_activity_events IS
  '2026-12-02: immutable per-action activity log for the employee activity/task/productivity system. Written only by record_activity_event() from capability-checked server code. audit_log remains the human-readable audit trail; this is the measurable event stream.';
COMMENT ON COLUMN employee_activity_events.duration_source IS
  'none = no measured start (a plain write). form_open / task / workflow_step once a real start exists. Never fabricated.';

CREATE INDEX IF NOT EXISTS idx_activity_events_employee_time
  ON employee_activity_events(employee_id, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_events_company_time
  ON employee_activity_events(company_id, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_events_module_action_time
  ON employee_activity_events(module, action_code, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_events_entity
  ON employee_activity_events(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_activity_events_order
  ON employee_activity_events(order_id)
  WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_activity_events_day
  ON employee_activity_events(((completed_at AT TIME ZONE 'Asia/Kolkata')::date));

ALTER TABLE employee_activity_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_activity_events FORCE ROW LEVEL SECURITY;

-- Transactional outbox. The queue row is inserted in the SAME transaction as
-- the event, so "committed action, lost event" cannot happen; the worker
-- only decides when derived work (Phase 3 aggregation) has consumed it.
CREATE TABLE IF NOT EXISTS activity_event_queue (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id        uuid NOT NULL REFERENCES employee_activity_events(id) ON DELETE CASCADE,
  status          text NOT NULL DEFAULT 'pending',  -- pending / processed / failed
  attempts        int NOT NULL DEFAULT 0,
  last_error      text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT activity_event_queue_status_check
    CHECK (status IN ('pending', 'processed', 'failed'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_activity_queue_event_unique
  ON activity_event_queue(event_id);
CREATE INDEX IF NOT EXISTS idx_activity_queue_pending
  ON activity_event_queue(next_attempt_at)
  WHERE status IN ('pending', 'failed');

ALTER TABLE activity_event_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE activity_event_queue FORCE ROW LEVEL SECURITY;

-- ONE write path: event + outbox row commit together, or neither does.
-- Duplicate event_key returns the existing event id and enqueues nothing, so
-- a retried call is a harmless no-op (idempotency requirement).
CREATE OR REPLACE FUNCTION record_activity_event(p_event jsonb, p_enqueue boolean DEFAULT true)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
BEGIN
  INSERT INTO employee_activity_events (
    event_key, company_id, employee_id, employee_name, department_id,
    module, page_path, action_code, verb, entity_type, entity_id,
    entity_label, order_id, po_ref, sku, status, event_source,
    started_at, completed_at, duration_seconds, duration_source,
    error_message, metadata, session_key, task_id
  ) VALUES (
    p_event->>'event_key',
    NULLIF(p_event->>'company_id', '')::uuid,
    NULLIF(p_event->>'employee_id', '')::uuid,
    COALESCE(p_event->>'employee_name', ''),
    NULLIF(p_event->>'department_id', '')::uuid,
    p_event->>'module',
    NULLIF(p_event->>'page_path', ''),
    p_event->>'action_code',
    p_event->>'verb',
    NULLIF(p_event->>'entity_type', ''),
    NULLIF(p_event->>'entity_id', ''),
    NULLIF(p_event->>'entity_label', ''),
    NULLIF(p_event->>'order_id', '')::uuid,
    NULLIF(p_event->>'po_ref', ''),
    NULLIF(p_event->>'sku', ''),
    COALESCE(NULLIF(p_event->>'status', ''), 'completed'),
    COALESCE(NULLIF(p_event->>'event_source', ''), 'server_action'),
    NULLIF(p_event->>'started_at', '')::timestamptz,
    COALESCE(NULLIF(p_event->>'completed_at', '')::timestamptz, now()),
    NULLIF(p_event->>'duration_seconds', '')::int,
    COALESCE(NULLIF(p_event->>'duration_source', ''), 'none'),
    NULLIF(p_event->>'error_message', ''),
    NULLIF(p_event->'metadata', 'null'::jsonb),
    NULLIF(p_event->>'session_key', ''),
    NULLIF(p_event->>'task_id', '')::uuid
  )
  ON CONFLICT (event_key) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    SELECT id INTO v_id FROM employee_activity_events WHERE event_key = p_event->>'event_key';
    RETURN v_id;  -- duplicate delivery: already stored, nothing to enqueue
  END IF;

  IF p_enqueue THEN
    INSERT INTO activity_event_queue (event_id) VALUES (v_id)
    ON CONFLICT (event_id) DO NOTHING;
  END IF;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION record_activity_event(jsonb, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_activity_event(jsonb, boolean) TO service_role;

COMMENT ON FUNCTION record_activity_event IS
  '2026-12-02: single write path for employee_activity_events + its outbox row, in one transaction. Duplicate event_key = no-op (idempotent retry).';

-- Worker step (called by /api/cron/activity-drain). Phase 2 has no derived
-- table yet, so it verifies the event really exists and marks the queue row
-- processed; Phase 3 inserts the aggregation step here, before the update.
-- Rows are only marked failed after repeated attempts, and stay visible, so
-- a failure is a number on screen rather than a silent drop.
CREATE OR REPLACE FUNCTION drain_activity_queue(p_limit int DEFAULT 200)
RETURNS TABLE (processed int, failed int)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_processed int := 0;
  v_failed int := 0;
  r record;
BEGIN
  FOR r IN
    SELECT q.id, q.event_id, q.attempts, e.id AS exists_id
    FROM activity_event_queue q
    LEFT JOIN employee_activity_events e ON e.id = q.event_id
    WHERE q.status IN ('pending', 'failed')
      AND q.next_attempt_at <= now()
    ORDER BY q.id
    LIMIT GREATEST(p_limit, 1)
    FOR UPDATE OF q SKIP LOCKED
  LOOP
    IF r.exists_id IS NOT NULL THEN
      UPDATE activity_event_queue
         SET status = 'processed', processed_at = now(), attempts = r.attempts + 1, last_error = NULL
       WHERE id = r.id;
      v_processed := v_processed + 1;
    ELSE
      UPDATE activity_event_queue
         SET status = 'failed',
             attempts = r.attempts + 1,
             last_error = 'event row missing',
             next_attempt_at = now() + interval '5 minutes'
       WHERE id = r.id;
      v_failed := v_failed + 1;
    END IF;
  END LOOP;

  RETURN QUERY SELECT v_processed, v_failed;
END;
$$;

REVOKE ALL ON FUNCTION drain_activity_queue(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION drain_activity_queue(int) TO service_role;

COMMIT;
