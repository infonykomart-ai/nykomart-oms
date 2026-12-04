-- 2026-12-04d — submitted Daily Work Report edit/delete window (48 hours) +
-- edit history.
--
-- What exists today and why it is not enough:
--
--   * a submitted report (daily_work_logs.submitted_at IS NOT NULL) is frozen
--     forever — the form hides its fields and every write path carries
--     `.is("submitted_at", null)`. A genuine typo ("10" instead of "1",
--     wrong Work Type, wrong status) therefore stays wrong for good, and the
--     only escape is asking an admin to touch the database;
--   * nothing records WHO corrected a report or WHEN, so a changed figure
--     has no explanation anywhere in the app;
--   * a physical delete would erase the report an admin already counted in
--     performance, which is the opposite of an auditable correction.
--
-- Three additive pieces, no existing column changed:
--
--   1. daily_work_logs.deleted_at / deleted_by_employee_id — a delete HIDES
--      the row (soft delete) so it stops appearing in every list, aggregate
--      and export while its record and history stay;
--   2. daily_log_edit_history — one row per update/delete with the acting
--      employee's id + name, the fields that changed, and the moment;
--   3. update_submitted_daily_log() / delete_submitted_daily_log() — the only
--      writers of a correction. Both enforce the 48-hour window measured from
--      the row's OWN submitted_at (when it became a report), and both match
--      the row by employee_id, so one employee can never correct another's.
--
-- Idempotent: every statement is IF NOT EXISTS / CREATE OR REPLACE.
--
-- Additive and reversible: db/rollback/2026-12-04d-daily-log-edit-window-down.sql

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. daily_log_edit_history — one row per update/delete
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS daily_log_edit_history (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  log_id         uuid NOT NULL REFERENCES daily_work_logs(id) ON DELETE CASCADE,
  employee_id    uuid REFERENCES employees(id),
  employee_name  text NOT NULL DEFAULT '',
  action         text NOT NULL,
  changed_fields text[] NOT NULL DEFAULT '{}',
  changed_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT daily_log_edit_history_action
    CHECK (action IN ('update', 'delete'))
);

CREATE INDEX IF NOT EXISTS idx_daily_log_edit_history_log
  ON daily_log_edit_history (log_id, changed_at DESC);

-- Service-role only, exactly like the report writes it explains: the history
-- belongs to the report, and the report already carries company_id.
ALTER TABLE daily_log_edit_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE daily_log_edit_history FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE daily_log_edit_history IS
  '2026-12-04d. Who corrected a submitted Daily Work Report and when: one row per update/delete, written only by update_submitted_daily_log()/delete_submitted_daily_log() inside the 48-hour window.';

-- ---------------------------------------------------------------------------
-- 2. daily_work_logs: deleted_at / deleted_by_employee_id
-- ---------------------------------------------------------------------------
ALTER TABLE daily_work_logs ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE daily_work_logs ADD COLUMN IF NOT EXISTS deleted_by_employee_id uuid REFERENCES employees(id);

CREATE INDEX IF NOT EXISTS idx_daily_work_logs_not_deleted
  ON daily_work_logs (employee_id, log_date)
  WHERE deleted_at IS NULL;

COMMENT ON COLUMN daily_work_logs.deleted_at IS
  'Soft delete (2026-12-04d). A deleted report is hidden from every list, aggregate and export; its row and its daily_log_edit_history stay on record. Only delete_submitted_daily_log() writes it.';

-- ---------------------------------------------------------------------------
-- 3. The window itself — one function so every path uses the same 48 hours
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION daily_log_edit_window_hours()
RETURNS int
LANGUAGE sql
IMMUTABLE
AS $$ SELECT 48 $$;

COMMENT ON FUNCTION daily_log_edit_window_hours() IS
  '2026-12-04d. The correction window, in hours, measured from daily_work_logs.submitted_at.';

