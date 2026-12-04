-- 2026-12-04a — Phase 5: work sessions + attendance breaks.
--
-- Gate (docs/employee-activity-tracking.md, Phase 5): "20 login/logout/break/
-- leave scenarios reproduce the specified attendance values, including missing
-- logout recovery and multi-tab".
--
-- What exists today and why it is not enough:
--
--   * `attendance` holds ONE row per employee per day (punch_in / punch_out).
--     It cannot say WHEN the employee actually worked inside that span, so a
--     12-hour punch with a 5-hour gap reads as 12 hours of work.
--   * Breaks are two constants in src/lib/attendance/work-hours.ts (30 min
--     lunch + 15 min tea) — invented numbers, not recorded data. The Phase 1
--     document's decision was explicit: add a Break/Resume control, never
--     infer breaks from idle.
--
-- Two additive tables, no change to `attendance` itself:
--
--   1. employee_work_sessions — one row per login per TAB (session_key from
--      sessionStorage, unique per employee), last_seen_at refreshed by a
--      throttled heartbeat. A crashed tab is closed at its LAST heartbeat,
--      never at the moment someone notices — that is the honest
--      "missing logout" recovery.
--   2. attendance_breaks — one row per Break → Resume interval, at most one
--      OPEN break per employee (partial unique index), so a double click or
--      two tabs cannot open two breaks.
--
-- Behaviour enforced in the database, not the UI:
--
--   * a break can only start inside an open day (punch_in set, punch_out not);
--   * punching out CLOSES an open break automatically, so a forgotten Resume
--     can never keep counting after the day ended;
--   * seconds are always recomputed from the two timestamps, never trusted
--     from a client;
--   * `close_stale_work_sessions()` ends an idle session at its last
--     heartbeat with reason 'idle' — no time is invented after the last seen.
--
-- Net working time is NOT stored here: it is derived on read by
-- src/lib/attendance/work-session.ts (merged session spans minus merged break
-- spans, floored at 0), so two tabs' overlapping sessions can never be
-- counted twice.
--
-- Additive and reversible: db/rollback/2026-12-04a-work-sessions-and-attendance-breaks-down.sql.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. employee_work_sessions — one row per login per tab
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS employee_work_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id  uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  company_id   uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  session_key  text NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  ended_at     timestamptz,
  end_reason   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT employee_work_sessions_ends_after_start
    CHECK (ended_at IS NULL OR ended_at >= started_at),
  CONSTRAINT employee_work_sessions_seen_after_start
    CHECK (last_seen_at >= started_at),
  CONSTRAINT employee_work_sessions_end_reason
    CHECK (end_reason IS NULL OR end_reason IN ('logout', 'idle', 'missing_out'))
);

-- One row per employee per tab key: a repeated start (reload, retry, two
-- clicks) refreshes the row instead of creating a second session.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_work_sessions_key
  ON employee_work_sessions (employee_id, session_key);
CREATE INDEX IF NOT EXISTS idx_work_sessions_employee_day
  ON employee_work_sessions (employee_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_sessions_company_day
  ON employee_work_sessions (company_id, started_at DESC);
-- The stale sweep's own hot path: open sessions nobody has touched.
CREATE INDEX IF NOT EXISTS idx_work_sessions_open
  ON employee_work_sessions (last_seen_at)
  WHERE ended_at IS NULL;

ALTER TABLE employee_work_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_work_sessions FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE employee_work_sessions IS
  'Phase 5 (2026-12-04a). One row per login per tab: started_at → ended_at (or last_seen_at when the tab vanished). Worked time is derived, never stored.';

-- ---------------------------------------------------------------------------
-- 2. attendance_breaks — one row per Break → Resume interval
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS attendance_breaks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id     uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  company_id      uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  attendance_date date NOT NULL,
  started_at      timestamptz NOT NULL DEFAULT now(),
  ended_at        timestamptz,
  seconds         int NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT attendance_breaks_seconds_non_negative CHECK (seconds >= 0),
  CONSTRAINT attendance_breaks_ends_after_start
    CHECK (ended_at IS NULL OR ended_at >= started_at)
);

