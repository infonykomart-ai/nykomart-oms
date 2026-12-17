-- 2026-12-17b — Real-time employee notifications + hourly task reminders.
--
-- Request: employees must get an immediate Windows desktop popup for new
-- messages, new tasks, task updates and action requests even when the OMS
-- browser is minimized or closed; incomplete tasks must remind every 60
-- minutes (configurable) and stop automatically on completion/cancellation.
--
-- ADDITIVE ONLY. Existing tasks, direct_messages, conversations and desktop
-- tracker tables are not modified. References only tables that exist in
-- db/schema.sql (companies, employees, tasks).
--
-- MUST run AFTER the base schema (companies, employees, tasks).
-- Rollback: db/rollback/2026-12-17b-employee-notifications-down.sql
--
-- RLS: enabled + FORCE on every new table. Employees can SELECT only their own
-- notifications/settings; all writes go through capability-checked server
-- actions / device-authenticated APIs using the service role.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Notifications (one row per event per employee; idempotency_key prevents
--    duplicate task/message/reminder records across devices and retries)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS employee_notifications (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid REFERENCES companies(id) ON DELETE CASCADE,
  employee_id         uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  sender_employee_id  uuid REFERENCES employees(id) ON DELETE SET NULL,
  task_id             uuid REFERENCES tasks(id) ON DELETE SET NULL,
  message_id          uuid,
  conversation_id     uuid,
  notification_type   text NOT NULL CHECK (notification_type IN
                        ('new_message', 'new_task', 'task_updated', 'action_required', 'task_reminder')),
  title               text NOT NULL,
  body                text NOT NULL DEFAULT '',
  link_url            text,
  priority            text NOT NULL DEFAULT 'normal'
                        CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  status              text NOT NULL DEFAULT 'created'
                        CHECK (status IN ('created', 'delivered', 'displayed', 'acknowledged', 'read', 'completed', 'failed')),
  created_at          timestamptz NOT NULL DEFAULT now(),
  delivered_at        timestamptz,
  displayed_at        timestamptz,
  acknowledged_at     timestamptz,
  read_at             timestamptz,
  completed_at        timestamptz,
  reminder_count      int NOT NULL DEFAULT 0 CHECK (reminder_count >= 0),
  next_reminder_at    timestamptz,
  last_reminder_at    timestamptz,
  idempotency_key     text NOT NULL UNIQUE,
  metadata            jsonb NOT NULL DEFAULT '{}'::jsonb,
  deleted_at          timestamptz,
  CONSTRAINT employee_notifications_metadata_object CHECK (jsonb_typeof(metadata) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_employee_notifications_employee_created
  ON employee_notifications(employee_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_employee_notifications_employee_unread
  ON employee_notifications(employee_id, read_at) WHERE deleted_at IS NULL AND read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_employee_notifications_task
  ON employee_notifications(task_id) WHERE task_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_employee_notifications_pending_desktop
  ON employee_notifications(employee_id, status, created_at DESC)
  WHERE deleted_at IS NULL AND status IN ('created', 'delivered', 'displayed');

-- ---------------------------------------------------------------------------
-- 2. Per-device delivery / display / acknowledgement trail
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notification_deliveries (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id   uuid NOT NULL REFERENCES employee_notifications(id) ON DELETE CASCADE,
  device_id         uuid,
  status            text NOT NULL DEFAULT 'delivered'
                      CHECK (status IN ('delivered', 'displayed', 'acknowledged', 'read', 'failed')),
  delivered_at      timestamptz,
  displayed_at      timestamptz,
  acknowledged_at   timestamptz,
  read_at           timestamptz,
  error_message     text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_notification_delivery_device
  ON notification_deliveries(notification_id, COALESCE(device_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX IF NOT EXISTS idx_notification_deliveries_notification
  ON notification_deliveries(notification_id);

-- ---------------------------------------------------------------------------
-- 3. Employee notification settings (one row per employee)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notification_settings (
  employee_id               uuid PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
  desktop_enabled           boolean NOT NULL DEFAULT true,
  message_enabled           boolean NOT NULL DEFAULT true,
  task_enabled              boolean NOT NULL DEFAULT true,
  hourly_reminders_enabled  boolean NOT NULL DEFAULT true,
  reminder_interval_minutes int NOT NULL DEFAULT 60
                              CHECK (reminder_interval_minutes >= 5 AND reminder_interval_minutes <= 1440),
  quiet_hours_enabled       boolean NOT NULL DEFAULT false,
  quiet_hours_start         time NOT NULL DEFAULT '22:00',
  quiet_hours_end           time NOT NULL DEFAULT '08:00',
  sound_enabled             boolean NOT NULL DEFAULT true,
  preview_enabled           boolean NOT NULL DEFAULT true,
  timezone                  text NOT NULL DEFAULT 'Asia/Kolkata',
  updated_at                timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 4. Organization notification policy (one row per company)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notification_policies (
  company_id                    uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  mandatory_task_reminders      boolean NOT NULL DEFAULT true,
  min_reminder_interval_minutes int NOT NULL DEFAULT 15
                                  CHECK (min_reminder_interval_minutes >= 5 AND min_reminder_interval_minutes <= 1440),
  max_reminder_interval_minutes int NOT NULL DEFAULT 240
                                  CHECK (max_reminder_interval_minutes >= 5 AND max_reminder_interval_minutes <= 1440),
  quiet_hours_enforced          boolean NOT NULL DEFAULT false,
  desktop_notifications_required boolean NOT NULL DEFAULT false,
  updated_at                    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_policies_interval_order
    CHECK (min_reminder_interval_minutes <= max_reminder_interval_minutes)
);

-- ---------------------------------------------------------------------------
-- 5. Atomic hourly reminder claim
--    - one reminder per eligible task per interval (idempotency_key slot)
--    - checks task status atomically before creating the reminder
--    - stops for Done / Cancelled / deleted / unassigned tasks
--    - respects employee settings, admin policy, quiet hours and timezone
--    - safe to call repeatedly / concurrently (unique key + ON CONFLICT)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION claim_due_task_reminders(p_limit int DEFAULT 200)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
  v_task record;
  v_settings record;
  v_policy record;
  v_interval int;
  v_last timestamptz;
  v_slot bigint;
  v_key text;
  v_count int := 0;
  v_local_time time;
  v_quiet boolean;
  v_mandatory boolean;
  v_reminder_count int;
BEGIN
  FOR v_task IN
    SELECT t.id, t.company_id, t.assigned_to_employee_id, t.assigned_by_employee_id,
           t.description, t.priority, t.deadline, t.website, t.category, t.status, t.created_at
      FROM tasks t
     WHERE t.assigned_to_employee_id IS NOT NULL
       AND t.deleted_at IS NULL
       AND t.status IN ('Pending', 'In Progress')
     ORDER BY t.created_at ASC
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000))
  LOOP
    SELECT * INTO v_settings FROM notification_settings WHERE employee_id = v_task.assigned_to_employee_id;
    SELECT * INTO v_policy FROM notification_policies WHERE company_id = v_task.company_id;

    v_mandatory := COALESCE(v_policy.mandatory_task_reminders, true);

    IF v_settings.employee_id IS NOT NULL THEN
      IF v_settings.task_enabled = false AND NOT v_mandatory THEN
        CONTINUE;
      END IF;
      IF v_settings.hourly_reminders_enabled = false AND NOT v_mandatory THEN
        CONTINUE;
      END IF;
    END IF;

    v_interval := COALESCE(v_settings.reminder_interval_minutes, 60);
    IF v_policy.min_reminder_interval_minutes IS NOT NULL THEN
      v_interval := GREATEST(v_interval, v_policy.min_reminder_interval_minutes);
    END IF;
    IF v_policy.max_reminder_interval_minutes IS NOT NULL THEN
      v_interval := LEAST(v_interval, v_policy.max_reminder_interval_minutes);
    END IF;
    v_interval := GREATEST(5, v_interval);

    -- Quiet hours in the employee's own timezone.
    IF COALESCE(v_settings.quiet_hours_enabled, false) THEN
      v_local_time := (v_now AT TIME ZONE COALESCE(v_settings.timezone, 'Asia/Kolkata'))::time;
      IF v_settings.quiet_hours_start <= v_settings.quiet_hours_end THEN
        v_quiet := v_local_time >= v_settings.quiet_hours_start AND v_local_time < v_settings.quiet_hours_end;
      ELSE
        v_quiet := v_local_time >= v_settings.quiet_hours_start OR v_local_time < v_settings.quiet_hours_end;
      END IF;
      IF v_quiet THEN
        CONTINUE;
      END IF;
    END IF;

    SELECT MAX(created_at) INTO v_last
      FROM employee_notifications
     WHERE task_id = v_task.id
       AND notification_type IN ('new_task', 'task_reminder')
       AND deleted_at IS NULL;

    IF v_last IS NULL THEN
      v_last := COALESCE(v_task.created_at, v_now);
    END IF;

    IF v_now - v_last < make_interval(mins => v_interval) THEN
      CONTINUE;
    END IF;

    v_slot := floor(extract(epoch from v_now) / (v_interval * 60));
    v_key := 'task_reminder:' || v_task.id::text || ':' || v_slot::text;

    SELECT COUNT(*) INTO v_reminder_count
      FROM employee_notifications
     WHERE task_id = v_task.id
       AND notification_type = 'task_reminder'
       AND deleted_at IS NULL;

    INSERT INTO employee_notifications (
      company_id, employee_id, sender_employee_id, task_id, notification_type,
      title, body, link_url, priority, status, idempotency_key, reminder_count,
      last_reminder_at, next_reminder_at, metadata
    ) VALUES (
      v_task.company_id,
      v_task.assigned_to_employee_id,
      v_task.assigned_by_employee_id,
      v_task.id,
      'task_reminder',
      'TASK PENDING REMINDER',
      left(COALESCE(v_task.description, 'Assigned task'), 300),
      '/dashboard/attendance?task=' || v_task.id::text,
      CASE
        WHEN lower(COALESCE(v_task.priority, '')) IN ('urgent', 'high') THEN lower(v_task.priority)
        ELSE 'normal'
      END,
      'created',
      v_key,
      v_reminder_count,
      v_now,
      v_now + make_interval(mins => v_interval),
      jsonb_build_object(
        'deadline', v_task.deadline,
        'website', v_task.website,
        'category', v_task.category,
        'intervalMinutes', v_interval
      )
    )
    ON CONFLICT (idempotency_key) DO NOTHING;

    IF FOUND THEN
      v_count := v_count + 1;
    END IF;
  END LOOP;

  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION claim_due_task_reminders(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_due_task_reminders(int) TO service_role;

-- ---------------------------------------------------------------------------
-- 6. RLS — own rows readable; writes only through verified server paths
-- ---------------------------------------------------------------------------
ALTER TABLE employee_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_notifications FORCE ROW LEVEL SECURITY;
ALTER TABLE notification_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_deliveries FORCE ROW LEVEL SECURITY;
ALTER TABLE notification_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE notification_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_policies FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS employee_notifications_own_select ON employee_notifications;
CREATE POLICY employee_notifications_own_select ON employee_notifications FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()) AND deleted_at IS NULL);

DROP POLICY IF EXISTS notification_deliveries_own_select ON notification_deliveries;
CREATE POLICY notification_deliveries_own_select ON notification_deliveries FOR SELECT TO authenticated
  USING (notification_id IN (
    SELECT n.id FROM employee_notifications n
     JOIN employees e ON e.id = n.employee_id
    WHERE e.auth_user_id = auth.uid() AND n.deleted_at IS NULL
  ));

DROP POLICY IF EXISTS notification_settings_own_select ON notification_settings;
CREATE POLICY notification_settings_own_select ON notification_settings FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS notification_policies_read ON notification_policies;
CREATE POLICY notification_policies_read ON notification_policies FOR SELECT TO authenticated
  USING (true);

REVOKE ALL ON employee_notifications, notification_deliveries, notification_settings,
  notification_policies FROM anon;

COMMIT;
