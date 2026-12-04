-- Rollback for db/2026-12-04c-task-edit-window-and-history.sql.
--
-- Drops the two writers and the history table, then the three new columns.
-- A deleted task whose deleted_at is dropped becomes visible again — nothing is
-- lost (the edits themselves were always written to the row), only the record
-- of who changed it goes with the table.

BEGIN;

DROP FUNCTION IF EXISTS delete_task_within_window(uuid, uuid, text);
DROP FUNCTION IF EXISTS update_task_details(uuid, uuid, text, jsonb);
DROP FUNCTION IF EXISTS task_edit_window_hours();
DROP TABLE IF EXISTS task_edit_history;

DROP INDEX IF EXISTS idx_tasks_not_deleted;
ALTER TABLE tasks DROP COLUMN IF EXISTS deleted_by_employee_id;
ALTER TABLE tasks DROP COLUMN IF EXISTS deleted_at;
ALTER TABLE tasks DROP COLUMN IF EXISTS updated_at;

COMMIT;
