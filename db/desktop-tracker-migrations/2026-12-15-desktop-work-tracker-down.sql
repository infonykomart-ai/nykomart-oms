-- Rollback for 2026-12-15-desktop-work-tracker.sql.
-- Drops ONLY the additive desktop-tracker tables. Existing attendance,
-- work-session, activity and daily-report data is untouched.
BEGIN;

DROP TABLE IF EXISTS employee_desktop_work_drafts;
DROP TABLE IF EXISTS desktop_agent_sync_state;
DROP TABLE IF EXISTS desktop_work_intervals;
DROP TABLE IF EXISTS desktop_activity_events;
DROP TABLE IF EXISTS desktop_approved_applications;
DROP TABLE IF EXISTS desktop_folder_requests;
DROP TABLE IF EXISTS desktop_folder_mappings;
DROP TABLE IF EXISTS desktop_tracking_consents;
DROP TABLE IF EXISTS desktop_devices;
DROP TABLE IF EXISTS desktop_tracker_settings;

COMMIT;
