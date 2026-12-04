-- 2026-12-04c — task edit/delete window (48 hours) + edit history.
--
-- What exists today and why it is not enough:
--
--   * `tasks` records created_at but nothing records WHO changed a task or
--     WHEN, so "kisne kab edit kiya" has no answer anywhere in the app;
--   * there is no edit and no delete at all: a wrong category/priority/
--     deadline stays wrong forever, and the only escape is Cancel → Reopen;
--   * a delete that physically removed the row would erase that history too,
--     which is the opposite of what the owner asked for.
--
-- Three additive pieces, no existing column changed:
--
--   1. tasks.updated_at / deleted_at / deleted_by_employee_id — an edit
--      stamps the time, and a delete HIDES the row (soft delete) so its
--      history is never destroyed;
--   2. task_edit_history — one row per update/delete with the acting
--      employee's id + name, the fields that changed, and the moment;
--   3. update_task_details() / delete_task_within_window() — the only
--      writers of an edit/delete. Both enforce the 48-hour window from the
--      row's OWN created_at, so a back-dated task's window counts from that
--      back date, never from "today".
--
-- Idempotent: every statement is IF NOT EXISTS / CREATE OR REPLACE, and the
-- backfill only touches rows no edit has stamped.
--
-- Additive and reversible: db/rollback/2026-12-04c-task-edit-window-and-history-down.sql

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. task_edit_history — one row per update/delete
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_edit_history (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id        uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  employee_id    uuid REFERENCES employees(id),
  employee_name  text NOT NULL DEFAULT '',
  action         text NOT NULL,
  changed_fields text[] NOT NULL DEFAULT '{}',
  changed_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_edit_history_action
    CHECK (action IN ('update', 'delete'))
);

CREATE INDEX IF NOT EXISTS idx_task_edit_history_task
  ON task_edit_history (task_id, changed_at DESC);

-- Deliberately no company_id: the history belongs to the task, and the task
-- already carries it. The table is service-role only (no policies), exactly
-- like the task tables written by these actions.
ALTER TABLE task_edit_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_edit_history FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE task_edit_history IS
  'Phase 5 follow-up (2026-12-04c). Who changed a task and when: one row per update/delete, written only by update_task_details()/delete_task_within_window() inside the 48-hour window.';

-- ---------------------------------------------------------------------------
-- 2. tasks: updated_at / deleted_at / deleted_by_employee_id
-- ---------------------------------------------------------------------------
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS deleted_by_employee_id uuid REFERENCES employees(id);

-- A row that predates this file got updated_at = now() from the default, which
-- is not an edit. Stamp it with its own creation time instead — but only when
-- no edit has already stamped it (so re-running this file never overwrites a
-- real edit).
UPDATE tasks t
   SET updated_at = t.created_at
 WHERE t.updated_at > t.created_at
   AND NOT EXISTS (
     SELECT 1 FROM task_edit_history h
      WHERE h.task_id = t.id AND h.action = 'update'
   );

CREATE INDEX IF NOT EXISTS idx_tasks_not_deleted
  ON tasks (assigned_to_employee_id, created_at)
  WHERE deleted_at IS NULL;

COMMENT ON COLUMN tasks.deleted_at IS
  'Soft delete (2026-12-04c). A deleted task is hidden from every list; its row and its task_edit_history stay on record. Only delete_task_within_window() writes it.';

-- ---------------------------------------------------------------------------
-- 3. The window itself — one function so every path uses the same 48 hours
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION task_edit_window_hours()
RETURNS int
LANGUAGE sql
IMMUTABLE
AS $$ SELECT 48 $$;

COMMENT ON FUNCTION task_edit_window_hours() IS
  '2026-12-04c. The edit/delete window, in hours, measured from tasks.created_at (so a back-dated task counts from its back date).';