CREATE INDEX IF NOT EXISTS idx_attendance_breaks_employee_day
  ON attendance_breaks (employee_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_attendance_breaks_company_day
  ON attendance_breaks (company_id, started_at DESC);

-- Only one OPEN break per employee — this is what makes a duplicate Break
-- click a no-op instead of a second break.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_attendance_breaks_open
  ON attendance_breaks (employee_id)
  WHERE ended_at IS NULL;

ALTER TABLE attendance_breaks ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_breaks FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE attendance_breaks IS
  'Phase 5 (2026-12-04a). Break intervals inside a working day: started_at → ended_at, seconds recomputed from the timestamps. Replaces the invented 30+15 minute constants in work-hours.ts.';

-- ---------------------------------------------------------------------------
-- 2b. company_id NOT NULL — idempotent
--
-- The first version of this migration created company_id NULLABLE, which the
-- RLS company-scope audit (src/lib/security/rls-company-scope.test.ts) rejects:
-- every table that carries company_id must scope by it. A database that already
-- ran that version therefore needs the fix applied, and re-running this file must
-- not fail on a database that is already correct (SET NOT NULL is a no-op then).
-- Existing rows are backfilled from the employee's own company first; the RPCs
-- above already COALESCE(p_company_id, employee's company), so no insert breaks.
-- ---------------------------------------------------------------------------
UPDATE employee_work_sessions s
   SET company_id = e.company_id
  FROM employees e
 WHERE e.id = s.employee_id
   AND s.company_id IS NULL;

UPDATE attendance_breaks b
   SET company_id = e.company_id
  FROM employees e
 WHERE e.id = b.employee_id
   AND b.company_id IS NULL;

ALTER TABLE employee_work_sessions ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE attendance_breaks ALTER COLUMN company_id SET NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. Sessions — start / heartbeat / end (the only writers)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION start_work_session(
  p_employee_id uuid,
  p_company_id  uuid,
  p_session_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_key text := left(trim(COALESCE(p_session_key, '')), 80);
  v_row employee_work_sessions%ROWTYPE;
BEGIN
  IF v_key = '' THEN
    RAISE EXCEPTION 'start_work_session: a session key is required';
  END IF;

  -- company_id is NOT NULL (the RLS company-scope loop covers every NOT NULL
  -- company table automatically): fall back to the employee's own company when
  -- the caller has no current-company cookie, so a heartbeat never fails.
  INSERT INTO employee_work_sessions (employee_id, company_id, session_key, started_at, last_seen_at)
  VALUES (
    p_employee_id,
    COALESCE(p_company_id, (SELECT e.company_id FROM employees e WHERE e.id = p_employee_id)),
    v_key,
    now(),
    now()
  )
  ON CONFLICT (employee_id, session_key) DO UPDATE
     SET last_seen_at = now()
   WHERE employee_work_sessions.ended_at IS NULL
  RETURNING * INTO v_row;

  -- A CLOSED session is never reopened or moved by a late start (a reload of
  -- an ended tab keeps the stored span) — read it back instead.
  IF v_row.id IS NULL THEN
    SELECT * INTO v_row
      FROM employee_work_sessions
     WHERE employee_id = p_employee_id AND session_key = v_key;
  END IF;

  RETURN jsonb_build_object(
    'startedAt', v_row.started_at,
    'lastSeenAt', v_row.last_seen_at,
    'endedAt', v_row.ended_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION touch_work_session(p_employee_id uuid, p_session_key text)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_key  text := left(trim(COALESCE(p_session_key, '')), 80);
  v_seen timestamptz;
BEGIN
  IF v_key = '' THEN
    RAISE EXCEPTION 'touch_work_session: a session key is required';
  END IF;

  UPDATE employee_work_sessions
     SET last_seen_at = GREATEST(last_seen_at, now())
   WHERE employee_id = p_employee_id
     AND session_key = v_key
     AND ended_at IS NULL
  RETURNING last_seen_at INTO v_seen;

  RETURN v_seen; -- NULL when the session is already closed: nothing to move
END;
$$;

CREATE OR REPLACE FUNCTION end_work_session(
  p_employee_id uuid,
  p_session_key  text,
  p_reason       text DEFAULT 'logout'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_key    text := left(trim(COALESCE(p_session_key, '')), 80);
  v_reason text := COALESCE(NULLIF(trim(p_reason), ''), 'logout');
  v_row    employee_work_sessions%ROWTYPE;
BEGIN
  IF v_reason NOT IN ('logout', 'idle', 'missing_out') THEN
    RAISE EXCEPTION 'end_work_session: unknown reason %', v_reason;
  END IF;

  UPDATE employee_work_sessions
     SET ended_at = GREATEST(now(), started_at),
         end_reason = v_reason
   WHERE employee_id = p_employee_id
     AND session_key = v_key
     AND ended_at IS NULL
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'ended', v_row.id IS NOT NULL,
    'endedAt', v_row.ended_at,
    'endReason', v_row.end_reason
  );
END;
$$;

/**
 * Missing-logout recovery: an open session nobody has touched for the idle
 * threshold ends at its LAST heartbeat, never at "now" — the gap after the last
 * heartbeat is not work and must not be counted as it.
 */
CREATE OR REPLACE FUNCTION close_stale_work_sessions(p_idle_seconds int DEFAULT 900)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows int := 0;
BEGIN
  UPDATE employee_work_sessions
     SET ended_at = GREATEST(last_seen_at, started_at),
         end_reason = 'idle'
   WHERE ended_at IS NULL
     AND last_seen_at < now() - make_interval(secs => GREATEST(60, COALESCE(p_idle_seconds, 900)));

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Attendance breaks — start / end (the only two entry points the app calls)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION close_open_attendance_break(p_employee_id uuid, p_ended timestamptz DEFAULT now())
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ended timestamptz := COALESCE(p_ended, now());
  v_secs  int;
BEGIN
  UPDATE attendance_breaks
     SET ended_at = GREATEST(v_ended, started_at),
         seconds  = GREATEST(0, floor(extract(epoch FROM (GREATEST(v_ended, started_at) - started_at))))::int
   WHERE employee_id = p_employee_id
     AND ended_at IS NULL
  RETURNING seconds INTO v_secs;

  RETURN COALESCE(v_secs, 0);
END;
$$;

CREATE OR REPLACE FUNCTION start_attendance_break(p_employee_id uuid, p_company_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_day date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_att attendance%ROWTYPE;
  v_row attendance_breaks%ROWTYPE;
BEGIN
  SELECT * INTO v_att
    FROM attendance
   WHERE employee_id = p_employee_id
     AND attendance_date = v_day;

  IF NOT FOUND OR v_att.punch_in IS NULL THEN
    RAISE EXCEPTION 'start_attendance_break: punch in first — a break only exists inside a working day';
  END IF;
  IF v_att.punch_out IS NOT NULL THEN
    RAISE EXCEPTION 'start_attendance_break: today is already punched out';
  END IF;

  INSERT INTO attendance_breaks (employee_id, company_id, attendance_date, started_at)
  VALUES (
    p_employee_id,
    COALESCE(p_company_id, (SELECT e.company_id FROM employees e WHERE e.id = p_employee_id)),
    v_day,
    now()
  )
  ON CONFLICT (employee_id) WHERE ended_at IS NULL DO NOTHING
  RETURNING * INTO v_row;

  IF v_row.id IS NULL THEN
    SELECT * INTO v_row FROM attendance_breaks WHERE employee_id = p_employee_id AND ended_at IS NULL;
  END IF;

  RETURN jsonb_build_object('breakStartedAt', v_row.started_at, 'onBreak', true);
END;
$$;

CREATE OR REPLACE FUNCTION end_attendance_break(p_employee_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_closed int;
BEGIN
  v_closed := close_open_attendance_break(p_employee_id, now());
  RETURN jsonb_build_object('closedSeconds', v_closed, 'onBreak', false);
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Punching out closes an open break (a forgotten Resume cannot keep going)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sync_attendance_break_on_punch_out()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.punch_out IS NOT NULL AND OLD.punch_out IS NULL THEN
    PERFORM close_open_attendance_break(NEW.employee_id, NEW.punch_out);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_attendance_close_break ON attendance;
CREATE TRIGGER trg_attendance_close_break
  AFTER UPDATE OF punch_out ON attendance
  FOR EACH ROW
  EXECUTE FUNCTION sync_attendance_break_on_punch_out();

-- ---------------------------------------------------------------------------
-- 6. Permissions — service role only, exactly like the activity tables
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION start_work_session(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION touch_work_session(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION end_work_session(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION close_stale_work_sessions(int) FROM PUBLIC;
REVOKE ALL ON FUNCTION close_open_attendance_break(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION start_attendance_break(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION end_attendance_break(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION start_work_session(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION touch_work_session(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION end_work_session(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION close_stale_work_sessions(int) TO service_role;
GRANT EXECUTE ON FUNCTION close_open_attendance_break(uuid, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION start_attendance_break(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION end_attendance_break(uuid) TO service_role;

COMMIT;
