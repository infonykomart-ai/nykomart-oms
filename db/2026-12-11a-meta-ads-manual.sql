-- 2026-12-11 — META ADS MANAGEMENT (manual entry, inside Store Ad Spend).
--
-- REQUEST
--   "META ADS SPEND MANAGEMENT MODULE": ad account → campaign → ad set → ad →
--   product SKU → store → order, with daily spend entry, approval, budgets,
--   attribution and ROAS/CPA/profit reporting.
--   Owner decision (2026-12-11): "app se manual data dalna hai" — NO Meta
--   Marketing API connection in this phase. The screens are filled by the
--   employee. The columns needed by a future API sync (external ids, raw
--   payload, sync log) are kept so the sync can be added without a rewrite.
--   Placement decision: the screens live INSIDE /dashboard/ad-spend (tabs),
--   not as a new sidebar tile, so there is one advertising section only.
--
-- WHAT THIS ADDS
--   ad_platforms            small lookup (meta / google / amazon / other)
--   ad_accounts             one row per ad account, scoped to a company
--   ad_campaigns            campaign master, optional store + budget
--   ad_sets                 ad set master under a campaign
--   ads                     ad master under an ad set
--   ad_spend_entries        the daily money row (the core table)
--   ad_spend_approvals      status change history (never overwrite status)
--   ad_product_mappings     campaign/ad → existing skus row (no new SKU master)
--   ad_order_attributions   one order → one attribution, manual/auto flag
--   ad_budgets              monthly budget per scope (company/store/campaign/product)
--   ad_attribution_settings click / view window + default tax rate per company
--
-- NOT CREATED ON PURPOSE
--   Employee, store, company, product, order and SKU masters already exist —
--   this file only references them. Audit history uses the existing audit_log
--   table through logAudit(), so there is no second audit table.
--
-- MONEY RULES (enforced by checks below, and by the server action)
--   amount_spent is in the ENTRY currency; exchange_rate converts it to INR;
--   amount_inr is stored, never re-derived on read. Tax is a separate column
--   and separate from spend, so a report can never add tax twice.
--
-- ROLLBACK
--   DROP TABLE IF EXISTS ad_spend_approvals, ad_order_attributions,
--     ad_product_mappings, ad_spend_entries, ad_ads_dummy CASCADE;  -- see the
--   full DROP list at the bottom of this file (commented, run in this order).
--
-- Safe to run more than once.

BEGIN;

-- ── lookup + accounts ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ad_platforms (
  code       text PRIMARY KEY,
  name       text NOT NULL,
  is_active  boolean NOT NULL DEFAULT true
);

INSERT INTO ad_platforms (code, name) VALUES
  ('meta',   'Meta (Facebook / Instagram)'),
  ('google', 'Google Ads'),
  ('amazon', 'Amazon Ads'),
  ('etsy',   'Etsy Ads'),
  ('ebay',   'eBay Ads'),
  ('other',  'Other')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS ad_accounts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  platform_code       text NOT NULL DEFAULT 'meta' REFERENCES ad_platforms(code),
  name                text NOT NULL,
  -- Meta's own account id (act_123…). Manual entry may leave it blank; it is
  -- never guessed, and unique per platform+company when present.
  external_account_id text,
  currency            varchar(3) NOT NULL DEFAULT 'USD' REFERENCES currencies(code),
  timezone            text,
  is_active           boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  deleted_at          timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS ad_accounts_external_key
  ON ad_accounts (company_id, platform_code, external_account_id)
  WHERE external_account_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ad_accounts_company
  ON ad_accounts (company_id) WHERE deleted_at IS NULL;

-- ── campaign / ad set / ad masters ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ad_campaigns (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  ad_account_id    uuid NOT NULL REFERENCES ad_accounts(id) ON DELETE CASCADE,
  -- Optional: a campaign can run for one store, or for the whole company.
  store_id         uuid REFERENCES stores(id) ON DELETE SET NULL,
  name             text NOT NULL,
  external_id      text,
  objective        text,
  status           text NOT NULL DEFAULT 'ACTIVE',
  budget_type      text NOT NULL DEFAULT 'DAILY',
  daily_budget     numeric(14, 2),
  lifetime_budget  numeric(14, 2),
  currency         varchar(3) NOT NULL DEFAULT 'USD' REFERENCES currencies(code),
  start_date       date,
  end_date         date,
  created_by_employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CONSTRAINT ad_campaigns_status_check CHECK (status IN ('ACTIVE', 'PAUSED', 'ARCHIVED')),
  CONSTRAINT ad_campaigns_budget_type_check CHECK (budget_type IN ('DAILY', 'LIFETIME')),
  CONSTRAINT ad_campaigns_budget_check CHECK (
    (daily_budget IS NULL OR daily_budget >= 0)
    AND (lifetime_budget IS NULL OR lifetime_budget >= 0)
  ),
  CONSTRAINT ad_campaigns_dates_check CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
);