-- ---------------------------------------------------------------------------
-- 4. update_task_details() — the only writer of an edit
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION update_task_details(
  p_task_id      uuid,
  p_employee_id  uuid,
  p_employee_name text,
  p_changes      jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_task   tasks%ROWTYPE;
  v_fields text[] := '{}';
BEGIN
  SELECT * INTO v_task FROM tasks WHERE id = p_task_id;
  IF NOT FOUND OR v_task.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'TASK_NOT_FOUND';
  END IF;
  IF now() - v_task.created_at > make_interval(hours => task_edit_window_hours()) THEN
    RAISE EXCEPTION 'TASK_EDIT_WINDOW_CLOSED';
  END IF;
  IF p_changes IS NULL OR p_changes = '{}'::jsonb THEN
    RAISE EXCEPTION 'TASK_NOTHING_TO_UPDATE';
  END IF;

  -- Only these fields are editable, and only the keys the caller actually
  -- sent: a missing key keeps the stored value, an explicit empty string
  -- clears the optional column.
  IF p_changes ? 'description' THEN v_fields := array_append(v_fields, 'description'); END IF;
  IF p_changes ? 'category'    THEN v_fields := array_append(v_fields, 'category'); END IF;
  IF p_changes ? 'priority'    THEN v_fields := array_append(v_fields, 'priority'); END IF;
  IF p_changes ? 'deadline'    THEN v_fields := array_append(v_fields, 'deadline'); END IF;
  IF p_changes ? 'website'     THEN v_fields := array_append(v_fields, 'website'); END IF;

  IF array_length(v_fields, 1) IS NULL THEN
    RAISE EXCEPTION 'TASK_NOTHING_TO_UPDATE';
  END IF;

  UPDATE tasks
     SET description = COALESCE(NULLIF(p_changes->>'description', ''), description),
         category    = CASE WHEN p_changes ? 'category' THEN NULLIF(p_changes->>'category', '') ELSE category END,
         priority    = COALESCE(NULLIF(p_changes->>'priority', ''), priority),
         deadline    = CASE WHEN p_changes ? 'deadline' THEN NULLIF(p_changes->>'deadline', '')::date ELSE deadline END,
         website     = CASE WHEN p_changes ? 'website' THEN NULLIF(p_changes->>'website', '') ELSE website END,
         updated_at  = now()
   WHERE id = p_task_id;

  INSERT INTO task_edit_history (task_id, employee_id, employee_name, action, changed_fields, changed_at)
  VALUES (p_task_id, p_employee_id, left(COALESCE(p_employee_name, ''), 120), 'update', v_fields, now());

  RETURN jsonb_build_object(
    'updatedAt', now(),
    'changedFields', to_jsonb(v_fields)
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. delete_task_within_window() — the only writer of a delete (soft)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION delete_task_within_window(
  p_task_id       uuid,
  p_employee_id   uuid,
  p_employee_name text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_task tasks%ROWTYPE;
BEGIN
  SELECT * INTO v_task FROM tasks WHERE id = p_task_id;
  IF NOT FOUND OR v_task.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'TASK_NOT_FOUND';
  END IF;
  IF now() - v_task.created_at > make_interval(hours => task_edit_window_hours()) THEN
    RAISE EXCEPTION 'TASK_DELETE_WINDOW_CLOSED';
  END IF;

  UPDATE tasks
     SET deleted_at = now(),
         deleted_by_employee_id = p_employee_id,
         updated_at = now()
   WHERE id = p_task_id;

  INSERT INTO task_edit_history (task_id, employee_id, employee_name, action, changed_fields, changed_at)
  VALUES (p_task_id, p_employee_id, left(COALESCE(p_employee_name, ''), 120), 'delete', '{}', now());

  RETURN jsonb_build_object('deletedAt', now());
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Permissions — service role only, exactly like every other task write
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION task_edit_window_hours() FROM PUBLIC;
REVOKE ALL ON FUNCTION update_task_details(uuid, uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION delete_task_within_window(uuid, uuid, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION task_edit_window_hours() TO service_role;
GRANT EXECUTE ON FUNCTION update_task_details(uuid, uuid, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION delete_task_within_window(uuid, uuid, text) TO service_role;

COMMIT;
