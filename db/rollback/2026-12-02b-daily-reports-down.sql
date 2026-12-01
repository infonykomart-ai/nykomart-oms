-- Rollback for db/2026-12-02b-daily-reports.sql (Phase 3).
-- The derived rows are disposable: they are rebuilt from
-- employee_activity_events (Phase 2), which this file does NOT touch.
DROP FUNCTION IF EXISTS rebuild_employee_daily_reports(date, date);
DROP TABLE IF EXISTS employee_daily_reports;
