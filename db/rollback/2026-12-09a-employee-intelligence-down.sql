-- Rollback for db/2026-12-09a-employee-intelligence.sql
--
-- Removes ONLY what that patch added. Existing tables (tasks, employees,
-- attendance, employee_activity_events) are not dropped; only the columns and
-- triggers this patch added are removed.
--
-- Data loss: the submission, review, quality, KPI-policy, assignment-history
-- and scheduler-run rows collected after the patch are lost. Export them first
-- if they must be kept:
--   copy (select * from employee_daily_report_submissions) to stdout csv header;
--   copy (select * from employee_quality_events) to stdout csv header;
--   copy (select * from scheduler_job_runs) to stdout csv header;

BEGIN;

DROP FUNCTION IF EXISTS review_employee_daily_report(uuid, uuid, text, text);
DROP FUNCTION IF EXISTS submit_employee_daily_report(uuid, uuid, date, text);

DROP TRIGGER IF EXISTS trg_tasks_assignment_history ON tasks;
DROP TRIGGER IF EXISTS trg_tasks_original_assignee ON tasks;
DROP FUNCTION IF EXISTS log_task_assignment_change();
DROP FUNCTION IF EXISTS set_task_original_assignee();

DROP TABLE IF EXISTS task_assignment_history;
DROP TABLE IF EXISTS scheduler_job_runs;
DROP TABLE IF EXISTS employee_kpi_policies;
DROP TABLE IF EXISTS employee_quality_events;
DROP TABLE IF EXISTS employee_daily_report_review_events;
DROP TABLE IF EXISTS employee_daily_report_submissions;

ALTER TABLE tasks DROP COLUMN IF EXISTS completed_by_employee_id;
ALTER TABLE tasks DROP COLUMN IF EXISTS original_assignee_employee_id;
ALTER TABLE employees DROP COLUMN IF EXISTS date_of_leaving;

COMMIT;
