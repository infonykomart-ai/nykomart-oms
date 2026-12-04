-- Rollback for db/2026-12-04a-work-sessions-and-attendance-breaks.sql (Phase 5).
-- Removes exactly what that file added: the trigger, the functions and the two
-- tables (`attendance` itself was never altered). Nothing else is touched.
BEGIN;

DROP TRIGGER IF EXISTS trg_attendance_close_break ON attendance;
DROP FUNCTION IF EXISTS sync_attendance_break_on_punch_out();

DROP FUNCTION IF EXISTS end_attendance_break(uuid);
DROP FUNCTION IF EXISTS start_attendance_break(uuid, uuid);
DROP FUNCTION IF EXISTS close_open_attendance_break(uuid, timestamptz);

DROP FUNCTION IF EXISTS close_stale_work_sessions(int);
DROP FUNCTION IF EXISTS end_work_session(uuid, text, text);
DROP FUNCTION IF EXISTS touch_work_session(uuid, text);
DROP FUNCTION IF EXISTS start_work_session(uuid, uuid, text);

DROP TABLE IF EXISTS attendance_breaks;
DROP TABLE IF EXISTS employee_work_sessions;

COMMIT;
