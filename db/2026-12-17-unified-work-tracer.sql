-- 2026-12-17 — Unified Work Tracer foundation.
--
-- Request: upgrade the existing NYKO MART Work Tracer into a unified work
-- block engine with SKU intelligence, interval time calculation, duplicate
-- output protection, task-vs-actual comparison, controlled correction
-- learning and audit history.
--
-- ADDITIVE ONLY. Existing attendance, daily reports, desktop tracker tables
-- (2026-12-15) and OMS modules are not modified. References only tables that
-- exist in db/schema.sql (companies, employees, tasks).
--
-- MUST run AFTER the base schema (companies, employees, tasks).
-- Rollback: db/rollback/2026-12-17-unified-work-tracer-down.sql (drops only the
-- new tables; existing data is untouched).
--
-- RLS: enabled + FORCE on every new table. Signed-in employees can SELECT only
-- their own work blocks and rows; all writes go through capability-checked
-- server actions / device-authenticated APIs using the service role.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Configurable portal / store mapping (new stores without app update)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS portal_mappings (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid REFERENCES companies(id) ON DELETE CASCADE,
  domain_pattern     text NOT NULL,
  portal_name        text NOT NULL,
  store_name         text,
  category           text NOT NULL,
  activity_type      text NOT NULL DEFAULT 'general',
  priority           int NOT NULL DEFAULT 50,
  is_active          boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_portal_mapping_scope
  ON portal_mappings (
    COALESCE(company_id, '00000000-0000-0000-0000-000000000000'::uuid),
    lower(domain_pattern),
    lower(portal_name)
  );

-- ---------------------------------------------------------------------------
-- 2. Configurable activity rules (noise thresholds, merge window, etc.)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS activity_rules (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid REFERENCES companies(id) ON DELETE CASCADE,
  rule_name          text NOT NULL,
  rule_type          text NOT NULL CHECK (rule_type IN
                       ('noise', 'context_window', 'portal', 'sku', 'duplicate', 'learning', 'time')),
  rule_configuration jsonb NOT NULL DEFAULT '{}'::jsonb,
  priority           int NOT NULL DEFAULT 50,
  is_active          boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT activity_rules_config_object CHECK (jsonb_typeof(rule_configuration) = 'object')
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_activity_rule_scope
  ON activity_rules (COALESCE(company_id, '00000000-0000-0000-0000-000000000000'::uuid), rule_name);

-- ---------------------------------------------------------------------------
-- 3. Work sessions (device/person work span; UTC timestamps)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS work_sessions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id        uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  device_id          uuid,
  started_at         timestamptz NOT NULL,
  ended_at           timestamptz,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended', 'recovered', 'abandoned')),
  timezone           text NOT NULL DEFAULT 'Asia/Kolkata',
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT work_sessions_time_order CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE INDEX IF NOT EXISTS idx_work_sessions_employee_day
  ON work_sessions(employee_id, started_at DESC);

-- ---------------------------------------------------------------------------
-- 4. Work blocks (human-readable business work, one row per semantic block)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS work_blocks (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id               uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id              uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  work_date                date NOT NULL,
  block_key                text NOT NULL,
  category                 text NOT NULL,
  portal                   text,
  store                    text,
  action                   text,
  task_id                  uuid REFERENCES tasks(id) ON DELETE SET NULL,
  started_at               timestamptz NOT NULL,
  ended_at                 timestamptz NOT NULL,
  active_duration_seconds  int NOT NULL DEFAULT 0 CHECK (active_duration_seconds >= 0),
  idle_duration_seconds    int NOT NULL DEFAULT 0 CHECK (idle_duration_seconds >= 0),
  unassigned_seconds       int NOT NULL DEFAULT 0 CHECK (unassigned_seconds >= 0),
  confidence_score         numeric(4,3) NOT NULL DEFAULT 0 CHECK (confidence_score >= 0 AND confidence_score <= 1),
  confirmation_status      text NOT NULL DEFAULT 'pending_confirmation'
                             CHECK (confirmation_status IN
                               ('draft', 'pending_confirmation', 'confirmed', 'corrected',
                                'manager_reviewed', 'rejected', 'unassigned')),
  source_type              text NOT NULL DEFAULT 'auto_detected'
                             CHECK (source_type IN
                               ('auto_detected', 'auto_confirmed', 'manual', 'assigned_task',
                                'employee_corrected', 'manager_corrected')),
  generated_summary        text NOT NULL DEFAULT '',
  calculation_version      int NOT NULL DEFAULT 1,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  deleted_at               timestamptz,
  CONSTRAINT work_blocks_time_order CHECK (ended_at >= started_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_work_blocks_day_key
  ON work_blocks(employee_id, work_date, block_key)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_work_blocks_employee_day
  ON work_blocks(employee_id, work_date DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_work_blocks_company_day
  ON work_blocks(company_id, work_date DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_work_blocks_task
  ON work_blocks(task_id) WHERE task_id IS NOT NULL AND deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- 5. SKUs, outputs and evidence for each block
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS work_block_skus (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_block_id      uuid NOT NULL REFERENCES work_blocks(id) ON DELETE CASCADE,
  master_sku         text,
  parent_sku         text,
  channel_sku        text,
  raw_sku            text NOT NULL,
  action_type        text NOT NULL DEFAULT 'viewed',
  completion_status  text NOT NULL DEFAULT 'awaiting_confirmation'
                       CHECK (completion_status IN
                         ('opened', 'reviewed', 'modified', 'completed', 'awaiting_confirmation')),
  detection_source   text NOT NULL DEFAULT 'pattern'
                       CHECK (detection_source IN
                         ('master_exact', 'parent_mapping', 'channel_mapping', 'pattern', 'employee')),
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_work_block_skus_block ON work_block_skus(work_block_id);
CREATE INDEX IF NOT EXISTS idx_work_block_skus_sku ON work_block_skus(raw_sku);

CREATE TABLE IF NOT EXISTS work_block_outputs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_block_id       uuid NOT NULL REFERENCES work_blocks(id) ON DELETE CASCADE,
  output_type         text NOT NULL,
  output_identifier   text NOT NULL,
  output_identity_key text NOT NULL,
  output_count        int NOT NULL DEFAULT 1 CHECK (output_count >= 0),
  verified_status     text NOT NULL DEFAULT 'unverified'
                        CHECK (verified_status IN ('unverified', 'verified', 'duplicate')),
  duplicate_of_key    text,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_work_block_outputs_block ON work_block_outputs(work_block_id);
CREATE INDEX IF NOT EXISTS idx_work_block_outputs_identity ON work_block_outputs(output_identity_key);

CREATE TABLE IF NOT EXISTS work_block_evidence (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_block_id      uuid NOT NULL REFERENCES work_blocks(id) ON DELETE CASCADE,
  source_event_id    text NOT NULL,
  evidence_type      text NOT NULL CHECK (evidence_type IN
                       ('event', 'interval', 'file', 'portal', 'sku', 'task', 'correction')),
  evidence_reference text NOT NULL DEFAULT '',
  confidence_score   numeric(4,3) NOT NULL DEFAULT 0 CHECK (confidence_score >= 0 AND confidence_score <= 1),
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_work_block_evidence_block ON work_block_evidence(work_block_id);

-- ---------------------------------------------------------------------------
-- 6. Employee confirmation / correction records
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS work_confirmations (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_block_id       uuid NOT NULL REFERENCES work_blocks(id) ON DELETE CASCADE,
  employee_id         uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  confirmed_at        timestamptz NOT NULL DEFAULT now(),
  confirmation_status text NOT NULL CHECK (confirmation_status IN
                        ('confirmed', 'corrected', 'rejected', 'unassigned', 'manager_reviewed')),
  correction_data     jsonb NOT NULL DEFAULT '{}'::jsonb,
  note                text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT work_confirmations_correction_object CHECK (jsonb_typeof(correction_data) = 'object')
);
CREATE INDEX IF NOT EXISTS idx_work_confirmations_block ON work_confirmations(work_block_id, confirmed_at DESC);

-- ---------------------------------------------------------------------------
-- 7. Correction feedback + versioned learning rules
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS employee_correction_feedback (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id        uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  work_block_id      uuid REFERENCES work_blocks(id) ON DELETE SET NULL,
  original_detection jsonb NOT NULL,
  corrected_data     jsonb NOT NULL,
  confidence_before  numeric(4,3) NOT NULL DEFAULT 0 CHECK (confidence_before >= 0 AND confidence_before <= 1),
  confidence_after   numeric(4,3) CHECK (confidence_after IS NULL OR (confidence_after >= 0 AND confidence_after <= 1)),
  correction_pattern text NOT NULL,
  source_event_id    text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT correction_feedback_original_object CHECK (jsonb_typeof(original_detection) = 'object'),
  CONSTRAINT correction_feedback_corrected_object CHECK (jsonb_typeof(corrected_data) = 'object')
);
CREATE INDEX IF NOT EXISTS idx_correction_feedback_pattern
  ON employee_correction_feedback(company_id, correction_pattern, created_at DESC);

CREATE TABLE IF NOT EXISTS learning_rules (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid REFERENCES companies(id) ON DELETE CASCADE,
  pattern_key        text NOT NULL,
  scope              text NOT NULL DEFAULT 'global' CHECK (scope IN ('employee', 'team', 'global')),
  employee_id        uuid REFERENCES employees(id) ON DELETE SET NULL,
  team_id            uuid REFERENCES departments(id) ON DELETE SET NULL,
  portal             text,
  original_category  text NOT NULL,
  corrected_category text NOT NULL,
  corrected_store    text,
  status             text NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'rolled_back')),
  version            int NOT NULL DEFAULT 1 CHECK (version >= 1),
  approved_by        uuid REFERENCES employees(id) ON DELETE SET NULL,
  approved_at        timestamptz,
  rolled_back_at     timestamptz,
  rollback_reason    text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_learning_rules_pattern
  ON learning_rules(pattern_key, scope, status);

-- ---------------------------------------------------------------------------
-- 8. Audit log + time calculation records
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS work_block_audit_logs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid REFERENCES companies(id) ON DELETE CASCADE,
  work_block_id     uuid REFERENCES work_blocks(id) ON DELETE SET NULL,
  employee_id       uuid REFERENCES employees(id) ON DELETE SET NULL,
  actor_employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  action            text NOT NULL,
  details           jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_work_block_audit_company
  ON work_block_audit_logs(company_id, created_at DESC);

CREATE TABLE IF NOT EXISTS time_calculation_records (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id       uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  work_date         date NOT NULL,
  elapsed_seconds   int NOT NULL DEFAULT 0,
  active_seconds    int NOT NULL DEFAULT 0,
  idle_seconds      int NOT NULL DEFAULT 0,
  break_seconds     int NOT NULL DEFAULT 0,
  unassigned_seconds int NOT NULL DEFAULT 0,
  calculation_version int NOT NULL DEFAULT 1,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT time_calculation_records_nonneg CHECK (
    elapsed_seconds >= 0 AND active_seconds >= 0 AND idle_seconds >= 0
    AND break_seconds >= 0 AND unassigned_seconds >= 0
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_time_calc_day_version
  ON time_calculation_records(employee_id, work_date, calculation_version);

-- ---------------------------------------------------------------------------
-- 9. Seed default portal mappings (global; company rows can override)
-- ---------------------------------------------------------------------------
INSERT INTO portal_mappings (domain_pattern, portal_name, store_name, category, activity_type, priority)
VALUES
  ('etsy.com', 'Etsy', NULL, 'Listing Update', 'listing', 80),
  ('sellercentral.amazon.com', 'Amazon Seller Central', 'Amazon', 'Listing Update', 'listing', 85),
  ('advertising.amazon.com', 'Amazon Advertising', 'Amazon', 'Ads Management', 'ads', 85),
  ('amazon.com', 'Amazon', 'Amazon', 'Listing Update', 'listing', 70),
  ('amazon.in', 'Amazon', 'Amazon', 'Listing Update', 'listing', 70),
  ('ebay.com', 'eBay', 'eBay', 'Listing Update', 'listing', 80),
  ('tradeindia.com', 'TradeIndia', 'TradeIndia', 'B2B Listing & Quotation', 'b2b', 80),
  ('alibaba.com', 'Alibaba', 'Alibaba', 'B2B Listing & Quotation', 'b2b', 80),
  ('click4exports.com', 'Click4Exports', 'Click4Exports', 'B2B Listing & Quotation', 'b2b', 80),
  ('bluedart.com', 'BlueDart', NULL, 'Tracking & Dispatch', 'tracking', 80),
  ('fedex.com', 'FedEx', NULL, 'Tracking & Dispatch', 'tracking', 80),
  ('ups.com', 'UPS', NULL, 'Tracking & Dispatch', 'tracking', 80),
  ('dhl.com', 'DHL', NULL, 'Tracking & Dispatch', 'tracking', 80),
  ('shipglobal.in', 'ShipGlobal', NULL, 'Tracking & Dispatch', 'tracking', 80),
  ('shiprocket.in', 'Shiprocket', NULL, 'Tracking & Dispatch', 'tracking', 80),
  ('cashfree.com', 'Cashfree', NULL, 'Accounts & Billing', 'billing', 80),
  ('mail.google.com', 'Gmail', NULL, 'Mail & Inbox', 'mail', 90),
  ('gmail.com', 'Gmail', NULL, 'Mail & Inbox', 'mail', 85),
  ('docs.google.com', 'Google Docs', NULL, 'Mail & Inbox', 'document', 75),
  ('sheets.google.com', 'Google Sheets', NULL, 'Accounts & Billing', 'spreadsheet', 75),
  ('web.whatsapp.com', 'WhatsApp Web', NULL, 'Mail & Inbox', 'communication', 80),
  ('instagram.com', 'Instagram', NULL, 'Social Media', 'social', 80),
  ('facebook.com', 'Facebook', NULL, 'Social Media', 'social', 80),
  ('pinterest.com', 'Pinterest', NULL, 'Social Media', 'social', 80),
  ('linkedin.com', 'LinkedIn', NULL, 'Social Media', 'social', 80),
  ('canva.com', 'Canva', NULL, 'Photo / Video / Design', 'design', 80),
  ('capcut.com', 'CapCut', NULL, 'Photo / Video / Design', 'video', 80),
  ('chatgpt.com', 'ChatGPT', NULL, 'Research', 'research', 75)
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- 10. RLS — own rows readable; writes only through verified server paths
-- ---------------------------------------------------------------------------
ALTER TABLE portal_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE portal_mappings FORCE ROW LEVEL SECURITY;
ALTER TABLE activity_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE activity_rules FORCE ROW LEVEL SECURITY;
ALTER TABLE work_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE work_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_blocks FORCE ROW LEVEL SECURITY;
ALTER TABLE work_block_skus ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_block_skus FORCE ROW LEVEL SECURITY;
ALTER TABLE work_block_outputs ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_block_outputs FORCE ROW LEVEL SECURITY;
ALTER TABLE work_block_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_block_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE work_confirmations ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_confirmations FORCE ROW LEVEL SECURITY;
ALTER TABLE employee_correction_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_correction_feedback FORCE ROW LEVEL SECURITY;
ALTER TABLE learning_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE learning_rules FORCE ROW LEVEL SECURITY;
ALTER TABLE work_block_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_block_audit_logs FORCE ROW LEVEL SECURITY;
ALTER TABLE time_calculation_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE time_calculation_records FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS work_blocks_own_select ON work_blocks;
CREATE POLICY work_blocks_own_select ON work_blocks FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()) AND deleted_at IS NULL);

DROP POLICY IF EXISTS work_sessions_own_select ON work_sessions;
CREATE POLICY work_sessions_own_select ON work_sessions FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS work_block_skus_own_select ON work_block_skus;
CREATE POLICY work_block_skus_own_select ON work_block_skus FOR SELECT TO authenticated
  USING (work_block_id IN (
    SELECT wb.id FROM work_blocks wb
     JOIN employees e ON e.id = wb.employee_id
    WHERE e.auth_user_id = auth.uid() AND wb.deleted_at IS NULL
  ));

DROP POLICY IF EXISTS work_block_outputs_own_select ON work_block_outputs;
CREATE POLICY work_block_outputs_own_select ON work_block_outputs FOR SELECT TO authenticated
  USING (work_block_id IN (
    SELECT wb.id FROM work_blocks wb
     JOIN employees e ON e.id = wb.employee_id
    WHERE e.auth_user_id = auth.uid() AND wb.deleted_at IS NULL
  ));

DROP POLICY IF EXISTS work_block_evidence_own_select ON work_block_evidence;
CREATE POLICY work_block_evidence_own_select ON work_block_evidence FOR SELECT TO authenticated
  USING (work_block_id IN (
    SELECT wb.id FROM work_blocks wb
     JOIN employees e ON e.id = wb.employee_id
    WHERE e.auth_user_id = auth.uid() AND wb.deleted_at IS NULL
  ));

DROP POLICY IF EXISTS work_confirmations_own_select ON work_confirmations;
CREATE POLICY work_confirmations_own_select ON work_confirmations FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS correction_feedback_own_select ON employee_correction_feedback;
CREATE POLICY correction_feedback_own_select ON employee_correction_feedback FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS time_calc_own_select ON time_calculation_records;
CREATE POLICY time_calc_own_select ON time_calculation_records FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS work_audit_own_select ON work_block_audit_logs;
CREATE POLICY work_audit_own_select ON work_block_audit_logs FOR SELECT TO authenticated
  USING (employee_id IN (SELECT id FROM employees WHERE auth_user_id = auth.uid()));

REVOKE ALL ON portal_mappings, activity_rules, work_sessions, work_blocks,
  work_block_skus, work_block_outputs, work_block_evidence, work_confirmations,
  employee_correction_feedback, learning_rules, work_block_audit_logs,
  time_calculation_records FROM anon;

COMMIT;