-- ---------------------------------------------------------------------------
-- 4. update_submitted_daily_log() — the only writer of a correction
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION update_submitted_daily_log(
  p_log_id        uuid,
  p_employee_id   uuid,
  p_employee_name text,
  p_changes       jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_log    daily_work_logs%ROWTYPE;
  v_fields text[] := '{}';
BEGIN
  SELECT * INTO v_log
    FROM daily_work_logs
   WHERE id = p_log_id AND employee_id = p_employee_id;
  IF NOT FOUND OR v_log.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'DAILY_LOG_NOT_FOUND';
  END IF;
  IF v_log.submitted_at IS NULL THEN
    RAISE EXCEPTION 'DAILY_LOG_NOT_SUBMITTED';
  END IF;
  IF now() - v_log.submitted_at > make_interval(hours => daily_log_edit_window_hours()) THEN
    RAISE EXCEPTION 'DAILY_LOG_WINDOW_CLOSED';
  END IF;
  IF p_changes IS NULL OR p_changes = '{}'::jsonb THEN
    RAISE EXCEPTION 'DAILY_LOG_NOTHING_TO_UPDATE';
  END IF;

  -- Only these fields are correctable, and only the keys the caller actually
  -- sent: a missing key keeps the stored value, an explicit empty string
  -- clears the optional column.
  IF p_changes ? 'category'               THEN v_fields := array_append(v_fields, 'category'); END IF;
  IF p_changes ? 'description'            THEN v_fields := array_append(v_fields, 'description'); END IF;
  IF p_changes ? 'target_qty'             THEN v_fields := array_append(v_fields, 'target_qty'); END IF;
  IF p_changes ? 'qty_done'               THEN v_fields := array_append(v_fields, 'qty_done'); END IF;
  IF p_changes ? 'work_status'            THEN v_fields := array_append(v_fields, 'work_status'); END IF;
  IF p_changes ? 'remark_sku'             THEN v_fields := array_append(v_fields, 'remark_sku'); END IF;
  IF p_changes ? 'priority'               THEN v_fields := array_append(v_fields, 'priority'); END IF;
  IF p_changes ? 'estimated_time_minutes' THEN v_fields := array_append(v_fields, 'estimated_time_minutes'); END IF;
  IF p_changes ? 'time_spent_seconds'     THEN v_fields := array_append(v_fields, 'time_spent_seconds'); END IF;

  IF array_length(v_fields, 1) IS NULL THEN
    RAISE EXCEPTION 'DAILY_LOG_NOTHING_TO_UPDATE';
  END IF;

  UPDATE daily_work_logs
     SET category = CASE WHEN p_changes ? 'category'
                         THEN NULLIF(btrim(p_changes->>'category'), '') ELSE category END,
         description = CASE WHEN p_changes ? 'description'
                            THEN btrim(p_changes->>'description') ELSE description END,
         target_qty = CASE WHEN p_changes ? 'target_qty'
                           THEN NULLIF(btrim(p_changes->>'target_qty'), '') ELSE target_qty END,
         qty_done = CASE WHEN p_changes ? 'qty_done'
                         THEN NULLIF(btrim(p_changes->>'qty_done'), '') ELSE qty_done END,
         -- 'Carried Forward' is a system-set terminal status: a correction may
         -- pick any normal status but never fabricate a carry-forward.
         work_status = CASE WHEN p_changes ? 'work_status'
                            THEN NULLIF(p_changes->>'work_status', '') ELSE work_status END,
         remark_sku = CASE WHEN p_changes ? 'remark_sku'
                           THEN NULLIF(btrim(p_changes->>'remark_sku'), '') ELSE remark_sku END,
         priority = CASE WHEN p_changes ? 'priority'
                         THEN COALESCE(NULLIF(p_changes->>'priority', ''), priority) ELSE priority END,
         estimated_time_minutes = CASE WHEN p_changes ? 'estimated_time_minutes'
                                       THEN NULLIF(p_changes->>'estimated_time_minutes', '')::int
                                       ELSE estimated_time_minutes END,
         -- Same 24h/row ceiling the entry form and its server action enforce.
         time_spent_seconds = CASE WHEN p_changes ? 'time_spent_seconds'
                                   THEN GREATEST(0, LEAST(24 * 60 * 60, (p_changes->>'time_spent_seconds')::int))
                                   ELSE time_spent_seconds END,
         updated_at = now()
   WHERE id = p_log_id;

  INSERT INTO daily_log_edit_history (log_id, employee_id, employee_name, action, changed_fields, changed_at)
  VALUES (p_log_id, p_employee_id, left(COALESCE(p_employee_name, ''), 120), 'update', v_fields, now());

  RETURN jsonb_build_object('changedFields', to_jsonb(v_fields), 'updatedAt', now());
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. delete_submitted_daily_log() — the only writer of a delete (soft)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION delete_submitted_daily_log(
  p_log_id        uuid,
  p_employee_id   uuid,
  p_employee_name text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_log daily_work_logs%ROWTYPE;
BEGIN
  SELECT * INTO v_log
    FROM daily_work_logs
   WHERE id = p_log_id AND employee_id = p_employee_id;
  IF NOT FOUND OR v_log.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'DAILY_LOG_NOT_FOUND';
  END IF;
  IF v_log.submitted_at IS NULL THEN
    RAISE EXCEPTION 'DAILY_LOG_NOT_SUBMITTED';
  END IF;
  IF now() - v_log.submitted_at > make_interval(hours => daily_log_edit_window_hours()) THEN
    RAISE EXCEPTION 'DAILY_LOG_WINDOW_CLOSED';
  END IF;

  UPDATE daily_work_logs
     SET deleted_at = now(),
         deleted_by_employee_id = p_employee_id,
         updated_at = now()
   WHERE id = p_log_id;

  INSERT INTO daily_log_edit_history (log_id, employee_id, employee_name, action, changed_fields, changed_at)
  VALUES (p_log_id, p_employee_id, left(COALESCE(p_employee_name, ''), 120), 'delete', '{}', now());

  RETURN jsonb_build_object('deletedAt', now());
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Permissions — service role only, exactly like every other report write
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION daily_log_edit_window_hours() FROM PUBLIC;
REVOKE ALL ON FUNCTION update_submitted_daily_log(uuid, uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION delete_submitted_daily_log(uuid, uuid, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION daily_log_edit_window_hours() TO service_role;
GRANT EXECUTE ON FUNCTION update_submitted_daily_log(uuid, uuid, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION delete_submitted_daily_log(uuid, uuid, text) TO service_role;

COMMIT;