CREATE UNIQUE INDEX IF NOT EXISTS ad_campaigns_external_key
  ON ad_campaigns (company_id, ad_account_id, external_id)
  WHERE external_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ad_campaigns_company
  ON ad_campaigns (company_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ad_campaigns_store
  ON ad_campaigns (store_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS ad_sets (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  campaign_id       uuid NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  name              text NOT NULL,
  external_id       text,
  audience          text,
  placement         text,
  optimization_goal text,
  budget            numeric(14, 2),
  status            text NOT NULL DEFAULT 'ACTIVE',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz,
  CONSTRAINT ad_sets_status_check CHECK (status IN ('ACTIVE', 'PAUSED', 'ARCHIVED')),
  CONSTRAINT ad_sets_budget_check CHECK (budget IS NULL OR budget >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS ad_sets_external_key
  ON ad_sets (company_id, campaign_id, external_id)
  WHERE external_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ad_sets_campaign
  ON ad_sets (campaign_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS ads (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  campaign_id      uuid NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  ad_set_id        uuid NOT NULL REFERENCES ad_sets(id) ON DELETE CASCADE,
  name             text NOT NULL,
  external_id      text,
  creative_id      text,
  creative_preview text,
  destination_url  text,
  utm_params       jsonb,
  status           text NOT NULL DEFAULT 'ACTIVE',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CONSTRAINT ads_status_check CHECK (status IN ('ACTIVE', 'PAUSED', 'ARCHIVED'))
);

CREATE UNIQUE INDEX IF NOT EXISTS ads_external_key
  ON ads (company_id, ad_set_id, external_id)
  WHERE external_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ads_ad_set
  ON ads (ad_set_id) WHERE deleted_at IS NULL;

-- ── the daily money row ─────────────────────────────────────────────────────
-- One row = one day of one campaign (optionally narrowed to an ad set / ad).
-- A row without an ad id is campaign-level; a row WITH an ad id is ad-level.
-- The unique expression index below stops the same day being entered twice
-- from the same employee's screen (the form also says which row already
-- exists instead of silently overwriting it).
CREATE TABLE IF NOT EXISTS ad_spend_entries (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  store_id           uuid REFERENCES stores(id) ON DELETE SET NULL,
  ad_account_id      uuid NOT NULL REFERENCES ad_accounts(id) ON DELETE CASCADE,
  campaign_id        uuid NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  ad_set_id          uuid REFERENCES ad_sets(id) ON DELETE SET NULL,
  ad_id              uuid REFERENCES ads(id) ON DELETE SET NULL,
  spend_date         date NOT NULL,
  currency           varchar(3) NOT NULL DEFAULT 'USD' REFERENCES currencies(code),
  amount_spent       numeric(14, 2) NOT NULL DEFAULT 0,
  exchange_rate      numeric(14, 6) NOT NULL DEFAULT 1,
  amount_inr         numeric(14, 2) NOT NULL DEFAULT 0,
  tax_rate           numeric(7, 4),
  tax_amount_inr     numeric(14, 2) NOT NULL DEFAULT 0,
  total_expense_inr  numeric(14, 2) NOT NULL DEFAULT 0,
  impressions        bigint,
  reach              bigint,
  clicks             bigint,
  link_clicks        bigint,
  meta_purchases     integer,
  meta_purchase_value numeric(14, 2),
  payment_method     text,
  billing_reference  text,
  notes              text,
  status             text NOT NULL DEFAULT 'DRAFT',
  status_note        text,
  created_by_employee_id uuid NOT NULL REFERENCES employees(id),
  submitted_at       timestamptz,
  verified_by_employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  verified_at        timestamptz,
  approved_by_employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  approved_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,
  CONSTRAINT ad_spend_entries_amount_check CHECK (
    amount_spent >= 0 AND exchange_rate > 0 AND amount_inr >= 0
    AND tax_amount_inr >= 0 AND total_expense_inr >= 0
    AND (tax_rate IS NULL OR tax_rate >= 0)
    AND (impressions IS NULL OR impressions >= 0)
    AND (reach IS NULL OR reach >= 0)
    AND (clicks IS NULL OR clicks >= 0)
    AND (link_clicks IS NULL OR link_clicks >= 0)
    AND (meta_purchases IS NULL OR meta_purchases >= 0)
    AND (meta_purchase_value IS NULL OR meta_purchase_value >= 0)
  ),
  CONSTRAINT ad_spend_entries_status_check CHECK (
    status IN ('DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'VERIFIED', 'APPROVED', 'REJECTED', 'CORRECTION_REQUIRED')
  )
);

-- Duplicate guard. COALESCE keeps NULL (campaign-level) rows comparable, so
-- one campaign/day can hold at most one campaign-level row AND one row per ad.
CREATE UNIQUE INDEX IF NOT EXISTS ad_spend_entries_day_key
  ON ad_spend_entries (
    campaign_id,
    spend_date,
    COALESCE(ad_set_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(ad_id, '00000000-0000-0000-0000-000000000000'::uuid)
  )
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ad_spend_entries_date
  ON ad_spend_entries (company_id, spend_date) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ad_spend_entries_status
  ON ad_spend_entries (company_id, status) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ad_spend_entries_campaign
  ON ad_spend_entries (campaign_id, spend_date) WHERE deleted_at IS NULL;

-- ── approval history (append-only) ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ad_spend_approvals (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  entry_id           uuid NOT NULL REFERENCES ad_spend_entries(id) ON DELETE CASCADE,
  action             text NOT NULL,
  from_status        text,
  to_status          text NOT NULL,
  note               text,
  actor_employee_id  uuid NOT NULL REFERENCES employees(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ad_spend_approvals_action_check CHECK (
    action IN ('submit', 'start_review', 'verify', 'approve', 'reject', 'request_correction', 'resubmit')
  )
);

CREATE INDEX IF NOT EXISTS idx_ad_spend_approvals_entry
  ON ad_spend_approvals (entry_id, created_at);

-- ── product mapping (existing skus only) ────────────────────────────────────
CREATE TABLE IF NOT EXISTS ad_product_mappings (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  campaign_id       uuid NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  ad_set_id         uuid REFERENCES ad_sets(id) ON DELETE SET NULL,
  ad_id             uuid REFERENCES ads(id) ON DELETE SET NULL,
  sku_id            uuid NOT NULL REFERENCES skus(id) ON DELETE CASCADE,
  mapping_type      text NOT NULL DEFAULT 'MANUAL',
  notes             text,
  created_by_employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz,
  CONSTRAINT ad_product_mappings_type_check CHECK (mapping_type IN ('MANUAL', 'URL_UTM', 'DEFAULT')),
  CONSTRAINT ad_product_mappings_unique UNIQUE (campaign_id, sku_id)
);

CREATE INDEX IF NOT EXISTS idx_ad_product_mappings_sku
  ON ad_product_mappings (sku_id);

-- ── order attribution (one order, one attribution row) ──────────────────────
CREATE TABLE IF NOT EXISTS ad_order_attributions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  order_id          uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  campaign_id       uuid NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  ad_id             uuid REFERENCES ads(id) ON DELETE SET NULL,
  attribution_type  text NOT NULL DEFAULT 'MANUAL',
  click_id          text,
  utm_source        text,
  utm_medium        text,
  utm_campaign      text,
  utm_content       text,
  utm_term          text,
  landing_page      text,
  -- The order's own money, copied at attribution time so a later order edit
  -- cannot silently change a past attribution. INR is the reporting currency.
  revenue_currency  varchar(3) NOT NULL DEFAULT 'USD' REFERENCES currencies(code),
  revenue_original  numeric(14, 2) NOT NULL DEFAULT 0,
  revenue_inr       numeric(14, 2) NOT NULL DEFAULT 0,
  status            text NOT NULL DEFAULT 'ACTIVE',
  created_by_employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ad_order_attributions_type_check CHECK (attribution_type IN ('AUTO', 'MANUAL', 'ASSISTED')),
  CONSTRAINT ad_order_attributions_status_check CHECK (status IN ('ACTIVE', 'CANCELLED', 'REFUNDED')),
  CONSTRAINT ad_order_attributions_order_unique UNIQUE (order_id)
);

CREATE INDEX IF NOT EXISTS idx_ad_order_attributions_campaign
  ON ad_order_attributions (campaign_id);

-- ── budgets ─────────────────────────────────────────────────────────────────
-- scope tells which of the optional pointers is set. Only one may be set —
-- checked below — so a budget row can never be ambiguous.
CREATE TABLE IF NOT EXISTS ad_budgets (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  scope           text NOT NULL,
  scope_id        uuid,
  period_month    date NOT NULL,
  budget_amount   numeric(14, 2) NOT NULL DEFAULT 0,
  currency        varchar(3) NOT NULL DEFAULT 'USD' REFERENCES currencies(code),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ad_budgets_scope_check CHECK (scope IN ('COMPANY', 'STORE', 'CAMPAIGN', 'PRODUCT')),
  CONSTRAINT ad_budgets_amount_check CHECK (budget_amount >= 0),
  CONSTRAINT ad_budgets_month_check CHECK (period_month = date_trunc('month', period_month)::date),
  CONSTRAINT ad_budgets_scope_id_check CHECK (
    (scope = 'COMPANY' AND scope_id IS NULL) OR (scope <> 'COMPANY' AND scope_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ad_budgets_key
  ON ad_budgets (company_id, scope, COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid), period_month);

-- ── per-company attribution settings ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ad_attribution_settings (
  company_id        uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  click_window_days integer NOT NULL DEFAULT 7,
  view_window_days  integer NOT NULL DEFAULT 1,
  default_tax_rate  numeric(7, 4),
  default_currency  varchar(3) NOT NULL DEFAULT 'USD' REFERENCES currencies(code),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ad_attribution_settings_window_check CHECK (
    click_window_days BETWEEN 1 AND 30 AND view_window_days BETWEEN 0 AND 7
    AND (default_tax_rate IS NULL OR default_tax_rate >= 0)
  )
);

-- ── capabilities ────────────────────────────────────────────────────────────
INSERT INTO capabilities (code, description) VALUES
  ('meta_ads_view',   'See the Meta Ads tabs inside Store Ad Spend: campaigns, spend, attribution, budgets and reports'),
  ('meta_ads_entry',  'Create campaigns/ad sets/ads and enter daily Meta ad spend'),
  ('meta_ads_review', 'Review submitted Meta ad spend entries (manager stage)'),
  ('meta_ads_approve','Verify and finally approve Meta ad spend, and edit budgets/settings')
ON CONFLICT (code) DO NOTHING;

-- Existing roles: MD/Admin/Higher Authority get everything at once so the
-- screens are usable as soon as the file is run. Finance gets view + the
-- verification stage (accounts check). Everyone else starts without it and an
-- admin can grant it on Roles & Permissions.
INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, c.code
FROM roles r
JOIN capabilities c ON c.code IN ('meta_ads_view', 'meta_ads_entry', 'meta_ads_review', 'meta_ads_approve')
WHERE r.name IN ('MD', 'Admin', 'Higher Authority')
ON CONFLICT DO NOTHING;

INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, c.code
FROM roles r
JOIN capabilities c ON c.code IN ('meta_ads_view', 'meta_ads_approve')
WHERE r.name = 'Finance'
ON CONFLICT DO NOTHING;

-- ── security ────────────────────────────────────────────────────────────────
-- Every read/write goes through the service-role client (server actions, same
-- as Store Ad Spend). RLS is on with no policy, so anon/authenticated keys get
-- nothing at all, and a future direct-client mistake cannot leak spend data.
ALTER TABLE ad_platforms            ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_accounts             ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_campaigns            ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_sets                 ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads                     ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_spend_entries        ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_spend_approvals      ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_product_mappings     ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_order_attributions   ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_budgets              ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_attribution_settings ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE ad_spend_entries IS
  'One day of advertising money for one campaign (optionally one ad set/ad). amount_inr/tax_amount_inr/total_expense_inr are stored, not derived on read.';
COMMENT ON COLUMN ad_spend_entries.amount_inr IS
  'amount_spent × exchange_rate, written by the server action at save time.';
COMMENT ON COLUMN ad_spend_entries.total_expense_inr IS
  'amount_inr + tax_amount_inr. This is the only column a spend total may sum, so tax is never added twice.';
COMMENT ON TABLE ad_order_attributions IS
  'OMS attribution only. Meta-reported purchase counts stay on ad_spend_entries (meta_purchases) and are never mixed into this table.';

COMMIT;

-- Verification (read-only, run after COMMIT):
--   SELECT table_name FROM information_schema.tables
--    WHERE table_name LIKE 'ad_%' ORDER BY 1;
--   SELECT code FROM capabilities WHERE code LIKE 'meta_ads_%';

-- ROLLBACK (run in this order, only if this module is removed):
--   DROP TABLE IF EXISTS ad_spend_approvals, ad_order_attributions,
--     ad_product_mappings, ad_budgets, ad_attribution_settings,
--     ad_spend_entries, ads, ad_sets, ad_campaigns, ad_accounts,
--     ad_platforms CASCADE;
--   DELETE FROM role_capabilities WHERE capability_code LIKE 'meta_ads_%';
--   DELETE FROM capabilities WHERE code LIKE 'meta_ads_%';
