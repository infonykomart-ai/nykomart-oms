-- Rollback for db/2026-12-04d-daily-log-edit-window.sql
--
-- Drops the window functions, the history table and the soft-delete columns.
-- The history rows are dropped WITH the table on purpose (they describe
-- corrections made through this feature); nothing else in the app reads it.
-- Restoring deleted reports first is the caller's decision — deleting this
-- feature cannot resurrect a row this app hid.

BEGIN;

DROP FUNCTION IF EXISTS update_submitted_daily_log(uuid, uuid, text, jsonb);
DROP FUNCTION IF EXISTS delete_submitted_daily_log(uuid, uuid, text);

DROP INDEX IF EXISTS idx_daily_work_logs_not_deleted;
ALTER TABLE daily_work_logs DROP COLUMN IF EXISTS deleted_by_employee_id;
ALTER TABLE daily_work_logs DROP COLUMN IF EXISTS deleted_at;

DROP TABLE IF EXISTS daily_log_edit_history;

COMMIT;
