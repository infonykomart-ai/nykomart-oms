-- Rollback for db/2026-12-17b-employee-notifications.sql.
-- Drops only the new notification tables/function; existing tables are untouched.
-- Take a backup before running. Safe to re-run.

BEGIN;
DROP FUNCTION IF EXISTS claim_due_task_reminders(int);
DROP TABLE IF EXISTS notification_deliveries;
DROP TABLE IF EXISTS employee_notifications;
DROP TABLE IF EXISTS notification_settings;
DROP TABLE IF EXISTS notification_policies;
COMMIT;
