-- Rollback for db/2026-12-02d-auto-tasks.sql (Phase 4 auto tasks).
-- The tasks the function already generated stay in the task list — deleting
-- them here would destroy work an employee may already have logged time against.
BEGIN;
DROP FUNCTION IF EXISTS sync_auto_tasks();
COMMIT;
