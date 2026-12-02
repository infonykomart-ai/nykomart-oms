-- Rollback for db/2026-12-02a-activity-events.sql (Phase 2).
--
-- Kept OUT of db/ root on purpose: the migration manifest and the admin
-- migrations panel only read db/*.sql one-time patches, and a rollback is not
-- a patch to apply forward. Run this by hand only if Phase 2 has to be
-- withdrawn; it drops ONLY the objects that file created, so no existing
-- table, column or function from before 2026-12-02 is touched.
--
-- Data note: dropping these tables deletes the activity history they hold.
-- Take a backup (pg_dump of the two tables) first if the data is worth keeping.
--
-- After running this, the app keeps working: every write is unaffected, the
-- Activity Log screen shows an explanatory error instead of rows, and the
-- drain route reports the missing function.

BEGIN;

DROP FUNCTION IF EXISTS drain_activity_queue(int);
DROP FUNCTION IF EXISTS record_activity_event(jsonb, boolean);

DROP TABLE IF EXISTS activity_event_queue;
DROP TABLE IF EXISTS employee_activity_events;

COMMIT;
