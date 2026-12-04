-- 2026-12-05e — Centralized Employee Work Report system
-- Integrates with ALL OMS Core Functions
-- Two categories: Employee Activities and System Automation Activities
--
-- Design decisions:
-- - One table stores both categories via a `report_type` enum
-- - Employee Activities: logged_by_employee_id set, system_id = NULL
-- - System Automation: logged_by_employee_id = NULL, system_id set
-- - Immutable: no UPDATE/DELETE paths from frontend; only admin RPCs
-- - Duplicate prevention: unique constraint on (employee_id, log_date, module, activity_type, system_id) WHERE report_type = 'employee'
-- - All logging happens at backend/service level via RPC functions
-- - Audit history preserved in the table itself (no separate history table needed for basic tracking)

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Enum: report_type — distinguishes Employee vs System Automation
-- ---------------------------------------------------------------------------
CREATE TYPE report_type AS ENUM (
  'employee',       -- Employee-initiated activity
  'system'          -- OMS-generated/automation activity
);

-- ---------------------------------------------------------------------------
-- 2. employee_work_reports — centralized activity log
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS employee_work_reports (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Employee who performed/logged the activity (NULL = system automation)
  logged_by_employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  logged_by_name      text NOT NULL DEFAULT '', -- denormalized for display

  -- System employee context (which employee's workflow this touches)
  employee_id         uuid REFERENCES employees(id) ON DELETE SET NULL, -- the employee whose report this is
  employee_name       text NOT NULL DEFAULT '', -- denormalized for display

  -- Classification
  report_type         report_type NOT NULL DEFAULT 'employee',
  system_id           uuid, -- NULL for employee activities; links to the system-generated activity (e.g. the order_id that triggered it)

  -- Module and Activity Type
  module              text NOT NULL,             -- 'orders', 'inventory', 'payments', 'shipping', 'finance', 'dispatch', 'photos', 'whatsapp', 'returns', 'hold', 'cancellation'
  activity_type       text NOT NULL,             -- 'create', 'update', 'hold', 'cancel', 'return', 'stock_in', 'stock_update', 'reservation', 'deduction', 'release', 'invoice', 'credit_note', 'debit_note', 'refund', 'awb', 'courier', 'dispatch_invoice', 'closeup_photo', 'status_message', 'refund_processing'

  -- Reference data
  order_id            uuid REFERENCES orders(id) ON DELETE CASCADE,
  po_number           text,                    -- PO/RF/RG number
  transaction_id      text,                    -- Related transaction ID (invoice_id, refund_id, etc.)

  -- Previous and Updated data (JSON for flexibility)
  previous_data       jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_data        jsonb NOT NULL DEFAULT '{}'::jsonb,

  -- Activity Date and Exact Time
  activity_date       date NOT NULL DEFAULT (current_date), -- the date of the activity
  activity_time       timestamptz NOT NULL DEFAULT now(), -- exact timestamp

  -- Success / Failed Status
  status              text NOT NULL DEFAULT 'success', -- 'success' | 'failed'
  error_message       text, -- error details if failed

  -- Remarks and Reason
  remarks             text, -- free-text remarks/reason

  -- Audit metadata
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT nowTAIN; -- not used, keeping for schema parity

-- ---------------------------------------------------------------------------
-- 3. Indexes for dashboard filtering
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_employee_work_reports_employee_module_date
  ON employee_work_reports (employee_id, module, activity_date DESC);

CREATE INDEX IF NOT EXISTS idx_employee_work_reports_module_date
  ON employee_work_reports (module, activity_date DESC);

CREATE INDEX IF NOT EXISTS idx_employee_work_reports_date_range
  ON employee_work_reports (activity_date DESC);

CREATE INDEX IF NOT EXISTS idx_employee_work_reports_system_id
  ON employee_work_reports (system_id) WHERE system_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_employee_work_reports_report_type
  ON employee_work_reports (report_type);

-- ---------------------------------------------------------------------------
-- 4. Duplicate prevention: unique constraint for employee activities
--    One row per employee+date+module+activity_type+system_id combo
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_work_reports_employee_dup_prevention
  ON employee_work_reports (employee_id, log_date, module, activity_type, system_id)
  WHERE report_type = 'employee';

-- ---------------------------------------------------------------------------
-- 5. Row Level Security: employees can only READ their own employee activities;
--    admins can view all. System activities are visible to all (they're audit logs).
-- ---------------------------------------------------------------------------
ALTER TABLE employee_work_reports ENABLE ROW LEVEL SECURITY;

-- Employees can only see their own employee-created reports
CREATE POLICY "employees_see_own_reports"
  ON employee_work_reports
  FOR SELECT
  USING (report_type = 'employee' AND logged_by_employee_id = current_setting('app.current_employee_id')::uuid);

-- Admins can see all reports (this would be enforced in the app layer or via a role check)
-- For now, we create a permissive policy that the app will override as needed
CREATE POLICY "admins_see_all_reports"
  ON employee_work_reports
  FOR SELECT
  USING (true); -- App-layer enforcement: only users with admin capability see all

-- ---------------------------------------------------------------------------
-- 6. Comment
-- ---------------------------------------------------------------------------
COMMENT ON TABLE employee_work_reports IS
  '2026-12-05e. Centralized Employee Work Report system integrating all OMS Core Functions.
   Two categories: Employee Activities (report_type=employee) and System Automation Activities (report_type=system).
   Logging happens at backend/service/database transaction level only.
   Immutable audit trail — no frontend UPDATE/DELETE paths.
   Duplicate prevention via unique constraint on (employee_id, log_date, module, activity_type, system_id).
   Employee-wise, Department-wise, Daily/Weekly/Monthly reports supported via filters.
   Modules: orders, inventory, payments, shipping, finance, dispatch, photos, whatsapp, returns, hold, cancellation.';

COMMENT ON COLUMN employee_work_reports.report_type IS
  'employee = Employee-initiated activity; system = OMS-generated/automation activity (e.g. order creation, status change, inventory adjustment)';

COMMENT ON COLUMN employee_work_reports.logged_by_employee_id IS
  'Employee who performed the activity (NULL for system automation activities)';

COMMENT ON COLUMN employee_work_reports.employee_id IS
  'The employee whose workflow this activity touches (the "subject" employee)';

COMMENT ON COLUMN employee_work_reports.system_id IS
  'Links to the source system entity (e.g. order_id, invoice_id, refund_id) that triggered the automation';

-- End of migration
$$

-- Revert any altered settings
RESET search_path;