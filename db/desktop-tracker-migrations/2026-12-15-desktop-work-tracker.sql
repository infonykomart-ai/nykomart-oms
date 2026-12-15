-- 2026-12-15 — NYKO MART Windows Work Tracker (desktop agent).
--
-- ADDITIVE ONLY. Existing attendance, work sessions, daily reports and the
-- activity engine are untouched. Desktop clients never write these tables
-- directly: authenticated OMS APIs (src/app/api/desktop/*) use the service
-- role after verifying the device credential and employee-device ownership.
--
-- Privacy rules enforced by schema + API:
--   * No file contents, keystrokes, clipboard, screenshots or passwords.
--   * Only administrator-approved folder mappings are accepted.
--   * Raw observations and generated drafts stay separate from the employee's
--     submitted daily report (submit_employee_daily_report RPC is reused).
--
-- Rollback: db/desktop-tracker-migrations/2026-12-15-desktop-work-tracker-down.sql

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Per-company tracker policy
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS desktop_tracker_settings (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  idle_threshold_seconds  int NOT NULL DEFAULT 300 CHECK (idle_threshold_seconds BETWEEN 30 AND 3600),
  heartbeat_seconds       int NOT NULL DEFAULT 60 CHECK (heartbeat_seconds BETWEEN 15 AND 600),
  foreground_check_seconds int NOT NULL DEFAULT 15 CHECK (foreground_check_seconds BETWEEN 5 AND 120),
  sync_interval_seconds   int NOT NULL DEFAULT 60 CHECK (sync_interval_seconds BETWEEN 15 AND 900),
  pause_allowed           boolean NOT NULL DEFAULT true,
  active                  boolean NOT NULL DEFAULT true,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id)
);

-- ---------------------------------------------------------------------------
-- 2. Registered devices
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS desktop_devices (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id        uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  company_id         uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  device_name        text NOT NULL,
  device_type        text NOT NULL DEFAULT 'office' CHECK (device_type IN ('office', 'personal')),
  os_version         text,
  app_version        text,
  credential_hash    text NOT NULL UNIQUE,
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'revoked')),
  tracking_state     text NOT NULL DEFAULT 'stopped' CHECK (tracking_state IN ('active', 'paused', 'stopped')),
  consent_at         timestamptz,
  last_heartbeat_at  timestamptz,
  revoked_at         timestamptz,
  revoked_by_employee_id uuid REFERENCES employees(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_desktop_devices_employee ON desktop_devices(employee_id, status);
CREATE INDEX IF NOT EXISTS idx_desktop_devices_company ON desktop_devices(company_id, status);

-- ---------------------------------------------------------------------------
-- 3. Consent history
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS desktop_tracking_consents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id     uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  device_id       uuid NOT NULL REFERENCES desktop_devices(id) ON DELETE CASCADE,
  consent_version text NOT NULL,
  consent_status  text NOT NULL CHECK (consent_status IN ('granted', 'revoked')),
  consented_at    timestamptz,
  revoked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_desktop_consents_employee ON desktop_tracking_consents(employee_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 4. Administrator-approved folder mappings + employee folder requests
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS desktop_folder_mappings (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id          uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  device_id            uuid REFERENCES desktop_devices(id) ON DELETE SET NULL,
  folder_display_name  text NOT NULL,
  approved_path        text NOT NULL,
  project_id           uuid,
  department_id        uuid REFERENCES departments(id) ON DELETE SET NULL,
  approval_status      text NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('pending', 'approved', 'rejected', 'removed')),
  assigned_by          uuid REFERENCES employees(id),
  approved_by          uuid REFERENCES employees(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_desktop_folder_employee_path
  ON desktop_folder_mappings(employee_id, lower(approved_path))
  WHERE approval_status <> 'removed';

CREATE INDEX IF NOT EXISTS idx_desktop_folder_mappings_employee
  ON desktop_folder_mappings(employee_id, approval_status);

CREATE TABLE IF NOT EXISTS desktop_folder_requests (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id    uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  device_id      uuid REFERENCES desktop_devices(id) ON DELETE SET NULL,
  requested_path text NOT NULL,
  reason         text,
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by    uuid REFERENCES employees(id),
  reviewed_at    timestamptz,
  review_note    text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_desktop_folder_requests_company
  ON desktop_folder_requests(company_id, status, created_at DESC);

-- ---------------------------------------------------------------------------
-- 5. Approved application policy
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS desktop_approved_applications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  application_name text NOT NULL,
  executable_name text NOT NULL,
  active          boolean NOT NULL DEFAULT true,
  created_by      uuid REFERENCES employees(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_desktop_app_company_exe
  ON desktop_approved_applications(company_id, lower(executable_name));

-- ---------------------------------------------------------------------------
-- 6. Raw desktop observations (metadata only — never file content)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS desktop_activity_events (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_uuid        uuid NOT NULL UNIQUE,
  company_id        uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id       uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  device_id         uuid NOT NULL REFERENCES desktop_devices(id) ON DELETE CASCADE,
  event_type        text NOT NULL CHECK (event_type IN
                      ('file_created', 'file_modified', 'file_renamed', 'file_deleted',
                       'file_moved', 'folder_activity', 'app_active', 'idle_start',
                       'idle_end', 'tracking_paused', 'tracking_resumed')),
  application_name  text,
  executable_name   text,
  folder_mapping_id uuid REFERENCES desktop_folder_mappings(id) ON DELETE SET NULL,
  file_name         text,
  file_extension    text,
  event_at          timestamptz NOT NULL,
  metadata          jsonb NOT NULL DEFAULT '{}'::jsonb,
  received_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT desktop_activity_events_metadata_object CHECK (jsonb_typeof(metadata) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_desktop_events_employee_date
  ON desktop_activity_events(employee_id, event_at DESC);
CREATE INDEX IF NOT EXISTS idx_desktop_events_device_date
  ON desktop_activity_events(device_id, event_at DESC);
CREATE INDEX IF NOT EXISTS idx_desktop_events_company_date
  ON desktop_activity_events(company_id, event_at DESC);

-- ---------------------------------------------------------------------------
-- 7. Active / idle / paused intervals
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS desktop_work_intervals (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  interval_uuid     uuid NOT NULL UNIQUE,
  company_id        uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id       uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  device_id         uuid NOT NULL REFERENCES desktop_devices(id) ON DELETE CASCADE,
  interval_type     text NOT NULL CHECK (interval_type IN ('active', 'idle', 'paused')),
  start_at          timestamptz NOT NULL,
  end_at            timestamptz,
  source            text NOT NULL DEFAULT 'desktop_agent',
  metadata          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT desktop_work_intervals_time_order CHECK (end_at IS NULL OR end_at >= start_at)
);

CREATE INDEX IF NOT EXISTS idx_desktop_intervals_employee
  ON desktop_work_intervals(employee_id, start_at DESC);
CREATE INDEX IF NOT EXISTS idx_desktop_intervals_device
  ON desktop_work_intervals(device_id, start_at DESC);

-- ---------------------------------------------------------------------------
-- 8. Generated daily report drafts (reviewed by the employee)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS employee_desktop_work_drafts (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                 uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id                uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  report_date                date NOT NULL,
  project_id                 uuid,
  folder_mapping_id          uuid REFERENCES desktop_folder_mappings(id) ON DELETE SET NULL,
  title                      text NOT NULL,
  generated_description      text NOT NULL,
  employee_description       text,
  suggested_duration_minutes int NOT NULL DEFAULT 0 CHECK (suggested_duration_minutes >= 0),
  verified_duration_minutes  int CHECK (verified_duration_minutes IS NULL OR verified_duration_minutes >= 0),
  source_event_ids           uuid[] NOT NULL DEFAULT '{}',
  status                     text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'accepted', 'edited', 'excluded')),
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_desktop_draft_group
  ON employee_desktop_work_drafts(
    employee_id,
    report_date,
    COALESCE(folder_mapping_id, '00000000-0000-0000-0000-000000000000'::uuid),
    title
  );

CREATE INDEX IF NOT EXISTS idx_desktop_drafts_employee_date
  ON employee_desktop_work_drafts(employee_id, report_date DESC);

-- ---------------------------------------------------------------------------
-- 9. Device sync state
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS desktop_agent_sync_state (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id          uuid NOT NULL UNIQUE REFERENCES desktop_devices(id) ON DELETE CASCADE,
  last_synced_at     timestamptz,
  last_event_uuid    uuid,
  pending_event_count int NOT NULL DEFAULT 0,
  sync_status        text NOT NULL DEFAULT 'never' CHECK (sync_status IN ('never', 'ok', 'offline', 'error')),
  last_error         text,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 10. RLS (own rows only for signed-in employees; service role bypasses)
-- ---------------------------------------------------------------------------
ALTER TABLE desktop_tracker_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_tracker_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE desktop_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_devices FORCE ROW LEVEL SECURITY;
ALTER TABLE desktop_tracking_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_tracking_consents FORCE ROW LEVEL SECURITY;
ALTER TABLE desktop_folder_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_folder_mappings FORCE ROW LEVEL SECURITY;
ALTER TABLE desktop_folder_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_folder_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE desktop_approved_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_approved_applications FORCE ROW LEVEL SECURITY;
ALTER TABLE desktop_activity_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_activity_events FORCE ROW LEVEL SECURITY;
ALTER TABLE desktop_work_intervals ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_work_intervals FORCE ROW LEVEL SECURITY;
ALTER TABLE employee_desktop_work_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_desktop_work_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE desktop_agent_sync_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_agent_sync_state FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS desktop_devices_own ON desktop_devices;
CREATE POLICY desktop_devices_own ON desktop_devices FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS desktop_consents_own ON desktop_tracking_consents;
CREATE POLICY desktop_consents_own ON desktop_tracking_consents FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS desktop_folder_mappings_own ON desktop_folder_mappings;
CREATE POLICY desktop_folder_mappings_own ON desktop_folder_mappings FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS desktop_folder_requests_own ON desktop_folder_requests;
CREATE POLICY desktop_folder_requests_own ON desktop_folder_requests FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS desktop_events_own ON desktop_activity_events;
CREATE POLICY desktop_events_own ON desktop_activity_events FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS desktop_intervals_own ON desktop_work_intervals;
CREATE POLICY desktop_intervals_own ON desktop_work_intervals FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS desktop_sync_state_own ON desktop_agent_sync_state;
CREATE POLICY desktop_sync_state_own ON desktop_agent_sync_state FOR SELECT TO authenticated
  USING (device_id IN (
    SELECT d.id FROM desktop_devices d
     JOIN employees e ON e.id = d.employee_id
    WHERE e.auth_user_id = auth.uid()
  ));

DROP POLICY IF EXISTS desktop_drafts_own_select ON employee_desktop_work_drafts;
CREATE POLICY desktop_drafts_own_select ON employee_desktop_work_drafts FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS desktop_drafts_own_update ON employee_desktop_work_drafts;
CREATE POLICY desktop_drafts_own_update ON employee_desktop_work_drafts FOR UPDATE TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()))
  WITH CHECK (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

REVOKE ALL ON desktop_tracker_settings, desktop_devices, desktop_tracking_consents,
  desktop_folder_mappings, desktop_folder_requests, desktop_approved_applications,
  desktop_activity_events, desktop_work_intervals, employee_desktop_work_drafts,
  desktop_agent_sync_state FROM anon;

COMMIT;
