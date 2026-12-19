-- =============================================================================
-- ORDER MANAGEMENT SYSTEM — PostgreSQL schema (Supabase)
-- Nyko Mart / Rugara / CASA ARRA
--
-- Rewritten from the Google Sheets / Apps Script system defined in
-- build.py (32 sheet layouts) and gscript/Code.gs (business logic). This is
-- a NORMALIZED relational design, not a 1:1 sheet-to-table dump — see the
-- mapping table below and webapp/db/SCHEMA_NOTES.md for the full reasoning,
-- open questions and sheet-by-sheet notes.
--
-- ---------------------------------------------------------------------------
-- KEY DESIGN DECISIONS
-- ---------------------------------------------------------------------------
-- 1. PRIMARY KEYS: UUID (gen_random_uuid()) on every transactional/entity
--    table. Reasoning: this becomes a Supabase-backed app exposed over
--    PostgREST/Supabase client to a browser — UUIDs avoid leaking row counts
--    / sequential IDs to the client, work naturally with Supabase Auth (auth
--    user ids are UUIDs, see employees.auth_user_id), and need no central
--    sequence coordination if the app ever writes offline-first or from an
--    edge function. Exception: a handful of pure static lookup tables whose
--    natural key already IS a stable short code — `currencies` (ISO code)
--    and `capabilities` (short string code) — use that code as primary key
--    instead of adding a redundant surrogate UUID.
--
-- 2. company_id FOREIGN KEYS: every per-company table carries a `company_id
--    uuid REFERENCES companies(id)` column instead of a repeated text
--    column ("Nyko Mart" / "Rugara" / "CASA ARRA"). The old system's
--    "All_Orders_Master" + 3 near-identical per-company order tabs collapse
--    into ONE `orders` table with a `company_id` FK (see #3).
--
-- 3. ORDERS: the old system wrote every order TWICE — once to
--    All_Orders_Master and once to the matching company tab (Nyko Mart /
--    Rugara / CASA ARRA), kept in sync by matching ENTRY TIMESTAMP. That
--    duplication was a Google Sheets limitation (Apps Script has no live
--    cross-sheet FILTER), not a real business need. Here there is ONE
--    `orders` table with `company_id`; "give me Nyko Mart's orders" is just
--    `WHERE company_id = ...`, and "give me every order" needs no separate
--    table at all.
--
-- 4. FORMULA-DRIVEN SHEETS become, per case:
--      (a) a GENERATED ALWAYS AS ... STORED column, when the arithmetic
--          only references OTHER COLUMNS IN THE SAME ROW (e.g. Freight
--          Bill's TOTAL AMT = FREIGHT AMT + FUEL AMT + OTHER CHARGES).
--          NOTE: PostgreSQL generated columns cannot reference another
--          generated column, so multi-step same-row formulas are written
--          with the full expression inlined at each step (documented
--          per-column below).
--      (b) a SQL VIEW, when the arithmetic pulls from OTHER TABLES (e.g.
--          Freight Reconciliation's INDEX/MATCH-by-AWB lookups into
--          Dispatch & Invoice, or Net Revenue's cross-sheet SUM). Nothing
--          is stored twice; the view recomputes live, same as the sheet did.
--      (c) application code, when the rule is genuinely conditional /
--          stateful and not expressible as a pure per-row or per-query
--          formula (buyer-batch tagging, duplicate-order detection,
--          document-number *reservation timing*). These are documented as
--          comments on the relevant table, not implemented in SQL — see
--          "BUSINESS RULES ENFORCED IN APPLICATION CODE" below.
--
-- 5. DOCUMENT NUMBERING (e.g. "NM/CN/26-27/0006", "PO-0001-1/2"): the
--    running-sequence PART of this genuinely CAN be done cleanly in
--    PostgreSQL (see section 2, `sequence_counters` + `reserve_next_number()`
--    + BEFORE INSERT triggers on Debit Note / Credit Note / Washing Data /
--    Internal Invoice / HR Letters) using an atomic INSERT ... ON CONFLICT
--    DO UPDATE ... RETURNING, which is race-safe under concurrent inserts
--    without an explicit advisory lock. Order PO/RF/RG numbers use the SAME
--    counter table and function, but are NOT trigger-generated, because
--    *whether* to reserve a fresh number at all is conditional business
--    logic (duplicate-dispatched-order reuse, manual override) that must
--    run in the application before the row is written — see comments on
--    `orders.ref_no` below.
--
-- 6. ENUM TYPES are used for the sheet's FIXED dropdown lists that had no
--    "add a new value" admin function in Code.gs (Status, Shipment Status,
--    Address Type, Duty & Tax Mode, Delivered/NOT Delivered, Bank Status,
--    Payment Type, Invoice Type, Refund Type, Attendance Status/Source,
--    Letter Type). Lists that WERE runtime-extensible in the old system
--    (addCompany_, addItemCategory_, addSize_, addParty) became real master
--    tables instead (`companies`, `item_categories`, `sizes`, `parties`,
--    `skus`), each with the obvious CRUD replacing the old "append to a
--    hidden Lists column" trick.
--
-- 7. "SIZES" is a special case: the source SIZES_LIST has ~280 real-world
--    values with inconsistent case/typos ("5X5 ft" vs "5X5 FT") that were
--    never cleaned up, plus a "CUSTOME SIZE" catch-all. Orders keep BOTH a
--    nullable `size_id` FK (for new entries picked from the clean `sizes`
--    master list) and a raw `size_label` text column (always populated,
--    preserving whatever was actually typed/imported) — see
--    SCHEMA_NOTES.md open question #4.
--
-- =============================================================================
-- BUSINESS RULES ENFORCED IN APPLICATION CODE, NOT SQL
-- (documented here + repeated as a comment at point of use)
-- =============================================================================
-- • BUYER-BATCH SUFFIX ("-1/2, -2/2"): when the same buyer (matched by
--   contact_no digits-only, falling back to buyer_name_address trimmed/
--   lowercased, when contact_no is blank) places more than one order on the
--   same order_date within one company, every one of that buyer's orders
--   that day gets its ref_no suffixed "-position/total" (oldest first),
--   recomputed from scratch on every new/edited order in the batch. A lone
--   order that day keeps its bare ref_no. See orders.ref_no comment.
-- • DUPLICATE-DISPATCHED-ORDER REUSE: before reserving a new PO/RF/RG
--   number, the app checks whether this is really the SAME marketplace
--   order (same buyer-match-key + same marketplace order_no) as an existing
--   order in the SAME company that has ALREADY been dispatched. If so, the
--   new row reuses that existing order's base ref_no instead of getting a
--   fresh number or being pulled into a batch-suffix group.
-- • DOCUMENT-NUMBER RESERVATION TIMING (orders only): a PO/RF/RG number is
--   reserved (via reserve_next_number(), see below) ONLY at the moment an
--   order is actually saved — never when the entry form merely displays a
--   suggested next number — so a person who opens the form and abandons it
--   does not burn/skip a number. Debit Note / Credit Note / Washing Data /
--   Internal Invoice / HR Letters don't have this "preview vs reserve"
--   distinction in the UI, so those use a straightforward BEFORE INSERT
--   trigger instead (see section 2).
-- • CURRENCY CONVERSION: order_value_usd / order_value_inr / exchange_rate
--   are computed by the application at insert/update time (official rate
--   on file as of the order's own date, falling back to a live market
--   estimate, never a silent guess) and then stored — they are NOT SQL
--   GENERATED columns, because the source of truth (exchange_rates) lives
--   in another table and Postgres generated columns cannot reference other
--   tables. exchange_rate_source always records which path was used.
-- =============================================================================


-- =============================================================================
-- SECTION 0 — EXTENSIONS
-- =============================================================================
CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS citext;     -- case-insensitive unique names (parties, item categories, sizes, skus)


-- =============================================================================
-- SECTION 1 — ENUM TYPES  (old Sheet: "Lists" tab dropdown columns that have
-- no runtime "add new value" admin function in Code.gs)
-- =============================================================================
CREATE TYPE order_status AS ENUM
  ('Pending', 'Confirmed', 'In Production', 'Dispatched', 'Delivered', 'Hold', 'Cancelled', 'Returned');

CREATE TYPE shipment_status AS ENUM
  ('Order Placed', 'In Production', 'Ready to Ship', 'Shipped', 'In Transit', 'Delivered', 'Returned', 'Cancelled');

CREATE TYPE address_type AS ENUM ('Residential', 'Commercial');

-- 2026-08-04: user confirmed what the old "WEBSITE/DISPATCH" free-text order
-- column actually meant (open question #5 in SCHEMA_NOTES.md, now resolved)
-- — it records which kind of photo is attached to the order: the single
-- photo taken at dispatch time, vs. the product's website/portal listing
-- photo. A real enum now, not free text.
CREATE TYPE order_photo_type AS ENUM ('Dispatch', 'Website');

CREATE TYPE duty_tax_mode AS ENUM ('CSB-IV', 'CSB-V');

CREATE TYPE delivered_status AS ENUM ('Delivered', 'NOT Delivered');

CREATE TYPE bank_status AS ENUM ('Pending', 'Realized', 'Partially Realized');

CREATE TYPE payment_type AS ENUM ('ADVANCE', 'AGAINST BILL', 'CASH', 'NO BILL', 'SALARY');

-- 2026-08-12: 'Salary'/'Advance' added so a Salary Payment or Employee
-- Advance can be inserted into bill_pass_register (the SAME payable
-- ledger every vendor/courier bill already uses) — see
-- db/2026-08-12-finance-salary-advance.sql for the full rationale.
CREATE TYPE invoice_type AS ENUM
  -- 2026-10-28 — 'OFFICE EXPENSE': an office/service bill entered with a party
  -- now posts to the Finance ledger as a payable (Bill Payment + Party
  -- Ledger) like any other vendor bill. See
  -- db/2026-10-28b-office-expense-finance.sql.
  ('DUTY TAX', 'Purchase', 'FREIGHT INVOICE', 'Printing', 'Washing', 'Disbursement FEE', 'Service', 'JOB WORK', 'Salary', 'Advance', 'OFFICE EXPENSE');

-- 2026-08-12 (round 11): new — the "Approvals (L1)"/"Approvals (L2)"
-- dashboard tiles had no backing workflow anywhere (never built even in
-- the old Apps Script system). Deliberately minimal 2-level chain over
-- bill_pass_register — see db/2026-08-12-round11-unbuilt-dashboard-
-- sections.sql for the full rationale; flagged as a genuine new design,
-- not a port of existing business logic.
CREATE TYPE bill_approval_status AS ENUM ('Pending', 'Approved L1', 'Approved L2', 'Rejected');

CREATE TYPE refund_type AS ENUM ('PARTIAL REFUND', 'FULL REFUND', 'A TO Z CLAIM', 'NO REFUND', 'CUSTOM TAX');

-- Not in the old system — needed because Dispatch & Refund / FBA Refund /
-- No Dispatch & Refund (3 near-identical sheets) are unified into one
-- `refunds` table (see section 14); this discriminates which of the 3 a
-- given row came from (FBA Refund has no ITEM ID; No Dispatch & Refund adds
-- a REASON field — both nullable on the unified table).
CREATE TYPE refund_source AS ENUM ('DISPATCH', 'FBA', 'NO_DISPATCH');

-- 2026-08-11: 'Holiday' added (a specific calendar date, e.g. Diwali —
-- varies year to year) alongside the pre-existing 'Week Off' (the
-- recurring weekly-off day, see companies.weekly_off_days below) — kept
-- distinct rather than merged into one bucket, though the payroll report
-- treats both identically (never Absent, never deducted).
CREATE TYPE attendance_status AS ENUM ('Present', 'Absent', 'Week Off', 'Half Day', 'Leave', 'Late', 'Holiday');

CREATE TYPE attendance_source AS ENUM ('Web Punch', 'TeamOffice Import', 'Manual Entry', 'Biometric');

-- 2026-08-07: Employee Master expansion — see employees table below.
CREATE TYPE employee_gender AS ENUM ('Male', 'Female');
CREATE TYPE employee_marital_status AS ENUM ('Married', 'Unmarried');

CREATE TYPE letter_type AS ENUM (
  'Joining Letter', 'Offer Letter', 'Promotion Letter', 'Increment Letter',
  'Experience Letter', 'Relieving Letter', 'Warning Letter', 'Salary Slip',
  'Termination Letter', 'Custom / Other Letter'   -- 2026-08-27: Termination Letter (db/2026-08-27-hr-letters-record-and-dispatch-no.sql)
);


-- =============================================================================
-- SECTION 2 — CORE REFERENCE DATA: companies, stores, currencies, roles/capabilities, employees
-- =============================================================================

-- Old sheets: Company_Registry (hidden) + Company_Stores (hidden) + the
-- legacy COMPANY_STORE_MAP/REF_SHORT_PREFIX fallback in Code.gs.
CREATE TABLE companies (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL UNIQUE,             -- "Nyko Mart" / "Rugara" / "CASA ARRA" / any admin-added company
  short_code    text NOT NULL UNIQUE,             -- "NM" / "RUG" / "CA" — used in document numbers (NM/CN/26-27/0006)
  ref_prefix    text NOT NULL UNIQUE,             -- "PO" / "RG" / "RF" — used in order ref numbers (PO-0001)
  active        boolean NOT NULL DEFAULT true,    -- old Company_Registry.ACTIVE ("No" = hidden from login flow)
  logo_url      text,                              -- new (2026-08-04, webapp rewrite) — dashboard header branding, no old-system equivalent
  -- 2026-08-06: sales_invoices' "Master Invoice No." prefix (see
  -- claude/invoice-origin-declarations-and-numbering.md section 3/5) — one
  -- fixed prefix per company (NYM/RA/CASA), separate from ref_prefix
  -- (PO/RF/RG, which is per-ORDER not per-invoice) and from
  -- stores.invoice_ref_prefix (which is per-STORE/marketplace, not company).
  -- 2026-09-20: per-company order-notify destinations (see
  -- db/2026-09-20-company-order-notify-channels.sql). NULL falls back to
  -- the global env var, so existing behavior is unchanged until each
  -- company's group/chat id is confirmed and filled in.
  whapi_group_id text,
  telegram_chat_id text,
  master_invoice_prefix text,
  -- 2026-11-27 (audit #2 — RLS scope): companies that share data (Nyko Mart /
  -- Rugara / CASA ARRA run from one premises and share order + bill reads).
  -- Points at the group's ROOT company; NULL = this company is its own
  -- group. auth_company_ids() expands a session's accessible companies to
  -- their whole group, and every company-scoped RLS policy compares against
  -- that list — see db/2026-11-27-company-scoped-rls.sql.
  group_company_id uuid REFERENCES companies(id),
  -- 2026-08-11: recurring weekly-off day(s) for attendance/payroll, e.g.
  -- every Sunday off. 0=Sunday..6=Saturday (matches both JS Date.getDay()
  -- and Postgres EXTRACT(DOW FROM date)). See holidays table (SECTION 16)
  -- for one-off calendar-date holidays, which this is deliberately kept
  -- separate from.
  weekly_off_days int[] NOT NULL DEFAULT '{0}',
  -- 2026-10-13 (B2B PI export details) — the SELLER / EXPORTER DETAILS
  -- block on printed B2B documents (address, IEC, PAN, GSTIN where
  -- applicable, business email/phone). NULL prints "To be provided".
  business_address text,
  iec_no            text,
  pan_no            text,
  gstin             text,
  business_email    text,
  business_phone    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE companies IS
  'Old sheets: Company_Registry + Company_Stores headers. addCompany_() in Code.gs is now a plain INSERT '
  '(no more runtime append-to-hidden-column trick, no more per-workbook 500-row dropdown-range headroom).';

-- Old sheet: Company_Profiles — one row per company, the invoicing/bank
-- block. Kept as its own 1:1 table (not columns on `companies`) since it's
-- logically a distinct "for invoice generation" concern and may later need
-- versioning (bank details changing over time) that `companies` shouldn't
-- carry.
CREATE TABLE company_profiles (
  company_id    uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  address       text,
  phone         text,
  whatsapp      text,
  email         text,
  iec           text,          -- Importer-Exporter Code
  gstin         text,
  bank_name     text,
  account_no    text,
  ifsc_code     text,
  ad_code       text,          -- Authorised Dealer code (customs)
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Old sheets: Lists!B/C/D ("Nyko Mart Stores" / "Rugara Stores" / "CASA
-- ARRA Stores") + Lists!A ("All Stores"), later replaced by Company_Stores.
-- "Jaipur Arts (Website)" is a Nyko Mart store, not a separate company —
-- that's just a row here with company_id = Nyko Mart's id.
CREATE TABLE stores (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  name          text NOT NULL,
  active        boolean NOT NULL DEFAULT true,
  -- 2026-08-06: sales_invoices' customer-facing "Invoice No." prefix (see
  -- claude/invoice-origin-declarations-and-numbering.md section 3/5) —
  -- confirmed per-STORE/marketplace, not per-company: Nyko Mart's Etsy+
  -- Website stores share "NL", but its Amazon stores are "AN" and eBay is
  -- "EBY". Nullable — a newly-added store has no prefix until an admin
  -- sets one (see db/2026-08-06-invoice-prefixes.sql for the seed mapping
  -- of all 17 existing stores); invoice generation refuses to proceed
  -- without one rather than silently guessing.
  invoice_ref_prefix text,
  UNIQUE (company_id, name)
);
CREATE INDEX idx_stores_company ON stores(company_id);

-- Old sheet: Lists!V ("Currencies"). Natural-key PK (ISO-ish code) rather
-- than a surrogate UUID — see design decision #1: this is a pure static
-- lookup whose code IS the identity, and is referenced directly by
-- exchange_rates and orders without needing a join to get the code back.
CREATE TABLE currencies (
  code          varchar(3) PRIMARY KEY,   -- 'USD', 'EUR', 'INR', ...
  name          text NOT NULL
);

-- Old: ROLES_LIST (Lists!L) as a flat array + ROLE_CAPABILITIES hardcoded
-- object in Code.gs. Normalized into 3 tables per the task's explicit ask.
CREATE TABLE roles (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL UNIQUE   -- 'Order Entry', 'Logistics', 'Finance', 'MD', 'Admin', ...
);

CREATE TABLE capabilities (
  code          text PRIMARY KEY,      -- 'order_entry', 'csv_upload', 'doc_entry', 'crm_dashboard', ...
  description   text
);

CREATE TABLE role_capabilities (
  role_id         uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  capability_code text NOT NULL REFERENCES capabilities(code) ON DELETE CASCADE,
  PRIMARY KEY (role_id, capability_code)
);
COMMENT ON TABLE role_capabilities IS
  'Replaces the hardcoded ROLE_CAPABILITIES object in Code.gs. capabilitiesForRole_()/hasCapability_() '
  'become: SELECT capability_code FROM role_capabilities WHERE role_id = ...';

-- Old sheet: Employees. verifyCredentials_()/requireCapability_() in
-- Code.gs re-check name+password+role server-side on every privileged call
-- — that pattern (never trust a client-claimed role) should carry over to
-- the web app's own auth/session layer, just backed by this table (and,
-- ideally, Supabase Auth — see auth_user_id below) instead of a plaintext
-- PASSWORD column. SECURITY: the old system stored PASSWORD as plain text
-- in a spreadsheet cell (explicitly flagged in its own comments as "not
-- enterprise-grade"). Do NOT carry that forward — see SCHEMA_NOTES.md open
-- question #1.
CREATE TABLE employees (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  auth_user_id    uuid UNIQUE,           -- FK to Supabase auth.users(id) once real auth is wired up; nullable during migration
  name            text NOT NULL,
  email           text UNIQUE,           -- 2026-08-06: denormalized copy of the auth.users login email — added for the
                                          -- in-app "create new employee login" admin screen (was previously created by
                                          -- hand in the Supabase dashboard). Postgres UNIQUE allows multiple NULLs, so
                                          -- this stays optional for any row created before this column existed.
  role_id         uuid NOT NULL REFERENCES roles(id),
  active          boolean NOT NULL DEFAULT true,
  password_hash   text,                  -- bcrypt/argon2 hash — NEVER plaintext (unlike the old PASSWORD column)
  employee_code   text,                  -- ties to the TeamOffice biometric export's "Empcode" column
  designation     text,
  date_of_joining date,

  -- 2026-08-07: Employee Master expansion (full profile) + birthday/
  -- anniversary celebration feature. anniversary_date is only meaningful
  -- when marital_status = 'Married' — the app UI hides/shows that field
  -- accordingly rather than the DB enforcing it, since an Unmarried row
  -- legitimately just leaves it null forever.
  whatsapp_no             text,
  gender                  employee_gender,
  marital_status          employee_marital_status,
  dob                     date,
  anniversary_date        date,
  photo_url                text,      -- direct image URL (same pattern as companies.logo_url) — no upload widget built yet
  family_contact_1_name       text,
  family_contact_1_relation    text,
  family_contact_1_number       text,
  family_contact_2_name          text,
  family_contact_2_relation       text,
  family_contact_2_number          text,

  -- 2026-08-22: dashboard theme system — per-employee preference (see
  -- db/2026-08-22-employee-theme-prefs.sql). theme_id is one of the 5
  -- preset theme keys (see src/lib/theme/themes.ts); custom_accent_color
  -- is an optional hex override of just the active theme's accent
  -- variable. Both NULL = using the default theme ('navy-gold') with no
  -- accent override.
  theme_id                text,
  custom_accent_color     text,

  -- 2026-09-11: Payroll Phase 1 — statutory identity + bank details for
  -- disbursement/payslips (see db/2026-09-11-payroll-ctc-structure-and-
  -- statutory-fields.sql). All nullable, filled in per employee from Edit
  -- Details as needed — none of this existed before.
  pan_number                 text,
  uan_number                 text,   -- EPFO Universal Account Number — distinct from the employer-assigned PF account number
  pf_number                  text,
  esi_number                 text,
  bank_account_holder_name   text,
  bank_account_no            text,
  bank_ifsc                  text,
  bank_name                  text,

  -- 2026-09-11: Payroll Phase 3 — org chart (see
  -- db/2026-09-11-core-hr-onboarding-orgchart-documents.sql). NULL = shown
  -- as a top-level node on /dashboard/admin/employees/org-chart.
  reports_to_employee_id     uuid REFERENCES employees(id),

  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)              -- matches old verifyCredentials_()'s (company, name) lookup key
);
CREATE INDEX idx_employees_company ON employees(company_id);
CREATE UNIQUE INDEX idx_employees_code ON employees(employee_code) WHERE employee_code IS NOT NULL;
ALTER TABLE employees
  ADD CONSTRAINT employees_theme_id_check
    -- 'nova' added 2026-09-08 — see db/2026-09-08-nova-theme.sql.
    -- 'clay' added 2026-09-09 — see db/2026-09-09-clay-theme.sql.
    CHECK (theme_id IS NULL OR theme_id IN ('navy-gold', 'day', 'eye-comfort', 'night', 'ocean', 'nova', 'clay'));
ALTER TABLE employees
  ADD CONSTRAINT employees_custom_accent_color_check
    CHECK (custom_accent_color IS NULL OR custom_accent_color ~ '^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$');

-- 2026-08-05: user confirmed real staff routinely work across all 3
-- companies from ONE login (not one login per company, which is what a bare
-- employees.company_id would imply). employees.company_id stays as the
-- employee's HOME/default company (still required — used as the default
-- selection and for things like entry_by_employee_id lineage); this table
-- is the actual "which companies can this login act as" grant list, checked
-- by the web app's company-switcher (see src/lib/auth/require-capability.ts)
-- instead of hard-coding company_id from the session alone.
CREATE TABLE employee_company_access (
  employee_id   uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  company_id    uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  PRIMARY KEY (employee_id, company_id)
);
COMMENT ON TABLE employee_company_access IS
  'Which companies a login may switch into and act as, in addition to their home employees.company_id. '
  'A row here for (employee, their own home company) is redundant but harmless — the app always treats '
  'the home company as accessible regardless of what is in this table.';

-- 2026-08-08: "AD SPEND VALI JO ENTRY HAI VO SIRF UTNI HI ENTRY DIKHNI
-- CHAHIYE JIS BANDE KO JIS STORE PAR KAAM KAR RAHA HAI" — which store(s) a
-- login is actually assigned to work on, distinct from employee_company_
-- access above (which company a login may switch into). Used to scope the
-- Store Ad Spend module: an employee with only ad_spend_entry (no
-- ad_spend_report_all) sees/enters only their own assigned store(s); an
-- empty row set here means "no store assigned yet" (sees nothing, not
-- everything — never default-open). Employees with ad_spend_report_all
-- (Finance/Higher Authority/MD/Admin) bypass this table entirely and see
-- every store. No self-service UI beyond the Employees admin screen's
-- "Store Access" panel (employee_admin capability).
CREATE TABLE employee_store_access (
  employee_id   uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  store_id      uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  -- 2026-11-21 (round 2) — NULL = permanent grant; a date = temporary access
  -- that stops on its own (require-capability.ts filters expired rows).
  valid_until   date,
  PRIMARY KEY (employee_id, store_id)
);
CREATE INDEX idx_employee_store_access_store ON employee_store_access(store_id);

-- 2026-11-21 (round 2) — who granted/revoked which Store Access, and when.
CREATE TABLE employee_store_access_log (
  id                  bigserial PRIMARY KEY,
  employee_id         uuid REFERENCES employees(id) ON DELETE CASCADE,
  store_id            uuid REFERENCES stores(id) ON DELETE CASCADE,
  actor_employee_id   uuid REFERENCES employees(id) ON DELETE SET NULL,
  action              text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_employee_store_access_log_employee
  ON employee_store_access_log(employee_id, created_at DESC);


-- =============================================================================
-- SECTION 3 — DOCUMENT / REFERENCE-NUMBER SEQUENCING INFRASTRUCTURE
-- Old sheet: Counters (hidden). Old logic: getNextRefNo()/reserveNextRefNo_()
-- (order PO/RF/RG numbers, no FY reset) and doc_number_formula() (Debit
-- Note/Credit Note/Washing Data/Internal Invoice, resets every Indian FY)
-- and getNextLetterRefNo_() (HR letters, no FY reset, composite counter key).
-- All three now share ONE counters table + ONE atomic reservation function.
-- =============================================================================

CREATE TABLE sequence_counters (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  scope         text NOT NULL,     -- 'ORDER_REF' | 'DOC_CH' | 'DOC_DN' | 'DOC_CN' | 'DOC_II' | 'DOC_JV' | 'DOC_MOC' | 'DOC_SHC' | 'DOC_RC' | 'LETTER_JL' | 'LETTER_PL' | ...
  fy_label      text NOT NULL DEFAULT '',   -- '' = no financial-year reset (order refs, letters); '26-27' etc. when it does
  last_number   integer NOT NULL DEFAULT 0,
  UNIQUE (company_id, scope, fy_label)
);
COMMENT ON COLUMN sequence_counters.fy_label IS
  'Empty string (not NULL) is the deliberate "no FY" sentinel — a UNIQUE constraint on a nullable column '
  'treats every NULL as distinct in Postgres, which would silently break the one-row-per-company-per-scope '
  'invariant this counter depends on.';

-- Indian financial year label from a date, e.g. 2026-07-15 -> '26-27',
-- 2026-04-01 -> '26-27', 2026-03-31 -> '25-26'. Mirrors fy_formula() in
-- build.py exactly (April = start of FY). Computed from the ROW'S OWN date
-- (never CURRENT_DATE/now()), same reasoning as the original: a document
-- generated today must never silently relabel itself once the FY turns over.
CREATE OR REPLACE FUNCTION fy_label(p_date date) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT to_char(p_date - (CASE WHEN EXTRACT(MONTH FROM p_date) < 4 THEN interval '1 year' ELSE interval '0 year' END), 'YY')
         || '-' ||
         to_char(p_date + (CASE WHEN EXTRACT(MONTH FROM p_date) < 4 THEN interval '0 year' ELSE interval '1 year' END), 'YY');
$$;

-- Atomic reserve-and-increment: race-safe under concurrent callers via
-- INSERT ... ON CONFLICT DO UPDATE (Postgres resolves this with a row-level
-- lock internally — no explicit advisory lock needed, matching the safety
-- guarantee the old system got from Apps Script's LockService).
-- p_use_fy = false -> scope never resets (order ref numbers, letter numbers).
-- p_use_fy = true  -> scope resets every Indian FY, keyed by p_as_of_date
--                     (Debit Note / Credit Note / Washing Data / Internal
--                     Invoice — always the DOCUMENT's own date, never today).
CREATE OR REPLACE FUNCTION reserve_next_number(
  p_company_id uuid, p_scope text, p_use_fy boolean, p_as_of_date date DEFAULT CURRENT_DATE
) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  v_fy text := CASE WHEN p_use_fy THEN fy_label(p_as_of_date) ELSE '' END;
  v_num integer;
BEGIN
  INSERT INTO sequence_counters (company_id, scope, fy_label, last_number)
  VALUES (p_company_id, p_scope, v_fy, 1)
  ON CONFLICT (company_id, scope, fy_label)
  DO UPDATE SET last_number = sequence_counters.last_number + 1
  RETURNING last_number INTO v_num;
  RETURN v_num;
END;
$$;

-- Order ref number formatting: "PO-0001" (prefix + '-' + 4-digit, no FY).
-- Application calls: SELECT format_order_ref_no(ref_prefix, reserve_next_number(company_id, 'ORDER_REF', false))
-- FROM companies WHERE id = ... — see orders.ref_no comment for WHY this is
-- an explicit app-layer call rather than a trigger/DEFAULT.
CREATE OR REPLACE FUNCTION format_order_ref_no(p_prefix text, p_num integer) RETURNS text
LANGUAGE sql IMMUTABLE AS $$ SELECT p_prefix || '-' || lpad(p_num::text, 4, '0'); $$;

-- Document number formatting: "NM/CN/26-27/0006" (company short_code / doc
-- type code / FY / 4-digit sequence). Used by the BEFORE INSERT triggers
-- below (section 10) on debit_notes/credit_notes/washing_entries/internal_invoices.
CREATE OR REPLACE FUNCTION format_document_no(p_company_short_code text, p_doc_type text, p_fy text, p_num integer) RETURNS text
LANGUAGE sql IMMUTABLE AS $$ SELECT p_company_short_code || '/' || p_doc_type || '/' || p_fy || '/' || lpad(p_num::text, 4, '0'); $$;

-- sales_invoices numbering: "NL-26-27-001" (prefix / FY / 3-digit sequence,
-- hyphen-separated) — 2026-08-06 user's explicit decision, confirmed over
-- the real historical samples' different "NL-170-26-27" (sequence-first)
-- ordering (see claude/invoice-origin-declarations-and-numbering.md section
-- 3). Used for BOTH the customer-facing Invoice No. (prefix = the order's
-- store.invoice_ref_prefix) and the Master Invoice No. (prefix = the
-- company's master_invoice_prefix) — same format, different prefix source.
CREATE OR REPLACE FUNCTION format_invoice_no(p_prefix text, p_fy text, p_num integer) RETURNS text
LANGUAGE sql IMMUTABLE AS $$ SELECT p_prefix || '-' || p_fy || '-' || lpad(p_num::text, 3, '0'); $$;

-- Generic BEFORE INSERT trigger function: reserves + formats a document
-- number for any table with (company_id, <date column>, document_no)
-- shaped like the 4 document sheets below. TG_ARGV[0] = date column name,
-- TG_ARGV[1] = doc type code, TG_ARGV[2] = target column name.
CREATE OR REPLACE FUNCTION trg_assign_document_no() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_short_code text;
  v_num integer;
  v_fy text;
  v_doc_date date;
BEGIN
  EXECUTE format('SELECT ($1).%I', TG_ARGV[0]) INTO v_doc_date USING NEW;
  SELECT short_code INTO v_short_code FROM companies WHERE id = NEW.company_id;
  v_fy := fy_label(COALESCE(v_doc_date, CURRENT_DATE));
  v_num := reserve_next_number(NEW.company_id, 'DOC_' || TG_ARGV[1], true, COALESCE(v_doc_date, CURRENT_DATE));
  EXECUTE format('SELECT format_document_no($1, $2, $3, $4)') INTO NEW
    USING v_short_code, TG_ARGV[1], v_fy, v_num; -- placeholder; real per-table triggers set the field directly (see below)
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION trg_assign_document_no() IS
  'Illustrative generic version — in practice each of the 4 document tables below defines its own small '
  'BEFORE INSERT trigger function (trg_debit_notes_doc_no etc.) that sets its own named column directly, '
  'since dynamic column assignment via EXECUTE on a ROW variable is awkward/fragile in plpgsql. Kept here '
  'to show the shared reserve_next_number()/format_document_no() building blocks; the real per-table '
  'triggers are defined next to each table in section 10.';


-- =============================================================================
-- SECTION 4 — CATALOG MASTERS: item categories, sizes, SKUs, parties (vendors), exchange rates
-- =============================================================================

-- Old: Lists!F ("Item Categories"), extended at runtime by addItemCategory_().
-- 2026-08-06: hsn_code added — the CSB-V/CSB-IV invoice's item table needs a
-- per-category HSN code (see real sample invoices NL1702627.pdf/ERG122627.pdf/
-- ERG092627.pdf) printed against every line item. Nullable because we only
-- have confirmed codes for 3 of 9 real categories so far; invoice generation
-- must not silently print a blank/wrong HSN — validate it's set before
-- allowing an invoice to be created for that category.
-- 2026-08-11: harmonized_tariff_number added — "HSN code ke sath ek coloum
-- Harmonized Tariff Number" (a column alongside HSN code). HSN is the
-- universal 6-digit code; several destination countries extend it with
-- their own longer national tariff schedule (e.g. USA's 10-digit HTS —
-- see https://hts.usitc.gov/). Same nullable/manual-entry pattern as
-- hsn_code above (no per-country lookup — the business enters whichever
-- code applies for their typical destination, same as HSN).
CREATE TABLE item_categories (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                      citext NOT NULL UNIQUE,
  hsn_code                  text,
  harmonized_tariff_number  text
);

-- Old: Lists!T ("Sizes", ~280 messy real-world values), extended at runtime
-- by addSize_(). See top-of-file design decision #7 — orders keeps both a
-- FK here AND a raw text fallback because the source data doesn't cleanly
-- match this list 1:1.
CREATE TABLE sizes (
  id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label   citext NOT NULL UNIQUE
);

-- Old sheet: SKU_Master (CATEGORY, SKU CODE, NOTES).
CREATE TABLE skus (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_category_id  uuid REFERENCES item_categories(id),
  sku_code          citext NOT NULL UNIQUE,
  notes             text
);

-- Old sheet: Party Master (vendors/couriers/service providers). Also the
-- source of the Stock module's "SOURCE" dropdown (JK/HT/APL/AK Enterprises/
-- Shivam are rows here with type = 'Stock Source / Raw Material Unit') —
-- see section 11. citext + a unique index gives us addParty()'s
-- case-insensitive dedup rule ("RUKSAR BANO" vs "M/s RUKSAR BANO" was
-- flagged manually in the source data, not auto-merged — that stays a
-- migration-time human judgment call, not something the DB can decide).
CREATE TABLE parties (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          citext NOT NULL UNIQUE,
  party_type    text,             -- old "TYPE" column — free text (e.g. "Courier /international shipping")
  payment_type  payment_type,
  invoice_type  invoice_type,
  address       text,
  contact_no    text,
  email         text,
  gst           text,
  remark        text,
  -- 2026-08-12 (round 8): a vendor's own bank details, so a Bill Pass
  -- Register payment can be made without hunting the physical bill for
  -- account info. Same shape as company_profiles' own bank_name/
  -- account_no/ifsc_code. account_holder_name is only set when it
  -- genuinely differs from the party's own name.
  bank_name             text,
  account_no            text,
  ifsc_code             text,
  account_holder_name   text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Old sheet: Exchange Rate Master. One row per currency per rate change —
-- computeCurrencyConversion_() in Code.gs looks up whichever row is most
-- recent ON OR BEFORE the order's own date, never "the latest", so a
-- historical order keeps the rate in effect when it was placed even after
-- newer rates are added. get_official_rate_as_of() below is the SQL
-- equivalent of that lookup (the app still owns the "official rate ->
-- live-market-estimate -> unavailable" fallback CHAIN, since the live-rate
-- fetch is an external HTTP call the DB can't make — see business rules
-- note at the top on currency conversion).
CREATE TABLE exchange_rates (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  currency_code       varchar(3) NOT NULL REFERENCES currencies(code),
  effective_from      date NOT NULL,
  rate_to_inr         numeric(14,6) NOT NULL CHECK (rate_to_inr > 0),
  notification_no     text,       -- CBIC / ICEGATE notification reference
  remark              text,
  entered_by          uuid REFERENCES employees(id),
  entered_on          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (currency_code, effective_from)
);
CREATE INDEX idx_exchange_rates_lookup ON exchange_rates (currency_code, effective_from DESC);

-- 2026-10-15b — DISPOSABLE live-rate cache (base USD), kept deliberately
-- apart from exchange_rates above, which is the legal/customs rate master
-- (one row per currency per CBIC notification, entered by Finance) and must
-- never be overwritten by an API feed. This one only converts ad-spend
-- figures on screen (e.g. the Amazon country-wise Budget/Spend totals) and is
-- refreshed from open.er-api.com when older than 12 hours — see
-- db/2026-10-15b-fx-rate-cache.sql and src/lib/fx/rates.ts.
CREATE TABLE fx_rate_cache (
  base_currency       varchar(3) NOT NULL,
  quote_currency      varchar(3) NOT NULL,
  rate                numeric(18,8) NOT NULL CHECK (rate > 0),
  source              text NOT NULL DEFAULT 'open.er-api.com',
  market_updated_at   timestamptz,
  fetched_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (base_currency, quote_currency)
);

-- 2026-10-17 — automatic customs/export rates (DGFT → ICEGATE → eximin.net)
-- snapshot, refreshed by src/lib/fx/customs.ts when older than 12 hours. See
-- db/2026-10-17-customs-exchange-rates.sql for the full rationale.
--
-- 2026-11-14: RENAMED from customs_exchange_rates to customs_rate_snapshot.
-- The name customs_exchange_rates now belongs to the permanent effective-dated
-- rate register (SECTION 17k at the end of this file) that the customs module
-- reads. This table stays exactly what it always was — the disposable cache
-- behind the Exchange Rate Master page.
CREATE TABLE customs_rate_snapshot (
  currency_code    varchar(3) PRIMARY KEY,
  currency_name    text,
  import_rate      numeric(14,6) CHECK (import_rate IS NULL OR import_rate > 0),
  export_rate      numeric(14,6) NOT NULL CHECK (export_rate > 0),
  effective_date   date,
  notification_no  text,
  source           text NOT NULL DEFAULT 'eximin.net',
  source_url       text,
  fetched_at       timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION get_official_rate_as_of(p_currency_code varchar(3), p_as_of date)
RETURNS TABLE (rate_to_inr numeric, effective_from date)
LANGUAGE sql STABLE AS $$
  SELECT er.rate_to_inr, er.effective_from
  FROM exchange_rates er
  WHERE er.currency_code = p_currency_code AND er.effective_from <= p_as_of
  ORDER BY er.effective_from DESC
  LIMIT 1;
$$;

-- ...and because its body calls auth.uid(), guard the auth schema itself:
-- this file is ALSO applied to a plain throwaway Postgres (local type-gen /
-- CI schema-check) that has no auth schema — see the RLS-section comment
-- near the messaging tables for the original statement of that rule. On
-- Supabase the real auth.uid() exists and this block does nothing.
DO $auth_uid_stub_present$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'auth') THEN
    CREATE SCHEMA auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
    AS $fn$ SELECT NULL::uuid $fn$;
  END IF;
END
$auth_uid_stub_present$;

-- 2026-09-19 (audit fix, item C6) — current_employee_id() existed live but
-- was never added here (no tracked migration file defines it either — it
-- was created directly at some point). Backfilled from its live definition
-- so this file stops silently missing a function several RLS policies key
-- off of.
CREATE OR REPLACE FUNCTION current_employee_id()
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT id FROM employees WHERE auth_user_id = auth.uid();
$$;


-- =============================================================================
-- SECTION 5 — ORDERS  (old: All_Orders_Master + Nyko Mart + Rugara + CASA ARRA — collapsed into ONE table)
-- =============================================================================

CREATE TABLE orders (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id               uuid NOT NULL REFERENCES companies(id),
  store_id                 uuid NOT NULL REFERENCES stores(id),

  -- Old "SN NO." (a per-tab "=ROW()-1" auto-number) is dropped entirely —
  -- it was a presentational row counter, not real data; `id` + created_at
  -- ordering replaces it.

  remark                   text,
  automation_tag           text,      -- 2026-08-24: set by the automation rules engine's "set_tag" action (see db/2026-08-24-automation-rules.sql) — free text, purely informational
  order_date               date NOT NULL,

  -- PO NO. / RF NO. / RG NO. — company-specific label (see companies.ref_prefix),
  -- base number reserved via reserve_next_number(company_id,'ORDER_REF',false)
  -- + format_order_ref_no(), NOT a DB default/trigger — see "BUSINESS RULES
  -- ENFORCED IN APPLICATION CODE" at top: whether to reserve a fresh number,
  -- reuse a dispatched duplicate's number, or accept a manually-typed number
  -- is conditional logic that must run BEFORE the insert. The "-position/total"
  -- buyer-batch suffix (e.g. "-1/2") is appended/rewritten by application code
  -- across potentially several sibling rows after a save — also not SQL.
  ref_no                   text NOT NULL,
  -- Generated (same-row, deterministic) helper so the app/queries can find
  -- "every row in this buyer's batch" without re-implementing the regex
  -- client-side. Purely an index aid — NOT unique (siblings in a batch
  -- legitimately share this value with different suffixes).
  ref_no_base              text GENERATED ALWAYS AS (regexp_replace(ref_no, '-\d+/\d+$', '')) STORED,

  po_date                  date,
  delivery_date            date,
  marketplace_order_no     text,      -- old "ORDER NO." — the portal's own order id
  status                   order_status NOT NULL DEFAULT 'Pending',
  dispatch_date            date,

  photo_url                text,      -- old =IMAGE(url) formula; raw URL only, thumbnailing is a UI concern now
  -- 2026-09-18: ALL photo links for the order (multi-photo support). See
  -- db/2026-09-18-orders-multi-photo-and-capability-sync.sql — photo_url
  -- above stays the canonical FIRST photo (thumbnail/print/WhatsApp);
  -- photo_urls = [photo_url, extra2, ...], nulls/empties trimmed.
  photo_urls               text[],

  sku_id                   uuid REFERENCES skus(id),
  sku_label                text,      -- raw fallback (see design decision #7's sibling reasoning for SKU)
  size_id                  uuid REFERENCES sizes(id),
  size_label               text,      -- raw fallback — always populated; see design decision #7
  qty                      integer NOT NULL DEFAULT 1 CHECK (qty > 0),
  item_category_id         uuid NOT NULL REFERENCES item_categories(id),

  vendor_party_id          uuid REFERENCES parties(id),   -- old "VENDOR" — backend-only, filled in after order entry
  vendor_date               date,
  received_date            date,
  estimated_dispatch_date  date,
  late_order               boolean NOT NULL DEFAULT false,   -- backend-only, defaults false ("NO") at entry

  buyer_name_address       text,      -- old "BUYER NAME & ADDRESS" — single free-text field in the source; see
                                       -- SCHEMA_NOTES.md open question #3 on why this wasn't split further

  -- 2026-08-22 (folded back 2026-09-19 from
  -- db/2026-08-22-orders-buyer-country.sql): auto-derived buyer country,
  -- written by app code (src/lib/geo/parse-country.ts) from buyer_name_address
  -- at order entry/edit — plain column, not DB-GENERATED (parsing logic is
  -- maintainable in TS; see the migration header).
  buyer_country                 text,

  -- 2026-09-08 (folded 2026-09-19 from
  -- db/2026-09-08-order-address-fields-and-vendor-assignments.sql):
  -- structured buyer address. Auto-filled client-side from postal code +
  -- destination_country where a free lookup covers the country (see
  -- src/lib/postal-lookup.ts); always employee-editable. buyer_name_address
  -- above stays the fallback for old orders.
  buyer_address1            text,
  buyer_address2            text,
  buyer_address3            text,
  buyer_city                text,
  buyer_state               text,
  buyer_postal_code         text,
  contact_no               text,
  email_id                 text,
  tax_id                   text,      -- legacy generic VAT/IOSS/Tax ID field — superseded 2026-08-11 by the 3
                                       -- separate fields below; kept for old orders, no longer written by new UI.

  -- 2026-08-11: "EORI NO, VAT No, IOSS no order entry me pahle se mojud
  -- hota hai automatic aane chahiye lekin edit mode me rahe" — separate
  -- fields (replacing the single generic tax_id above) so Invoice
  -- generation can auto-pull the correct one instead of guessing.
  -- destination_country likewise moves here from being invoice-only, since
  -- buyer_name_address is a single free-text field and can't be reliably
  -- parsed for country — see src/app/dashboard/invoices/actions.ts's
  -- auto-pull logic. All usually blank; only applicable for UK/EU
  -- shipments (destination_country obviously always applies).
  vat_number                text,
  eori_number                text,
  ioss_number                text,
  destination_country        text,

  address_type             address_type NOT NULL DEFAULT 'Residential',
  photo_type               order_photo_type,  -- old "WEBSITE/DISPATCH" — Dispatch photo vs. Website listing photo (2026-08-04, confirmed by user)
  colour                   text,

  entry_by_employee_id     uuid NOT NULL REFERENCES employees(id),  -- old "CHECK BY / ORDER ENTRY BY" free-typed name;
                                                                     -- the web app always knows this from the logged-in session
  advance_tracking         text,      -- backend-only, filled in later by whoever manages dispatch/tracking
  final_tracking            text,
  shipment_status           shipment_status NOT NULL DEFAULT 'Order Placed',
  tassel_fringes            boolean,

  entry_timestamp           timestamptz NOT NULL DEFAULT now(),

  -- 2026-08-06: "WHATS APP INTIGRATION" — item 5. No WhatsApp Business API
  -- is used (user chose the simpler route: share via the order-entry
  -- employee's OWN WhatsApp, using the Web Share API / wa.me link from the
  -- browser — see order-whatsapp-button.tsx). This column only tracks
  -- "has someone triggered the share for this order yet" so the Order
  -- Entry list can show a status + only prompt again for orders not sent.
  -- Not proof of delivery — the actual send/confirm still happens inside
  -- WhatsApp itself, outside this app's control.
  --
  -- 2026-11-27 (audit 3.10) — DEPRECATED / READ-ONLY. The single source of
  -- truth is order_whatsapp_messages (one row per message actually sent, with
  -- delivery/read state). This column is no longer written; the Orders and
  -- Order-Entry badges fall back to it only for sends that pre-date the log.
  -- See db/2026-11-27-orders-whatsapp-sent-at-deprecated.sql.
  whatsapp_sent_at          timestamptz,

  -- Multi-currency (2026-08-01 round). order_value_usd/order_value_inr/
  -- exchange_rate_source are APPLICATION-COMPUTED (see business rules note
  -- at top) via the same official-rate/live-estimate/unavailable chain as
  -- computeCurrencyConversion_() — recomputed on every insert AND every
  -- edit (using the order's own unchangeable order_date), never trusted
  -- from a client-supplied number.
  order_currency            varchar(3) NOT NULL DEFAULT 'USD' REFERENCES currencies(code),
  order_value_original      numeric(14,2) NOT NULL DEFAULT 0,   -- exactly what was typed, in order_currency
  order_value_usd           numeric(14,2),                      -- app-computed; NULL only if truly unavailable
  order_value_inr           numeric(14,2),                      -- app-computed; NULL only if truly unavailable
  exchange_rate_source      text,                                -- audit trail, e.g. "Official rate as of 1 April, 2026"

  -- 2026-11-02 — Stair Rug set-based quantity (db/2026-11-02-stair-rug-set-quantity.sql).
  -- "1 set = 12 PCS" products are entered as Number of Sets × Pieces Per Set,
  -- but the product is still written to `qty` above as the TOTAL PIECES — so
  -- every existing consumer of qty (stock, invoices, bills, reports, margin)
  -- stays exactly as it was. These columns only keep the set facts so the
  -- order page / edit form / WhatsApp caption can show them again; area is
  -- always derived (src/lib/orders/stair-rug.ts), never stored. NULL for
  -- Cotton/Jute/Tufted and for orders saved before this migration.
  sets_count                integer CHECK (sets_count IS NULL OR sets_count >= 1),
  pieces_per_set            integer CHECK (pieces_per_set IS NULL OR pieces_per_set >= 1),
  dimension_length          numeric(12,4) CHECK (dimension_length IS NULL OR dimension_length > 0),
  dimension_width           numeric(12,4) CHECK (dimension_width IS NULL OR dimension_width > 0),
  dimension_unit            text CHECK (dimension_unit IS NULL OR dimension_unit IN ('FT','INCH','CM')),

  created_at                timestamptz NOT NULL DEFAULT now(),

  UNIQUE (company_id, ref_no)
);

CREATE INDEX idx_orders_company        ON orders(company_id);
CREATE INDEX idx_orders_store          ON orders(store_id);
CREATE INDEX idx_orders_order_date     ON orders(order_date);
CREATE INDEX idx_orders_status         ON orders(status);
CREATE INDEX idx_orders_ref_no_base    ON orders(company_id, ref_no_base);
CREATE INDEX idx_orders_marketplace_no ON orders(marketplace_order_no);
-- Buyer-batch / duplicate-order matching (application logic, see top of
-- file) is keyed on contact_no (digits-only) or buyer_name_address — index
-- both so that app-side lookup stays fast as order volume grows.
CREATE INDEX idx_orders_contact_no     ON orders(company_id, contact_no);
CREATE INDEX idx_orders_entry_timestamp ON orders(entry_timestamp);

-- 2026-08-17 perf fix — crm/page.tsx previously pulled every order row's
-- status column (no limit, no server-side aggregation) just to count
-- per-status totals in Node; this does the same GROUP BY in the database
-- instead, using idx_orders_status above. See
-- db/2026-08-17-ebay-indexes-and-order-status-rpc.sql.
CREATE OR REPLACE FUNCTION get_order_status_counts(p_company_id uuid)
RETURNS TABLE (status order_status, cnt bigint)
LANGUAGE sql STABLE AS $$
  SELECT o.status, count(*)
  FROM orders o
  WHERE o.company_id = p_company_id
  GROUP BY o.status;
$$;

COMMENT ON COLUMN orders.ref_no IS
  'PO/RF/RG number, possibly with a "-position/total" buyer-batch suffix (e.g. "PO-0001-1/2"). Base number '
  'reservation and batch-suffix tagging are APPLICATION LOGIC (see top-of-file BUSINESS RULES comment), not '
  'a DB default/trigger, because both are conditional on live lookups (duplicate-dispatched-order reuse '
  'check; buyer-batch membership) that must happen before/around the INSERT, not purely from it.';

-- Store-level Daily Spend tracking (pending item 3 — see db/2026-08-08-
-- store-ad-spend.sql for the full rationale). QTY ORD/USD (order count and
-- value) are computed live by joining `orders` here by store_id+order_date
-- — never duplicated into this table. Only Budget/Spend (external ad-
-- platform numbers) are stored — one row per (store, date) that has data;
-- a day with no ad spend simply has no row.
-- 2026-10-15 — Amazon ad spend is per MARKETPLACE COUNTRY (one Amazon
-- store runs separate US / UK / DE … campaigns), so the grain is
-- (store, date, country) for an Amazon store and (store, date, '') for
-- every other store — '' rather than NULL keeps the UNIQUE key
-- enforceable (Postgres treats NULLs as distinct). See
-- db/2026-10-15-ad-spend-amazon-country.sql for the ALTER that introduced
-- country_code on databases created before it, and
-- src/app/dashboard/ad-spend/amazon-countries.ts for the 12 valid codes.
CREATE TABLE store_ad_spend (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id              uuid NOT NULL REFERENCES stores(id),
  spend_date            date NOT NULL,
  country_code          text NOT NULL DEFAULT '',
  budget_usd            numeric(12,2) NOT NULL DEFAULT 0,
  spend_usd             numeric(12,2) NOT NULL DEFAULT 0,
  -- 2026-11-20 — orders the AD PLATFORM attributed to this spend, so the
  -- report can split ad orders from organic ones. NULL = not recorded (the
  -- report hides the split instead of assuming 0). See
  -- db/2026-11-20e-store-ad-spend-attributed-orders.sql.
  ad_orders             integer,
  -- 2026-11-21 — channel metrics for the Daily Entry; NULL = not recorded.
  -- CTR and the Etsy monthly spend % are derived on read, never stored.
  -- See db/2026-11-21-store-ad-spend-channel-metrics.sql.
  clicks                integer,
  impressions           integer,
  visits                integer,
  etsy_visits_daily     integer,
  etsy_visits_monthly   integer,
  etsy_conversion_rate_monthly numeric(7,2),
  etsy_revenue_usd      numeric(14,2),
  etsy_orders           integer,
  etsy_ad_clicks        integer,
  -- 2026-11-21 (round 2) — the ad platform's own daily revenue, so Amazon /
  -- eBay ROAS and ACoS are real. See
  -- db/2026-11-21b-ad-spend-report-upgrades.sql.
  ad_revenue_usd        numeric(14,2),
  entry_by_employee_id  uuid NOT NULL REFERENCES employees(id),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT store_ad_spend_store_date_country_key UNIQUE (store_id, spend_date, country_code),
  CONSTRAINT store_ad_spend_country_code_check
    CHECK (country_code IN ('', 'US', 'CA', 'MX', 'AU', 'GB', 'DE', 'IT', 'JP', 'FR', 'ES', 'IN', 'AE')),
  CONSTRAINT store_ad_spend_ad_orders_check
    CHECK (ad_orders IS NULL OR ad_orders >= 0),
  CONSTRAINT store_ad_spend_channel_metrics_check
    CHECK (
      (clicks IS NULL OR clicks >= 0)
      AND (impressions IS NULL OR impressions >= 0)
      AND (visits IS NULL OR visits >= 0)
      AND (etsy_visits_daily IS NULL OR etsy_visits_daily >= 0)
      AND (etsy_visits_monthly IS NULL OR etsy_visits_monthly >= 0)
      AND (etsy_conversion_rate_monthly IS NULL OR etsy_conversion_rate_monthly >= 0)
      AND (etsy_revenue_usd IS NULL OR etsy_revenue_usd >= 0)
      AND (etsy_orders IS NULL OR etsy_orders >= 0)
      AND (etsy_ad_clicks IS NULL OR etsy_ad_clicks >= 0)
      AND (ad_revenue_usd IS NULL OR ad_revenue_usd >= 0)
    )
);
CREATE INDEX idx_store_ad_spend_date  ON store_ad_spend(spend_date);
CREATE INDEX idx_store_ad_spend_store ON store_ad_spend(store_id);
CREATE INDEX idx_store_ad_spend_store_country_date ON store_ad_spend(store_id, country_code, spend_date);
CREATE INDEX idx_store_ad_spend_store_date ON store_ad_spend(store_id, spend_date);

-- 2026-11-21 (round 2) — one monthly budget + ROAS target per store, used by
-- the Daily Ad Report's pacing and over-budget alert.
CREATE TABLE store_ad_targets (
  store_id            uuid PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
  monthly_budget_usd  numeric(14,2),
  roas_target         numeric(8,2),
  updated_at          timestamptz NOT NULL DEFAULT now()
);


-- =============================================================================
-- SECTION 6 — DISPATCH & INVOICE  (old sheet: "Dispatch & Invoice", one shared tab across companies)
-- =============================================================================
-- One row per order/shipment (matches the source sheet's true grain — see
-- SCHEMA_NOTES.md for why this was NOT split into an "invoice header" +
-- "line items" pair despite INVOICE NO. repeating across a buyer's batch:
-- shipment-level fields like AWB/courier/weight also vary per row within a
-- batch in the source, so hoisting them to a shared header would assume an
-- invariant the source data doesn't actually guarantee).
CREATE TABLE dispatch_invoices (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id                    uuid NOT NULL UNIQUE REFERENCES orders(id),

  invoice_no                  text,        -- shared across every order in one buyer's invoice batch — NOT unique
  invoice_date                date,
  sq_feet                     numeric(10,2),

  org_sale_amt_usd             numeric(14,2),
  org_sale_amt_inr             numeric(14,2),
  invoice_amt_usd              numeric(14,2),
  invoice_amt_inr              numeric(14,2),
  hsn_no                       text,

  buyer_name                   text,
  buyer_mail                   text,
  buyer_contact                 text,
  buyer_country                 text,

  courier_name                  text,
  awb_no                         text,
  duty_tax_mode                  duty_tax_mode,
  shipping_weight_kg              numeric(10,3),

  courier_shipping_charge          numeric(14,2),
  our_freight_amt                   numeric(14,2),
  demand_surcharge_other_charge      numeric(14,2),
  base_rate                          numeric(14,2),
  discount                           numeric(14,2),
  fuel_amt                           numeric(14,2),
  gst_18pct                          numeric(14,2),
  total_amt                          numeric(14,2),   -- manual in the source (no formula found for this column)
  courier_shipping_charge_without_gst numeric(14,2),
  gst_18pct_amt                       numeric(14,2),

  length_cm                           numeric(10,2),
  width_cm                            numeric(10,2),
  height_cm                           numeric(10,2),
  volumetric_weight                   numeric(10,3),

  delivered_status                    delivered_status,
  delivered_date                      date,
  gsr_eligible                        boolean,
  last_update_date                    date,
  remark                              text,
  case_handler_employee_id            uuid REFERENCES employees(id),

  created_at                          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_dispatch_invoices_invoice_no ON dispatch_invoices(invoice_no);
CREATE INDEX idx_dispatch_invoices_awb        ON dispatch_invoices(awb_no);
CREATE INDEX idx_dispatch_invoices_order      ON dispatch_invoices(order_id);


-- =============================================================================
-- SECTION 7 — VENDOR-SIDE BILLS: Freight Bill / Duty & Tax Bill / Shipping Bills / Purchase Bill
-- =============================================================================

-- Old sheet: Freight Bill (one row per courier freight invoice; usually
-- covers many AWBs — see freight_bill_awb_assignments in section 8).
CREATE TABLE freight_bills (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_date          date,
  invoice_no            text NOT NULL UNIQUE,
  bill_weight_kg        numeric(10,3),
  freight_amt           numeric(14,2) NOT NULL DEFAULT 0,
  fuel_amt              numeric(14,2) NOT NULL DEFAULT 0,
  other_charges         numeric(14,2) NOT NULL DEFAULT 0,
  -- TOTAL AMT = FREIGHT + FUEL + OTHER (same-row arithmetic -> generated column)
  total_amt             numeric(14,2) GENERATED ALWAYS AS (freight_amt + fuel_amt + other_charges) STORED,
  -- GST 18% AMT = TOTAL AMT * 0.18 — cannot reference the `total_amt` generated
  -- column above (Postgres forbids generated-column-referencing-generated-column),
  -- so the TOTAL AMT expression is inlined again here.
  gst_18pct_amt          numeric(14,2) GENERATED ALWAYS AS ((freight_amt + fuel_amt + other_charges) * 0.18) STORED,
  -- GROSS TOTAL AMT = TOTAL + GST — inlined for the same reason.
  gross_total_amt         numeric(14,2) GENERATED ALWAYS AS ((freight_amt + fuel_amt + other_charges) * 1.18) STORED,
  -- 2026-08-12: "shipment ke against me courier ka credit note aagya" —
  -- captured against THIS specific bill, matching how the physical
  -- document actually arrives (against one courier invoice), not as a
  -- free-floating ledger line elsewhere.
  credit_note_no          text,
  credit_note_date         date,
  credit_note_amt           numeric(14,2) NOT NULL DEFAULT 0,
  -- 2026-10-24b: round-figure adjustment — net payable = gross_total_amt +
  -- round_off_amt (kept out of the generated gross on purpose so the
  -- variance views keep meaning what they meant).
  round_off_amt             numeric(8,2) NOT NULL DEFAULT 0
                              CHECK (round_off_amt >= -1000 AND round_off_amt <= 1000),
  created_at               timestamptz NOT NULL DEFAULT now(),
  -- 2026-08-17 (folded 2026-09-19): vendor party link — mirrors purchase_bills.vendor_party_id.
  vendor_party_id          uuid REFERENCES parties(id)
);
COMMENT ON COLUMN freight_bills.gross_total_amt IS
  'The old sheet''s "DIFRANCE AMOUNT" (this Gross Total minus the SUM of Gross Shipping Amt across every AWB '
  'assigned to this invoice) is NOT reproduced as a column here — it is a cross-table comparison, so it is '
  'the freight_bill_variance_view in section 8 instead.';

-- Old sheet: Duty & Tax Bill (one row per courier duty/tax invoice). GST
-- here applies only to the courier's own disbursement/service fee (not the
-- full duty amount) and that fee isn't its own column in the source, so
-- GST stays a manual entry — matches the original's own documented finding.
CREATE TABLE duty_tax_bills (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_date       date,
  invoice_no          text NOT NULL UNIQUE,
  duty_tax_amt_usd     numeric(14,2),
  duty_tax_amt_inr      numeric(14,2) NOT NULL DEFAULT 0,
  gst_18pct_amt          numeric(14,2) NOT NULL DEFAULT 0,   -- manual; see comment above
  gross_total_amt         numeric(14,2) GENERATED ALWAYS AS (duty_tax_amt_inr + gst_18pct_amt) STORED,
  -- 2026-08-12: same courier-credit-note capture as freight_bills above.
  credit_note_no            text,
  credit_note_date           date,
  credit_note_amt             numeric(14,2) NOT NULL DEFAULT 0,
  -- 2026-08-12 (round 10): manual bottom-summary fields off the real Duty
  -- Tax Bill document (DISBURSEMENT FEE / COURIER DUTY CHARGES / TOTAL
  -- PAYABLE AMT) — same "manual, matches the physical bill" convention as
  -- gst_18pct_amt above; total_payable_amt is NOT a generated formula
  -- because the real bills seen don't reconcile to one cleanly.
  disbursement_fee            numeric(14,2) NOT NULL DEFAULT 0,
  courier_duty_charges_adj      numeric(14,2) NOT NULL DEFAULT 0,
  total_payable_amt               numeric(14,2),
  -- 2026-10-24b: round-figure adjustment — net payable = gross_total_amt +
  -- round_off_amt.
  round_off_amt                   numeric(8,2) NOT NULL DEFAULT 0
                                    CHECK (round_off_amt >= -1000 AND round_off_amt <= 1000),
  created_at                timestamptz NOT NULL DEFAULT now(),
  -- 2026-08-17 (folded 2026-09-19): vendor party link — mirrors purchase_bills.vendor_party_id.
  vendor_party_id          uuid REFERENCES parties(id)
);

-- Old sheet: Shipping Bills — customs export shipping-bill register. Every
-- value comes straight off government/bank documents; no safe formula
-- exists without one of FOB/USD/rate already being known, so it stays a
-- pure entry log (matches the source exactly).
CREATE TABLE shipping_bills (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipping_bill_date         date,
  shipping_bill_no             text NOT NULL UNIQUE,
  amount_inr_fob                 numeric(14,2),
  amount_usd                      numeric(14,2),
  exchange_rate_inr                numeric(14,6),
  egm_number                        text,
  egm_date                          date,
  bank_status                        bank_status,
  created_at                          timestamptz NOT NULL DEFAULT now()
);

-- Old sheet: Purchase Bill — raw-material/vendor purchases (2026-08-04:
-- user confirmed this is the bill entry for goods received from a vendor
-- party). "WORK1" -> renamed work_description: the job/work this purchase
-- was for (e.g. printing, washing, dyeing) — kept as free text since the
-- exact structured vocabulary wasn't pinned down, but its general purpose
-- is now confirmed rather than a total unknown (SCHEMA_NOTES.md #6).
-- "G. TOTAL + GST" uses the real selected rate, doubled (CGST+SGST or IGST
-- both total the same tax — see db/2026-08-17-purchase-bills-gst.sql), plus
-- round_off_amt (see db/2026-08-17-purchase-bills-round-off.sql).
-- 2026-10-20 — an explicit "No GST" pick now saves gst_rate_pct = 0 and adds
-- nothing; the flat 5% fallback below survives ONLY for gst_rate_pct IS NULL,
-- i.e. legacy bills entered before the GST picker existed. Before this fix
-- "No GST" also sent NULL, so those bills were posted to Finance 5% higher
-- than the entry screens showed — see
-- db/2026-10-20-purchase-bill-no-gst-and-audit.sql.
CREATE TABLE purchase_bills (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor_party_id         uuid NOT NULL REFERENCES parties(id),
  vendor_invoice_no        text NOT NULL,
  vendor_invoice_date       date,
  qty                        integer NOT NULL DEFAULT 1,
  -- 2026-12-19: 6dp (was numeric(10,2)) — a repeating per-piece size such as
  -- 2.083333 was rounded to 2.08 on save, so qty × sq_feet × unit_rate gave
  -- a different total from the entry form (invoice 120: 21616 vs 21598.92).
  sq_feet                     numeric(18,6) NOT NULL DEFAULT 0,
  -- 2026-08-17: which unit `sq_feet` (and thus unit_rate) is actually in —
  -- vendor's rate is always quoted per whatever unit THEY billed in, so
  -- this must travel with the quantity rather than always assuming feet
  -- (see db/2026-08-17-purchase-bills-qty-unit.sql — a real financial bug
  -- otherwise, e.g. MTR quantity x per-MTR rate silently inflated ~3.28x
  -- if converted to feet first).
  -- 2026-08-27: 'PCS' added — some vendors bill by piece count with a rate
  -- PER PIECE, not by size (e.g. garment vendors: "16 PCS @ Rs.260/pc", no
  -- length/area at all). The app sends sq_feet = 1 whenever qty_unit =
  -- 'PCS', so the existing total_amount formula below (qty * sq_feet *
  -- unit_rate) collapses to qty * rate-per-piece with no formula change —
  -- see db/2026-08-27-purchase-bills-pcs-unit.sql.
  -- 2026-11-05 — 'MM' added for the universal measurement engine's sq mm
  -- output (db/2026-11-05-refund-edit-delete-and-measurement.sql). Like the
  -- other non-PCS units, it names the unit of BOTH sq_feet and unit_rate.
  qty_unit                     text NOT NULL DEFAULT 'FT'
                                  CHECK (qty_unit IN ('FT', 'MTR', 'INCH', 'YARD', 'CM', 'MM', 'PCS')),
  work_description             text,        -- "WORK1" in the source — general purpose confirmed 2026-08-04, see SCHEMA_NOTES.md #6
  unit_rate                     numeric(14,2) NOT NULL DEFAULT 0,
  order_id                       uuid REFERENCES orders(id),   -- optional make-to-order reference (added 2026-08 round)
  -- 2026-08-17: purchase_bills never had its own company_id — it was
  -- always derived from order_id -> orders.company_id, which only works
  -- when an order is linked. Raw-material general-stock purchases have no
  -- order to derive it from, so this is a real column now: set from the
  -- linked order when there is one, or the entering employee's currently
  -- selected company otherwise (see
  -- db/2026-08-17-purchase-bills-optional-order-company-id.sql).
  company_id                     uuid REFERENCES companies(id),
  -- 2026-08-17: manual per-bill CGST+SGST/IGST choice (checked live —
  -- most vendor parties have no GST number on file, so auto-deciding
  -- isn't reliable). gst_rate_pct is the CGST/SGST INDIVIDUAL rate — total
  -- GST is always double this, however it's itemized (see
  -- db/2026-08-17-purchase-bills-gst.sql).
  -- 2026-10-20: 0 = "No GST" chosen explicitly in the picker (adds nothing);
  -- NULL = legacy bill from before the picker existed, which keeps the
  -- historical flat-5% g_total_plus_gst fallback below.
  gst_rate_pct                   numeric(4,2) CHECK (gst_rate_pct IN (0, 2.5, 3, 4, 9)),
  gst_type                       text CHECK (gst_type IN ('CGST_SGST', 'IGST')),
  -- 2026-08-17: manual signed adjustment so the system total can match a
  -- vendor invoice that itself rounds off by a few paise (e.g. -0.30) —
  -- see db/2026-08-17-purchase-bills-round-off.sql. CHECK just guards
  -- against a fat-fingered full amount landing in this field by mistake;
  -- a real round-off is always small.
  round_off_amt                   numeric(8,2) NOT NULL DEFAULT 0
                                     CHECK (round_off_amt >= -1000 AND round_off_amt <= 1000),
  -- 2026-10-24b: printing job-work bills share this table (same vendor
  -- invoice / PO link / qty x rate / GST / round-off shape), tagged instead
  -- of getting a parallel table — see
  -- db/2026-10-24b-round-figure-printing-bill-and-size-mode.sql.
  bill_kind                       text NOT NULL DEFAULT 'purchase'
                                     CHECK (bill_kind IN ('purchase', 'printing')),
  -- 2026-10-24b: 'area' = sq_feet is an area in qty_unit, normalised to
  -- Sq Ft on the sheet; 'as_billed' = a linear length billed in MTR/CM, shown
  -- exactly as entered. See the same migration.
  size_mode                       text NOT NULL DEFAULT 'area'
                                     CHECK (size_mode IN ('area', 'as_billed')),
  -- 2026-11-05 — UNIVERSAL MEASUREMENT ENGINE input/output
  -- (db/2026-11-05-refund-edit-delete-and-measurement.sql). ALL NULLABLE: a
  -- bill entered the old way (area typed directly) leaves these NULL and
  -- behaves exactly as before. A measured line stores what the user typed
  -- (length/width + their independent units) beside the normalized result
  -- (area_value, in qty_unit) and the unit they chose to see it in
  -- (area_display_unit). rate_input_* keeps the vendor's quote exactly as
  -- given; unit_rate is always normalized to qty_unit.
  length_value                    numeric(14,3) CHECK (length_value IS NULL OR length_value > 0),
  length_unit                     text CHECK (length_unit IS NULL OR length_unit IN ('MM', 'CM', 'MTR', 'INCH', 'FT')),
  width_value                     numeric(14,3) CHECK (width_value IS NULL OR width_value > 0),
  width_unit                      text CHECK (width_unit IS NULL OR width_unit IN ('MM', 'CM', 'MTR', 'INCH', 'FT')),
  -- numeric(18,6) on purpose: the "2 / 3 / 4 decimal places" display choice
  -- must not be lost in storage. sq_feet stays the 2dp legacy column.
  area_value                      numeric(18,6) CHECK (area_value IS NULL OR area_value > 0),
  area_display_unit               text CHECK (area_display_unit IS NULL OR area_display_unit IN ('SQ_MM', 'SQ_CM', 'SQ_MTR', 'SQ_INCH', 'SQ_FT')),
  rate_input_value                numeric(14,2) CHECK (rate_input_value IS NULL OR rate_input_value >= 0),
  rate_input_unit                 text CHECK (rate_input_unit IS NULL OR rate_input_unit IN ('SQ_MM', 'SQ_CM', 'SQ_MTR', 'SQ_INCH', 'SQ_FT')),
  measurement_precision           integer CHECK (measurement_precision IS NULL OR (measurement_precision >= 0 AND measurement_precision <= 6)),
  measurement_rounding            text CHECK (measurement_rounding IS NULL OR measurement_rounding IN ('HALF_UP', 'UP', 'DOWN')),
  -- TOTAL SQ FEET = QTY * area, then TOTAL AMOUNT = TOTAL SQ FEET * UNIT
  -- RATE — inlined fully since a generated column can't reference another
  -- generated column. area_value (the precise engine result) wins when the
  -- line was measured; manual bills keep using sq_feet exactly as before.
  -- total_sq_feet is 4dp now so a sq-mtr area (2.9729) is not rounded to
  -- 2.97 before it is multiplied by the rate.
  total_sq_feet                   numeric(14,4) GENERATED ALWAYS AS (qty * COALESCE(area_value, sq_feet)) STORED,
  total_amount                     numeric(14,2) GENERATED ALWAYS AS (qty * COALESCE(area_value, sq_feet) * unit_rate) STORED,
  g_total_plus_gst                  numeric(14,2) GENERATED ALWAYS AS (
                                       (qty * COALESCE(area_value, sq_feet) * unit_rate)
                                       + (qty * COALESCE(area_value, sq_feet) * unit_rate) * (CASE WHEN gst_rate_pct IS NOT NULL THEN gst_rate_pct * 2 ELSE 5 END / 100)
                                       + round_off_amt
                                     ) STORED,
  created_at                          timestamptz NOT NULL DEFAULT now(),
  -- 2026-10-20 — "kab entry ki gyi date & time ke sath agar update hui ho
  -- baad me to vo bhi show hona chahiye admin ko": created_at IS the entry
  -- timestamp; updated_at is kept fresh by the trg_purchase_bills_updated_at
  -- trigger (same migration) so an edited item never loses the fact that it
  -- was changed after the fact.
  updated_at                          timestamptz NOT NULL DEFAULT now(),
  -- 2026-10-21 — "kisne entry ki": who typed this row in. The name is
  -- denormalised (like audit_log.employee_name) so the Document Entry list can
  -- name the person without a join and a later rename/deactivation never
  -- rewrites history. NULL = entered before this round (unknown, never
  -- guessed). See db/2026-10-21-purchase-bill-entered-by.sql.
  entered_by_employee_id          uuid REFERENCES employees(id) ON DELETE SET NULL,
  entered_by_name                    text,
  -- 2026-08-12 (round 10): "JIS JIS PO RF RG NO KO SELECT KARE UNKE LIYE
  -- JO PARTY INVOICE DALE VO SABHI ME UPDATE HO JAYE" — one vendor invoice
  -- legitimately covers many orders now (Purchase Bill multi-PO select),
  -- so the same (vendor, invoice_no) pair appears on several rows, one per
  -- order. Widened from UNIQUE(vendor_party_id, vendor_invoice_no) to also
  -- key on order_id — a true duplicate is now "same vendor, same invoice,
  -- same order", not "same vendor, same invoice" alone.
  UNIQUE (vendor_party_id, vendor_invoice_no, order_id)
);
CREATE INDEX idx_purchase_bills_order ON purchase_bills(order_id);
CREATE INDEX idx_purchase_bills_company ON purchase_bills(company_id);
-- 2026-10-21 — "which bills did X enter" (mostly non-NULL going forward only).
CREATE INDEX idx_purchase_bills_entered_by ON purchase_bills(entered_by_employee_id)
  WHERE entered_by_employee_id IS NOT NULL;

-- 2026-10-20 — audit column trigger (see db/2026-10-20-purchase-bill-no-gst-and-audit.sql).
CREATE OR REPLACE FUNCTION set_purchase_bills_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_purchase_bills_updated_at ON purchase_bills;
CREATE TRIGGER trg_purchase_bills_updated_at
  BEFORE UPDATE ON purchase_bills
  FOR EACH ROW
  EXECUTE FUNCTION set_purchase_bills_updated_at();

-- 2026-11-05 — per-company measurement preferences (OMS Settings →
-- Measurement). See db/2026-11-05-refund-edit-delete-and-measurement.sql.

-- Per-company measurement preferences (OMS Settings → Measurement). One row
-- per company; absent = the engine defaults (FT in, SQ FT out, 2 decimals).
-- No RLS, same as purchase_bills/orders: these are read and written through
-- the service-role client after a capability check, never from the browser.
CREATE TABLE IF NOT EXISTS company_measurement_settings (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                uuid NOT NULL UNIQUE REFERENCES companies(id) ON DELETE CASCADE,
  default_dimension_unit    text NOT NULL DEFAULT 'FT'
                              CHECK (default_dimension_unit IN ('MM', 'CM', 'MTR', 'INCH', 'FT')),
  default_area_unit         text NOT NULL DEFAULT 'SQ_FT'
                              CHECK (default_area_unit IN ('SQ_MM', 'SQ_CM', 'SQ_MTR', 'SQ_INCH', 'SQ_FT')),
  default_rate_unit         text NOT NULL DEFAULT 'SQ_FT'
                              CHECK (default_rate_unit IN ('SQ_MM', 'SQ_CM', 'SQ_MTR', 'SQ_INCH', 'SQ_FT')),
  decimal_precision         integer NOT NULL DEFAULT 2
                              CHECK (decimal_precision >= 0 AND decimal_precision <= 6),
  allow_per_transaction_unit boolean NOT NULL DEFAULT true,
  default_report_unit       text NOT NULL DEFAULT 'SQ_FT'
                              CHECK (default_report_unit IN ('SQ_MM', 'SQ_CM', 'SQ_MTR', 'SQ_INCH', 'SQ_FT')),
  updated_by_employee_id    uuid REFERENCES employees(id) ON DELETE SET NULL,
  updated_at                timestamptz NOT NULL DEFAULT now()
);

-- Inventory / Stock for finished goods (pending item 4, 2026-08-08) — see
-- db/2026-08-08-inventory-finished-stock.sql for the full design. A
-- DIFFERENT code space from the raw-material stock_items/stock_in/stock_out
-- module below — keyed the same loose free-text way orders themselves
-- store SKU/Size.
CREATE TABLE finished_stock (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_category_id  uuid NOT NULL REFERENCES item_categories(id),
  sku_label         text NOT NULL DEFAULT '',
  size_label        text NOT NULL DEFAULT '',
  qty               integer NOT NULL DEFAULT 0 CHECK (qty >= 0),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (item_category_id, sku_label, size_label)
);
CREATE TABLE finished_stock_movements (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_category_id      uuid NOT NULL REFERENCES item_categories(id),
  sku_label             text NOT NULL DEFAULT '',
  size_label            text NOT NULL DEFAULT '',
  qty_change            integer NOT NULL,
  reason                text NOT NULL,
  order_id              uuid REFERENCES orders(id),
  entry_by_employee_id  uuid REFERENCES employees(id),
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_finished_stock_movements_order ON finished_stock_movements(order_id);


-- =============================================================================
-- SECTION 8 — FREIGHT & DUTY RECONCILIATION
-- Old sheets: "Freight Reconciliation" / "Duty Reconciliation". The task
-- description calls these out as "formula-driven -> should become a view,
-- not a stored table" — MOSTLY true (everything the old sheet pulled via
-- INDEX/MATCH off Dispatch & Invoice is reproduced below as a VIEW,
-- section 9), BUT each sheet also had 1-2 genuinely-manual columns that are
-- NOT derivable from anything else: which courier invoice a given AWB's
-- charges were actually billed under (a real many-to-one fact a human
-- enters when the bill arrives — the bill itself doesn't list its AWBs),
-- the audited "Bill Weight" off the physical bill, and a "Difference AMT"
-- the original author explicitly could NOT reverse-engineer a formula for
-- from the given worked example. Those stay real stored data in small
-- "assignment" tables here; everything else is the view in section 9.
-- =============================================================================

-- Gap 1 (multi-package per order, 2026-08-20) — one row per real AWB used
-- for an order (an order can now have more than one, or several packages
-- can share one AWB — see claude/gap1-multipackage-design-2026-08-20.md
-- and db/2026-08-20-order-shipments-and-packages.sql for the full design).
-- order_packages (below) is the physical-box breakdown FK'd to whichever
-- shipment/AWB it travels under. dispatch_invoices stays as an order-level
-- SUMMARY kept in sync from these by src/lib/order-packages/resync-
-- dispatch-summary.ts, not restructured.
CREATE TABLE order_shipments (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id                uuid NOT NULL REFERENCES orders(id),
  shipment_no             integer NOT NULL,   -- 1-based; "shipment i of N" when an order has >1 AWB
  courier_name            text,
  awb_no                  text,
  -- 2026-10-26: the FORWARDER/aggregator's second number for this same
  -- parcel (Shiprocket shipment id, Shipglobal order number, OnPoint /
  -- Delhivery partner ref) — see db/2026-10-26-order-shipment-
  -- forwarding-no.sql for why aggregators hand out two numbers.
  forwarding_no           text,
  delivered_status        delivered_status,
  delivered_date          date,
  last_update_date        date,
  remark                  text,
  created_by_employee_id  uuid REFERENCES employees(id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  -- 2026-09-01: what the courier quoted/charged (or, failing that, a
  -- Courier Rate Card estimate) at booking time — see
  -- db/2026-09-01-multi-courier-booking-and-freight-recon.sql. 2026-09-04:
  -- 'manual' added — a Manual Entry (Booked Outside) shipment, entered by
  -- staff with no API booking behind it at all (see
  -- db/2026-09-04-manual-external-booking.sql and courier-booking/
  -- manual-booking-actions.ts). NULL only for shipments predating this
  -- feature entirely. Compared against the real courier bill at Freight
  -- Bill entry time via freight_bill_awb_assignments.billed_freight_amt
  -- below.
  booked_freight_amt      numeric(14,2),
  booked_currency         text,
  booked_amount_source    text CHECK (booked_amount_source IN ('api', 'rate_card_estimate', 'manual')),
  CHECK (shipment_no > 0),
  UNIQUE (order_id, shipment_no)
);
CREATE INDEX idx_order_shipments_order ON order_shipments(order_id);
CREATE INDEX idx_order_shipments_awb   ON order_shipments(awb_no);
-- 2026-10-26: the forwarding/partner no. is NULL on almost every row and is
-- only ever matched on its non-null values — hence the partial index.
CREATE INDEX idx_order_shipments_forwarding_no ON order_shipments(forwarding_no) WHERE forwarding_no IS NOT NULL;
-- 2026-09-10 perf fix — see db/2026-09-10-courier-perf-indexes.sql. Partial
-- index covering the Pickup Request tab's "not yet delivered" candidate
-- query (getPickupCandidatesForAllCouriers), which used to be a full
-- table scan.
CREATE INDEX idx_order_shipments_pending_pickup ON order_shipments(id) WHERE delivered_status IS NULL AND awb_no IS NOT NULL;

CREATE TABLE order_packages (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_shipment_id  uuid NOT NULL REFERENCES order_shipments(id),
  package_no         integer NOT NULL,   -- 1-based within the shipment — "i of N" on the physical label
  weight_kg          numeric(10,3),
  length_cm          numeric(10,2),
  width_cm           numeric(10,2),
  height_cm          numeric(10,2),
  volumetric_weight  numeric(10,3),
  remark             text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (package_no > 0),
  UNIQUE (order_shipment_id, package_no)
);
CREATE INDEX idx_order_packages_shipment ON order_packages(order_shipment_id);

-- 2026-08-24: audit log + automation rules engine — see
-- db/2026-08-24-audit-log.sql and db/2026-08-24-automation-rules.sql for
-- the full design rationale.
CREATE TABLE audit_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid REFERENCES companies(id),
  employee_id   uuid REFERENCES employees(id),
  employee_name text NOT NULL,
  action        text NOT NULL,
  entity_type   text NOT NULL,
  entity_id     uuid,
  entity_label  text,
  changes       jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_log_company_date ON audit_log(company_id, created_at DESC);
CREATE INDEX idx_audit_log_entity        ON audit_log(entity_type, entity_id);
CREATE INDEX idx_audit_log_employee      ON audit_log(employee_id, created_at DESC);

-- 2026-09-08: Error Tab — see db/2026-09-08-error-log.sql for the full
-- design rationale. A unified review queue for "wrong entries" — form
-- validation failures, failed courier/API bookings, and manual staff
-- flags — distinct from audit_log (an admin-mutation trail, no
-- resolved/pending lifecycle).
CREATE TABLE entry_errors (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid REFERENCES companies(id),
  -- 2026-09-19 (audit fix, item C5): 'system' added — a background/
  -- automatic process failure with no employee action to attribute it to.
  -- See db/2026-09-19-entry-errors-system-source.sql.
  source                  text NOT NULL CHECK (source IN ('validation', 'courier_api', 'manual', 'system')),
  status                  text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved')),
  reason                  text NOT NULL,
  reference_type          text,
  reference_id            text,
  reference_label         text,
  raised_by_employee_id   uuid REFERENCES employees(id),
  raised_by_name          text NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  resolved_at             timestamptz,
  resolved_by_employee_id uuid REFERENCES employees(id),
  resolved_by_name        text,
  resolution_notes        text
);
CREATE INDEX idx_entry_errors_company_created ON entry_errors(company_id, created_at DESC);
CREATE INDEX idx_entry_errors_status           ON entry_errors(status, created_at DESC);
CREATE INDEX idx_entry_errors_reference         ON entry_errors(reference_type, reference_id);

-- 2026-11-26: the migration LEDGER — see
-- db/2026-11-26-schema-migrations-ledger.sql. One row per one-time db/*.sql
-- patch, with the file's SHA-256 when it was recorded as applied, so an edited
-- file that was already run shows up as drift instead of as "applied".
-- service_role only (RLS on, no policy).
CREATE TABLE schema_migrations (
  file       text PRIMARY KEY,
  sha256     text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  applied_by text,
  note       text,
  -- 2026-11-27 (audit 3.12) — explicit run order: the file's 1-based position
  -- in src/lib/migrations/manifest.ts (parsed date, then a/b/c letter, then
  -- name). NULL on rows recorded before the column existed; those sort last.
  -- See db/2026-11-27-schema-migrations-sequence.sql.
  sequence_no integer
);

CREATE TABLE automation_rules (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id             uuid REFERENCES companies(id),
  name                   text NOT NULL,
  trigger_type           text NOT NULL,
  enabled                boolean NOT NULL DEFAULT true,
  conditions             jsonb NOT NULL DEFAULT '[]'::jsonb,
  actions                jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by_employee_id uuid REFERENCES employees(id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  fire_count             integer NOT NULL DEFAULT 0,
  last_fired_at          timestamptz
);
CREATE INDEX idx_automation_rules_trigger ON automation_rules(trigger_type) WHERE enabled = true;

CREATE TABLE automation_rule_logs (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id  uuid NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
  order_id uuid REFERENCES orders(id),
  fired_at timestamptz NOT NULL DEFAULT now(),
  result   text NOT NULL,
  detail   text
);
CREATE INDEX idx_automation_rule_logs_rule ON automation_rule_logs(rule_id, fired_at DESC);

-- Phase 5 (2026-12-04a) — work sessions + attendance breaks. Worked time is
-- derived on read (sessions union minus breaks union), never stored.
CREATE TABLE employee_work_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id  uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  company_id   uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  session_key  text NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  ended_at     timestamptz,
  end_reason   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uniq_work_sessions_key ON employee_work_sessions(employee_id, session_key);
CREATE INDEX idx_work_sessions_employee_day ON employee_work_sessions(employee_id, started_at DESC);
CREATE INDEX idx_work_sessions_company_day ON employee_work_sessions(company_id, started_at DESC);
CREATE INDEX idx_work_sessions_open ON employee_work_sessions(last_seen_at) WHERE ended_at IS NULL;

CREATE TABLE attendance_breaks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id     uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  company_id      uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  attendance_date date NOT NULL,
  started_at      timestamptz NOT NULL DEFAULT now(),
  ended_at        timestamptz,
  seconds         int NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_attendance_breaks_employee_day ON attendance_breaks(employee_id, started_at DESC);
CREATE INDEX idx_attendance_breaks_company_day ON attendance_breaks(company_id, started_at DESC);
CREATE UNIQUE INDEX uniq_attendance_breaks_open ON attendance_breaks(employee_id) WHERE ended_at IS NULL;

CREATE TABLE freight_bill_awb_assignments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  freight_bill_id   uuid NOT NULL REFERENCES freight_bills(id),
  order_id           uuid NOT NULL REFERENCES orders(id),   -- denormalized from order_shipment_id for existing joins/display
  order_shipment_id    uuid NOT NULL REFERENCES order_shipments(id),  -- the actual 1-AWB-per-assignment unit (Gap 1, 2026-08-20)
  bill_weight_kg       numeric(10,3),    -- off the physical courier bill — not derivable from anything on file
  difference_amt         numeric(14,2), -- MANUAL — see comment on freight_bills.gross_total_amt / original author's note
  -- 2026-08-12 (round 10): "Dimensional weight" — present on the real
  -- Freight Bill Excel, no package-dimension data exists anywhere else in
  -- this schema to derive it from, so it's a manual entry alongside
  -- bill_weight_kg. Per-AWB credit/debit note — "COURIOR KA CREDIT NOTE YA
  -- DEBIT NOTE... TRACKING NUMBER KE AGAINST ME AAYEGA" — for when a note
  -- applies to one specific shipment rather than the whole invoice (the
  -- whole-bill-level credit note fields stay on freight_bills itself).
  dimensional_weight_kg    numeric(10,3),
  credit_note_no             text,
  credit_note_date            date,
  credit_note_amt               numeric(14,2),
  debit_note_no                   text,
  debit_note_date                  date,
  debit_note_amt                     numeric(14,2),
  remark                  text,
  -- 2026-09-01: this AWB's freight amount as actually billed by the
  -- courier (PDF-parsed shipment Total, or entered manually) — was parsed
  -- already (ParsedShipment.amount) but never persisted before this round.
  -- Compared against order_shipments.booked_freight_amt as a non-blocking
  -- "recheck" variance — see db/2026-09-01-multi-courier-booking-and-
  -- freight-recon.sql.
  billed_freight_amt         numeric(14,2),
  -- 2026-09-21: per-AWB charge BREAKUP as printed on the courier bill
  -- (db/2026-09-21-freight-awb-billed-charge-breakup.sql) —
  -- "total shipping amt = per awb charges jisme fuel+remote+other hote hai
  -- phir GST alag aata hai phir gross shipping ammount". billed_base_amt =
  -- line-haul base, billed_fuel_amt = fuel surcharge, billed_remote_amt =
  -- remote/delivery-area surcharge, billed_other_amt = everything else,
  -- billed_gst_amt = GST actually charged on this AWB (header GST prorated
  -- across AWBs by pre-tax charge share when the bill doesn't break it per
  -- line). billed_freight_amt above stays the TOTAL pre-GST charge; report
  -- gross = billed_freight_amt + billed_gst_amt.
  billed_base_amt   numeric(14,2),
  billed_fuel_amt   numeric(14,2),
  billed_remote_amt numeric(14,2),
  billed_other_amt  numeric(14,2),
  billed_gst_amt    numeric(14,2),
  -- 2026-10-28e: per-AWB/order round-off, entered at assignment time —
  -- "jo roundoff value entry ke time hi per order honi chahiye". Signed:
  -- + raises this AWB's payable, − lowers it. The bill's payable is the sum
  -- of every AWB's gross + these + the header round_off_amt − credit notes
  -- (see db/2026-10-28e-awb-round-off.sql).
  round_off_amt     numeric(8,2) NOT NULL DEFAULT 0
                      CHECK (round_off_amt >= -1000 AND round_off_amt <= 1000),
  UNIQUE (order_shipment_id)   -- one AWB is billed under exactly one freight invoice (Gap 1, 2026-08-20 — was UNIQUE(order_id))
);
CREATE INDEX idx_freight_awb_assign_bill ON freight_bill_awb_assignments(freight_bill_id);
CREATE INDEX idx_freight_awb_assign_shipment ON freight_bill_awb_assignments(order_shipment_id);

CREATE TABLE duty_bill_awb_assignments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  duty_tax_bill_id   uuid NOT NULL REFERENCES duty_tax_bills(id),
  order_id            uuid NOT NULL REFERENCES orders(id),   -- denormalized from order_shipment_id for existing joins/display
  order_shipment_id      uuid NOT NULL REFERENCES order_shipments(id),  -- Gap 1, 2026-08-20 — see freight_bill_awb_assignments above
  duty_tax_amt_usd      numeric(14,2),
  duty_tax_amt_inr        numeric(14,2),
  other_charge              numeric(14,2),
  gst_18pct                  numeric(14,2),
  -- 2026-08-12 (round 10): same per-AWB credit/debit note capture as
  -- freight_bill_awb_assignments above.
  credit_note_no               text,
  credit_note_date               date,
  credit_note_amt                  numeric(14,2),
  debit_note_no                      text,
  debit_note_date                     date,
  debit_note_amt                        numeric(14,2),
  remark                      text,
  -- 2026-10-28e: per-AWB/order round-off — same rule as
  -- freight_bill_awb_assignments.round_off_amt above.
  round_off_amt               numeric(8,2) NOT NULL DEFAULT 0
                                CHECK (round_off_amt >= -1000 AND round_off_amt <= 1000),
  UNIQUE (order_shipment_id)
);
CREATE INDEX idx_duty_awb_assign_bill ON duty_bill_awb_assignments(duty_tax_bill_id);
CREATE INDEX idx_duty_awb_assign_shipment ON duty_bill_awb_assignments(order_shipment_id);

-- 2026-10-24 — per-shipment courier charge ledger. The four fixed charge
-- columns on freight_bill_awb_assignments above (Base / Fuel / Remote /
-- Other) can't represent what a FedEx / UPS / Aramex invoice actually
-- itemises, and they only exist once a freight bill does. This table records
-- one line per charge head against the order (and its AWB when known), for
-- BOTH directions — an outbound export and a PO returning to India carry
-- separate freight/customs/duty costs. See
-- db/2026-10-24-shipment-charge-lines.sql for the full rationale.
CREATE TABLE shipment_charge_lines (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id                 uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  order_shipment_id        uuid REFERENCES order_shipments(id) ON DELETE SET NULL,
  awb_no                   text,
  courier_name             text NOT NULL DEFAULT 'FedEx',
  direction                text NOT NULL DEFAULT 'export'
                             CHECK (direction IN ('export', 'return_to_india')),
  charge_head              text NOT NULL,
  amount                   numeric(14,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  currency                 text NOT NULL DEFAULT 'INR',
  gst_pct                  numeric(5,2) NOT NULL DEFAULT 18 CHECK (gst_pct >= 0 AND gst_pct <= 100),
  gst_amt                  numeric(14,2) GENERATED ALWAYS AS (amount * gst_pct / 100) STORED,
  total_amt                numeric(14,2) GENERATED ALWAYS AS (amount + amount * gst_pct / 100) STORED,
  bill_no                  text,
  bill_date                date,
  remark                   text,
  entered_by_employee_id   uuid REFERENCES employees(id) ON DELETE SET NULL,
  entered_by_name          text,
  created_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_shipment_charge_lines_order ON shipment_charge_lines(order_id);
CREATE INDEX idx_shipment_charge_lines_shipment ON shipment_charge_lines(order_shipment_id);
CREATE INDEX idx_shipment_charge_lines_awb ON shipment_charge_lines(awb_no);
CREATE INDEX idx_shipment_charge_lines_created ON shipment_charge_lines(created_at DESC);

-- The recomputed/looked-up part of the old Freight Reconciliation sheet
-- (everything that was an INDEX/MATCH-by-AWB formula pulling from Dispatch
-- & Invoice) — a straight VIEW joining the manual assignment table above to
-- dispatch_invoices/orders. Column-for-column mapping verified against the
-- old sheet's own di_lookup() calls in build.py (e.g. its "M" GST 18% AMT.
-- lookup is Dispatch & Invoice's SECOND gst column — courier_shipping_
-- charge_without_gst's paired amount — not the first "GST 18%" used inside
-- TOTAL AMT; both are modeled as separate columns on dispatch_invoices).
-- Gap 1 (2026-08-20): awb_no/our_weight/dimensional_weight now pull from
-- the SPECIFIC order_shipments/order_packages row this assignment points
-- at (accurate per-AWB), not dispatch_invoices' order-level summary (which
-- can be a multi-value join once an order has >1 AWB) — di.* stays for the
-- order-level billing figures (charges, gst, invoice_no), which are out of
-- scope for the per-package rearchitecture this round.
--
-- 2026-08-20 (order-value fix): org_sale_amt_inr is now o.order_value_inr
-- (orders), not di.org_sale_amt_inr (dispatch_invoices). The latter is a
-- dead column — nothing in the app writes it, it only ever got a value
-- from the one-time historical import — so every order dispatched since
-- then showed a 0.00 Sale Amt / shipping_pct here. order_value_inr is
-- app-computed on every order insert/edit (see orders table comment
-- above) and is the one true "order value" everywhere revenue/% is
-- computed from; sales_invoices.invoice_value_usd/inr stays completely
-- separate — that's the invoice DOCUMENT's own figure, unrelated to this.
CREATE VIEW freight_reconciliation_view AS
SELECT
  a.id                    AS assignment_id,
  a.freight_bill_id,
  fb.invoice_no            AS freight_invoice_no,
  a.order_id,
  o.ref_no                  AS po_no,
  di.invoice_no,
  ic.name                    AS item_type,
  COALESCE(o.size_label, s.label) AS sizes,
  COALESCE(os.awb_no, di.awb_no) AS awb_no,
  -- 2026-10-24 — live order country, never the stale dispatch copy: a country
  -- corrected on the order after dispatch must show correctly on every
  -- freight/duty reconciliation sheet. See
  -- db/2026-10-24-live-order-country-on-bill-views.sql.
  COALESCE(NULLIF(o.destination_country, ''), NULLIF(o.buyer_country, ''), di.buyer_country) AS buyer_country,
  o.order_value_inr          AS org_sale_amt_inr,
  di.our_freight_amt         AS our_shipping_amt,
  di.demand_surcharge_other_charge AS other_charges,
  di.total_amt                AS total_shipping_amt,
  di.gst_18pct_amt             AS gst_18pct,   -- Dispatch & Invoice's 2nd GST column — see comment above
  (COALESCE(di.total_amt,0) + COALESCE(di.gst_18pct_amt,0)) AS gross_shipping_amt,
  COALESCE((SELECT SUM(op.weight_kg) FROM order_packages op WHERE op.order_shipment_id = os.id), di.shipping_weight_kg)::numeric(10,3) AS our_weight,
  a.bill_weight_kg,
  COALESCE((SELECT SUM(op.volumetric_weight) FROM order_packages op WHERE op.order_shipment_id = os.id), di.volumetric_weight)::numeric(10,3) AS dimensional_weight,
  a.difference_amt,               -- MANUAL, see comment on freight_bill_awb_assignments
  CASE WHEN COALESCE(o.order_value_inr, 0) = 0 THEN NULL
       ELSE (COALESCE(di.total_amt,0) + COALESCE(di.gst_18pct_amt,0)) / o.order_value_inr END AS shipping_pct,
  a.remark
FROM freight_bill_awb_assignments a
JOIN freight_bills fb        ON fb.id = a.freight_bill_id
JOIN orders o                 ON o.id = a.order_id
LEFT JOIN order_shipments os   ON os.id = a.order_shipment_id
LEFT JOIN dispatch_invoices di ON di.order_id = a.order_id
LEFT JOIN item_categories ic    ON ic.id = o.item_category_id
LEFT JOIN sizes s                ON s.id = o.size_id;

-- Old Freight Bill sheet's "DIFRANCE AMOUNT" (courier's own Gross Total for
-- this invoice minus the SUM of Gross Shipping Amt across every AWB
-- assigned to it) — cross-table, so a view rather than a column on
-- freight_bills (referenced from that table's gross_total_amt comment).
CREATE VIEW freight_bill_variance_view AS
SELECT
  fb.id AS freight_bill_id, fb.invoice_no, fb.gross_total_amt,
  COALESCE(SUM(v.gross_shipping_amt), 0) AS summed_gross_shipping_amt,
  fb.gross_total_amt - COALESCE(SUM(v.gross_shipping_amt), 0) AS difrance_amount
FROM freight_bills fb
LEFT JOIN freight_reconciliation_view v ON v.freight_bill_id = fb.id
GROUP BY fb.id, fb.invoice_no, fb.gross_total_amt;

CREATE VIEW freight_awb_net_view AS
SELECT
  a.id AS assignment_id,
  a.freight_bill_id,
  a.order_id,
  a.order_shipment_id,
  os.awb_no,
  COALESCE(v.gross_shipping_amt, 0) AS gross_shipping_amt,
  -- whole-bill CN split pro-rata across the bill's AWBs by gross amount...
  COALESCE(fb.credit_note_amt, 0)
    * (COALESCE(v.gross_shipping_amt, 0) / NULLIF(bill_gross.total_gross, 0))
  -- ...plus this AWB's own captured CN (single-AWB note, user-entered)
    + COALESCE(a.credit_note_amt, 0)
    - COALESCE(a.debit_note_amt, 0)   -- a debit note REVERSES a credit (billed later)
    AS cn_allocated_inr,
  COALESCE(v.gross_shipping_amt, 0)
    - (COALESCE(fb.credit_note_amt, 0)
         * (COALESCE(v.gross_shipping_amt, 0) / NULLIF(bill_gross.total_gross, 0))
       + COALESCE(a.credit_note_amt, 0)
       - COALESCE(a.debit_note_amt, 0)) AS net_shipping_amt
FROM freight_bill_awb_assignments a
JOIN freight_bills fb ON fb.id = a.freight_bill_id
LEFT JOIN order_shipments os ON os.id = a.order_shipment_id
LEFT JOIN freight_reconciliation_view v ON v.assignment_id = a.id
LEFT JOIN (
  SELECT x.freight_bill_id, SUM(COALESCE(v2.gross_shipping_amt, 0)) AS total_gross
  FROM freight_bill_awb_assignments x
  LEFT JOIN freight_reconciliation_view v2 ON v2.assignment_id = x.id
  GROUP BY x.freight_bill_id
) bill_gross ON bill_gross.freight_bill_id = a.freight_bill_id;
COMMENT ON VIEW freight_awb_net_view IS
  '2026-09-17: per-AWB NET freight after credit notes — whole-bill CN split '
  'pro-rata by AWB gross (user-approved auto rule) + the AWB''s own '
  'credit_note_amt/debit_note_amt (manual single-AWB capture). Feeds the P&L '
  'courier expense net of CNs. Bill payable (bill_pass_register) unchanged.';



-- Old Duty Reconciliation sheet — same idea, additionally pulling its
-- "SHIPPING AMT" from freight_reconciliation_view.gross_shipping_amt
-- (matched by order_id) exactly as the source pulled it from Freight
-- Reconciliation!N via AWB match, "so it stays consistent with that sheet
-- rather than being recomputed" (original comment, still true here).
-- 2026-08-20 (order-value fix): same fix as freight_reconciliation_view
-- above — org_sale_amt_inr here is now o.order_value_inr, not the dead
-- di.org_sale_amt_inr. See that view's comment for the full why.
CREATE VIEW duty_reconciliation_view AS
SELECT
  a.id                    AS assignment_id,
  a.duty_tax_bill_id,
  dtb.invoice_no            AS duty_invoice_no,
  a.order_id,
  o.ref_no                    AS po_no,
  di.invoice_no,
  ic.name                      AS item_type,
  COALESCE(o.size_label, s.label) AS sizes,
  COALESCE(os.awb_no, di.awb_no) AS awb_no,
  -- 2026-10-24 — live order country, never the stale dispatch copy: a country
  -- corrected on the order after dispatch must show correctly on every
  -- freight/duty reconciliation sheet. See
  -- db/2026-10-24-live-order-country-on-bill-views.sql.
  COALESCE(NULLIF(o.destination_country, ''), NULLIF(o.buyer_country, ''), di.buyer_country) AS buyer_country,
  o.order_value_inr AS org_sale_amt_inr,
  frv.gross_shipping_amt         AS shipping_amt,
  a.duty_tax_amt_usd,
  a.duty_tax_amt_inr,
  a.other_charge,
  a.gst_18pct,
  (COALESCE(a.duty_tax_amt_inr,0) + COALESCE(a.other_charge,0) + COALESCE(a.gst_18pct,0)) AS duty_gross_amt,
  (COALESCE(frv.gross_shipping_amt,0) + COALESCE(a.duty_tax_amt_inr,0) + COALESCE(a.other_charge,0) + COALESCE(a.gst_18pct,0)) AS shipping_and_duty,
  CASE WHEN COALESCE(o.order_value_inr,0) = 0 THEN NULL
       ELSE (COALESCE(frv.gross_shipping_amt,0) + COALESCE(a.duty_tax_amt_inr,0) + COALESCE(a.other_charge,0) + COALESCE(a.gst_18pct,0)) / o.order_value_inr
  END AS shipping_and_duty_pct,
  CASE WHEN COALESCE(o.order_value_inr,0) = 0 THEN NULL ELSE frv.gross_shipping_amt / o.order_value_inr END AS shipping_pct,
  CASE WHEN COALESCE(o.order_value_inr,0) = 0 THEN NULL
       ELSE (COALESCE(a.duty_tax_amt_inr,0) + COALESCE(a.other_charge,0) + COALESCE(a.gst_18pct,0)) / o.order_value_inr
  END AS duty_pct,
  a.remark
FROM duty_bill_awb_assignments a
JOIN duty_tax_bills dtb        ON dtb.id = a.duty_tax_bill_id
JOIN orders o                   ON o.id = a.order_id
LEFT JOIN order_shipments os     ON os.id = a.order_shipment_id
LEFT JOIN dispatch_invoices di   ON di.order_id = a.order_id
LEFT JOIN item_categories ic      ON ic.id = o.item_category_id
LEFT JOIN sizes s                  ON s.id = o.size_id
LEFT JOIN freight_reconciliation_view frv ON frv.order_id = a.order_id;


-- =============================================================================
-- SECTION 9 — DOCUMENTS: Washing Data / Debit Note / Credit Note / Internal Invoice
-- All 4 use the shared reserve_next_number()/format_document_no() machinery
-- from section 3, each via its own tiny BEFORE INSERT trigger (document
-- number is a per-company-per-FY running sequence, exactly like the old
-- doc_number_formula()).
-- =============================================================================

CREATE VIEW duty_awb_net_view AS
SELECT
  a.id AS assignment_id,
  a.duty_tax_bill_id,
  a.order_id,
  a.order_shipment_id,
  os.awb_no,
  COALESCE(v.duty_gross_amt, 0) AS gross_duty_amt,
  COALESCE(dtb.credit_note_amt, 0)
    * (COALESCE(v.duty_gross_amt, 0) / NULLIF(bill_gross.total_gross, 0))
    + COALESCE(a.credit_note_amt, 0)
    - COALESCE(a.debit_note_amt, 0)
    AS cn_allocated_inr,
  COALESCE(v.duty_gross_amt, 0)
    - (COALESCE(dtb.credit_note_amt, 0)
         * (COALESCE(v.duty_gross_amt, 0) / NULLIF(bill_gross.total_gross, 0))
       + COALESCE(a.credit_note_amt, 0)
       - COALESCE(a.debit_note_amt, 0)) AS net_duty_amt
FROM duty_bill_awb_assignments a
JOIN duty_tax_bills dtb ON dtb.id = a.duty_tax_bill_id
LEFT JOIN order_shipments os ON os.id = a.order_shipment_id
LEFT JOIN duty_reconciliation_view v ON v.assignment_id = a.id
LEFT JOIN (
  SELECT x.duty_tax_bill_id, SUM(COALESCE(v2.duty_gross_amt, 0)) AS total_gross
  FROM duty_bill_awb_assignments x
  LEFT JOIN duty_reconciliation_view v2 ON v2.assignment_id = x.id
  GROUP BY x.duty_tax_bill_id
) bill_gross ON bill_gross.duty_tax_bill_id = a.duty_tax_bill_id;
COMMENT ON VIEW duty_awb_net_view IS
  '2026-09-17: per-AWB NET duty after credit notes — same auto-proportional '
  'CN split as freight_awb_net_view, by duty gross amount.';

CREATE TABLE washing_entries (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id             uuid NOT NULL REFERENCES companies(id),
  party_id                 uuid NOT NULL REFERENCES parties(id),
  chalan_no                 text UNIQUE,     -- auto-assigned, format NM/CH/26-27/0001
  chalan_date                 date NOT NULL,
  order_id                     uuid REFERENCES orders(id),   -- optional PO/RF/RG reference
  sku_id                         uuid REFERENCES skus(id),
  item_size                       text,
  pcs                               integer,
  sq_mtr_ft                         numeric(10,2),
  rate                               numeric(14,2),
  amount                              numeric(14,2) GENERATED ALWAYS AS (sq_mtr_ft * rate) STORED,   -- AMOUNT = SQ/MTR/FT * RATE
  debit_charges                       numeric(14,2),
  -- 2026-10-24b: round-figure adjustment — net payable = amount + round_off_amt.
  round_off_amt                       numeric(8,2) NOT NULL DEFAULT 0
                                        CHECK (round_off_amt >= -1000 AND round_off_amt <= 1000),
  store_id                              uuid REFERENCES stores(id),
  created_at                             timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION trg_washing_entries_doc_no() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_code text; v_num int;
BEGIN
  SELECT short_code INTO v_code FROM companies WHERE id = NEW.company_id;
  v_num := reserve_next_number(NEW.company_id, 'DOC_CH', true, NEW.chalan_date);
  NEW.chalan_no := format_document_no(v_code, 'CH', fy_label(NEW.chalan_date), v_num);
  RETURN NEW;
END; $$;
CREATE TRIGGER washing_entries_before_insert BEFORE INSERT ON washing_entries
  FOR EACH ROW WHEN (NEW.chalan_no IS NULL) EXECUTE FUNCTION trg_washing_entries_doc_no();

CREATE TABLE debit_notes (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  debit_note_no             text UNIQUE,     -- auto-assigned, format NM/DN/26-27/0001
  debit_note_date             date NOT NULL,
  against_invoice_bill_no       text,
  party_id                       uuid NOT NULL REFERENCES parties(id),
  order_id                         uuid REFERENCES orders(id),   -- old "PO No."
  particulars                       text,
  bill_no                             text,
  bill_date                           date,
  sq_ft                                 numeric(10,2),
  qty                                     integer,
  rate                                     numeric(14,2),
  po_amount                                 numeric(14,2) GENERATED ALWAYS AS (sq_ft * rate) STORED,  -- PO Amount = Sq.Ft * Rate
  -- 2026-08-29 — "20 pcs liye 260 ki rate se lekin usne 270 ki rate se
  -- lagaya hai to matlab 1 pcs par 10 rupes jyada liya hai": the common
  -- real case for a Debit Note is "vendor billed at a higher per-unit rate
  -- than what was agreed/PO'd" — po_rate/billed_rate are purely informational
  -- reference fields (both nullable, NOT generated) that let the form
  -- auto-compute debit_amount = (billed_rate - po_rate) * qty for the user
  -- instead of them doing that math by hand, and let the printed report
  -- show the breakup transparently. debit_amount itself stays a plain
  -- manually-set column (unchanged) since not every Debit Note is a rate-
  -- difference case — some are flat charges with no per-unit rate at all.
  po_rate                                   numeric(14,2),
  billed_rate                               numeric(14,2),
  debit_amount                               numeric(14,2) NOT NULL DEFAULT 0,   -- independent of PO Amount (matches source)
  -- Old "Taxable" column was a pure alias of Debit Amount (Taxable = Debit
  -- Amount, no other use) — dropped as redundant; CGST/SGST/Total below
  -- reference debit_amount directly instead.
  cgst_2_5pct                                 numeric(14,2) GENERATED ALWAYS AS (debit_amount * 0.025) STORED,
  sgst_2_5pct                                  numeric(14,2) GENERATED ALWAYS AS (debit_amount * 0.025) STORED,
  -- 2026-10-29: signed round-figure adjustment, added to the note's total
  -- (see db/2026-10-29-round-off-all-documents.sql). debit_amount stays the
  -- pre-GST agreed amount, so the 5% GST is not charged on the rounding.
  round_off_amt                                numeric(8,2) NOT NULL DEFAULT 0
                                                 CHECK (round_off_amt >= -1000 AND round_off_amt <= 1000),
  total_amount                                  numeric(14,2) GENERATED ALWAYS AS (debit_amount * 1.05 + round_off_amt) STORED,
  remark                                          text,
  created_at                                       timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION trg_debit_notes_doc_no() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_code text; v_num int;
BEGIN
  SELECT short_code INTO v_code FROM companies WHERE id = NEW.company_id;
  v_num := reserve_next_number(NEW.company_id, 'DOC_DN', true, NEW.debit_note_date);
  NEW.debit_note_no := format_document_no(v_code, 'DN', fy_label(NEW.debit_note_date), v_num);
  RETURN NEW;
END; $$;
CREATE TRIGGER debit_notes_before_insert BEFORE INSERT ON debit_notes
  FOR EACH ROW WHEN (NEW.debit_note_no IS NULL) EXECUTE FUNCTION trg_debit_notes_doc_no();

-- Old sheet: Credit Note — refund against a dispatched/invoiced order. No
-- formulas in the source besides the CN No. itself (all amount fields are
-- plain manual/form entry).
CREATE TABLE credit_notes (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                uuid NOT NULL REFERENCES companies(id),
  store_id                    uuid REFERENCES stores(id),        -- old "PORTAL"
  cn_no                         text UNIQUE,     -- auto-assigned, format NM/CN/26-27/0001
  vendor_cn_no                    text,          -- 2026-09-13: the issuing party's own CN number as printed on their document (db/2026-09-13-credit-note-vendor-no-and-gst.sql)
  cn_kind                           text CHECK (cn_kind IN ('buyer_refund', 'supplier')),  -- 2026-09-13: the TWO kinds of credit note (db/2026-09-13-credit-note-kinds-and-gst-slabs.sql) - 'buyer_refund' = we refund the BUYER against an ORDER (raised by us, no bill involved); 'supplier' = against a BILL we owe: purchase-party shortage/rate-diff (we raise it) or a courier's own freight CN (they issue it - quoted 3k, billed 5k, case raised, CN 2k + 18% GST). NULL = legacy rows predating the concept.
  awb_no                              text,          -- 2026-09-13: the AWB/tracking no(s) this CN refunds - a courier CN often covers MORE THAN ONE AWB on one document (free text). Multi-AWB adjustment against matching bill_pass_register rows is driven from this (db/2026-09-13-credit-note-awb-and-duplicate-guard.sql).
  gst_rate_pct                    numeric(4,2) CHECK (gst_rate_pct IN (2.5, 3, 4, 6, 9)),  -- 2026-09-13: GST rate on this CN; NULL = no GST. INDIVIDUAL cgst/sgst rate - TOTAL GST is double it, matching purchase_bills.gst_rate_pct convention: 2.5=5% total (rugs/cloth), 6=12% total (kurti > Rs.1000/pc), 9=18% total (courier freight CNs, office expenses, everything else)
  credit_note_date                date NOT NULL,
  order_id                          uuid REFERENCES orders(id),   -- old "ORDER ID" (marketplace order no. or PO — see SCHEMA_NOTES #7)
  item_id                             text,       -- marketplace line-item id, when applicable
  buyer_name                            text,
  refund_date                             date,
  item_name                                 text,
  item_price                                 numeric(14,2),
  invoice_no                                   text,
  invoice_value_usd                              numeric(14,2),
  invoice_value_inr                               numeric(14,2),
  refund_amount                                     numeric(14,2) NOT NULL DEFAULT 0,
  -- 2026-10-29: signed round-figure adjustment ALREADY included in
  -- refund_amount — pre-round-off refund = refund_amount - round_off_amt.
  -- The app stores the rounded net so every reader of refund_amount (list,
  -- register, A4 sheet, Bill Payment, ledger, statement) reflects it with no
  -- extra arithmetic. See db/2026-10-29-round-off-all-documents.sql.
  round_off_amt                                      numeric(8,2) NOT NULL DEFAULT 0
                                                       CHECK (round_off_amt >= -1000 AND round_off_amt <= 1000),
  refund_amt_usd                                      numeric(14,2),
  refund_amt_inr                                        numeric(14,2),
  credit_note_status                                      text,     -- old "CREDIT NOTE" column (free text status)
  checked_by_employee_id                                    uuid REFERENCES employees(id),
  refund_type                                                 refund_type,
  debit_note_id                                                 uuid REFERENCES debit_notes(id),
  created_by_employee_id                                          uuid REFERENCES employees(id),
  remark                                                            text,
  created_at                                                          timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION trg_credit_notes_doc_no() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_code text; v_num int;
BEGIN
  SELECT short_code INTO v_code FROM companies WHERE id = NEW.company_id;
  v_num := reserve_next_number(NEW.company_id, 'DOC_CN', true, NEW.credit_note_date);
  NEW.cn_no := format_document_no(v_code, 'CN', fy_label(NEW.credit_note_date), v_num);
  RETURN NEW;
END; $$;
CREATE TRIGGER credit_notes_before_insert BEFORE INSERT ON credit_notes
  FOR EACH ROW WHEN (NEW.cn_no IS NULL) EXECUTE FUNCTION trg_credit_notes_doc_no();

-- Order Hold/Cancel/Refund (pending item 2, 2026-08-08) — see
-- db/2026-08-08-order-hold-cancel-refund.sql for the full design. One row
-- per refund entered against a cancelled OR returned order (see
-- db/2026-08-25-return-status-and-refund-breakdown.sql); credit_note_id is
-- set only for the dispatched-and-invoiced path (application logic decides
-- that, not a DB trigger).
--
-- 2026-08-25 — user's own clarification, verbatim: an order with no work
-- done on it that gets cancelled needs no Credit Note, just a row here
-- (order.status stays 'Cancelled'). An order that WAS invoiced/dispatched/
-- delivered, and the buyer returns it post-delivery for a customer-
-- satisfaction refund, is NOT a cancellation — "order to dispatch kar diya
-- cancel thodi hua hai" — so that path now sets order.status to 'Returned'
-- instead (see the returnOrder action, orders/actions.ts) while still
-- generating a Credit Note exactly like the Cancel path does, keyed off the
-- same order.invoice_id check. `refund_basis_percent`/`*_refund_amount`
-- below capture the optional %-of-order-value + shipping + duty/tax
-- breakdown the refund calculator now offers — `refund_amount` (above)
-- stays the single authoritative total (auto-filled from the breakdown,
-- but always manually editable — "case-by-case decide karna padta hai"
-- remains the rule, this is a convenience calculator, not a rigid formula).
-- 2026-11-20 — WhatsApp "REF PHOTO <order no>" automation log. The photos
-- themselves live in the existing orders.photo_url / orders.photo_urls —
-- photo #1 is the main photo and every later entry is a Close-Up / Reference
-- photo, so nothing about order data or its saved size units changes.
-- event_id is a hash of the order state and is UNIQUE per (order, type), so a
-- repeated webhook/click cannot send the same photos twice; a retry updates
-- this row instead of inserting another. sent_at stays NULL unless at least
-- one image genuinely left the OMS. See
-- db/2026-11-20-whatsapp-reference-photos.sql for the full rationale.
CREATE TABLE order_whatsapp_messages (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid REFERENCES companies(id) ON DELETE SET NULL,
  order_id                uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  order_reference         text NOT NULL,
  message_type            text NOT NULL DEFAULT 'reference_photo'
                            CHECK (message_type IN ('reference_photo', 'order_update', 'order_status')),
  event_id                text NOT NULL,
  message_text            text,
  attachment_photo_ids    text[] NOT NULL DEFAULT '{}',
  whatsapp_message_ids    text[] NOT NULL DEFAULT '{}',
  delivery_status         text NOT NULL DEFAULT 'pending'
                            CHECK (delivery_status IN (
                              'queued', 'pending', 'processing', 'sent', 'partial',
                              'delivered', 'read', 'failed', 'skipped'
                            )),
  error_message           text,
  retry_count             integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  created_by_employee_id  uuid REFERENCES employees(id) ON DELETE SET NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  sent_at                 timestamptz,
  -- 2026-11-25 — automatic order-status messages (folded from
  -- db/2026-11-25-whatsapp-order-status.sql). The same log carries both kinds;
  -- these columns are NULL on a reference-photo row.
  customer_phone          text,
  previous_status         text,
  new_status              text,
  provider                text NOT NULL DEFAULT 'whapi',
  provider_message_id     text,
  delivered_at            timestamptz,
  read_at                 timestamptz,
  next_attempt_at         timestamptz,
  last_attempt_at         timestamptz,
  UNIQUE (order_id, message_type, event_id)
);
CREATE INDEX idx_order_whatsapp_messages_order_created
  ON order_whatsapp_messages (order_id, created_at DESC);
CREATE INDEX idx_order_whatsapp_messages_status
  ON order_whatsapp_messages (delivery_status, created_at DESC)
  WHERE delivery_status IN ('failed', 'partial', 'pending');
CREATE INDEX idx_order_whatsapp_retry
  ON order_whatsapp_messages (delivery_status, next_attempt_at)
  WHERE message_type = 'order_status';
CREATE INDEX idx_order_whatsapp_provider_message
  ON order_whatsapp_messages (provider_message_id)
  WHERE provider_message_id IS NOT NULL;

ALTER TABLE order_whatsapp_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_whatsapp_messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS allow_authenticated_all ON order_whatsapp_messages;
CREATE POLICY allow_authenticated_all ON order_whatsapp_messages
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

-- 2026-11-25 — admin-controlled automatic order-status messages (folded from
-- db/2026-11-25-whatsapp-order-status.sql). One row per company; a missing row
-- means the built-in defaults (all three triggers on, default templates).
-- No token column: the Whapi token lives only in the deployment environment.
CREATE TABLE company_whatsapp_settings (
  company_id                uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  auto_status_enabled       boolean NOT NULL DEFAULT true,
  hold_enabled              boolean NOT NULL DEFAULT true,
  cancel_enabled            boolean NOT NULL DEFAULT true,
  process_enabled           boolean NOT NULL DEFAULT true,
  hold_template             text NOT NULL DEFAULT 'Hold this order {po}',
  cancel_template           text NOT NULL DEFAULT 'Cancel This Order {po}',
  process_template          text NOT NULL DEFAULT 'Process This Order {po}',
  updated_by_employee_id    uuid REFERENCES employees(id) ON DELETE SET NULL,
  updated_at                timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE company_whatsapp_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS company_whatsapp_settings_authenticated_all ON company_whatsapp_settings;
CREATE POLICY company_whatsapp_settings_authenticated_all ON company_whatsapp_settings
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

CREATE TABLE order_refunds (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id                  uuid NOT NULL REFERENCES orders(id),
  refund_amount             numeric(14,2) NOT NULL CHECK (refund_amount >= 0),
  refund_currency           varchar(3) NOT NULL REFERENCES currencies(code),
  refund_date               date NOT NULL,
  reason                    text,
  credit_note_id            uuid REFERENCES credit_notes(id),
  entry_by_employee_id      uuid NOT NULL REFERENCES employees(id),
  -- NULL = fully manual entry, calculator not used. Otherwise the % of
  -- order_value_original picked from the 10–100% dropdown.
  refund_basis_percent      numeric(5,2),
  order_value_refund_amount numeric(14,2) NOT NULL DEFAULT 0,
  shipping_refund_amount    numeric(14,2) NOT NULL DEFAULT 0,
  duty_refund_amount        numeric(14,2) NOT NULL DEFAULT 0,
  -- App-computed at save time via the SAME computeCurrencyConversion()
  -- every order's own order_value_usd/order_value_inr uses (official
  -- Exchange Rate Master rate as of refund_date, live-rate fallback, else
  -- left NULL) — regardless of refund_currency, so a refund in EUR (or any
  -- other currency) still nets correctly against INR-denominated revenue.
  -- Used by pl_dashboard_by_company_view / pl_dashboard_by_month_view /
  -- the Sale & Profit report to net a refunded order's revenue against its
  -- refund(s) — 2026-08-25, user confirmed ("ha kar do isko bhi").
  refund_amount_inr         numeric(14,2),
  refund_amount_usd         numeric(14,2),
  created_at                timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_order_refunds_order ON order_refunds(order_id);

-- 2026-11-05 — REFUND EDIT / DELETE (folded from
-- db/2026-11-05-refund-edit-delete-and-measurement.sql). A refund is no
-- longer write-once: it can be corrected or removed, so the row needs to say
-- when/who last changed it (created_at stays the original entry time and is
-- never rewritten). The optional qty/payment/reference/remarks fields are
-- the "all previously entered refund details" the owner asked to be
-- editable; NULL on every historical row = not recorded, never guessed.
-- order_refunds is hard-deleted on confirmation (the credit note created
-- with it is removed and the restock reversed in the same action); the
-- audit_log keeps the who/what/why of every edit and delete.
ALTER TABLE order_refunds
  ADD COLUMN IF NOT EXISTS refund_qty    numeric(14,2)
    CHECK (refund_qty IS NULL OR refund_qty >= 0),
  ADD COLUMN IF NOT EXISTS payment_mode  text,
  ADD COLUMN IF NOT EXISTS reference_no  text,
  ADD COLUMN IF NOT EXISTS remarks       text,
  ADD COLUMN IF NOT EXISTS updated_at    timestamptz,
  ADD COLUMN IF NOT EXISTS updated_by_employee_id uuid REFERENCES employees(id) ON DELETE SET NULL;
UPDATE order_refunds SET updated_at = created_at WHERE updated_at IS NULL;
ALTER TABLE order_refunds ALTER COLUMN updated_at SET DEFAULT now();
ALTER TABLE order_refunds ALTER COLUMN updated_at SET NOT NULL;

-- Old sheet: Internal Invoice — one company billing another for goods/
-- services moved between them. from_company <> to_company enforced by CHECK.
CREATE TABLE internal_invoices (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),   -- "From Company" — the invoicing sequence owner
  from_company_id           uuid NOT NULL REFERENCES companies(id),
  to_company_id               uuid NOT NULL REFERENCES companies(id),
  invoice_no                    text UNIQUE,     -- auto-assigned, format NM/II/26-27/0001
  invoice_date                    date NOT NULL,
  description                       text NOT NULL,
  qty                                 numeric(10,2) NOT NULL,
  rate                                 numeric(14,2) NOT NULL,
  amount                                 numeric(14,2) GENERATED ALWAYS AS (qty * rate) STORED,
  gst_18pct                                numeric(14,2) GENERATED ALWAYS AS (qty * rate * 0.18) STORED,
  -- 2026-10-29: signed round-figure adjustment, added to the invoice total
  -- (see db/2026-10-29-round-off-all-documents.sql). GST still applies to
  -- qty × rate only.
  round_off_amt                             numeric(8,2) NOT NULL DEFAULT 0
                                              CHECK (round_off_amt >= -1000 AND round_off_amt <= 1000),
  total_amount                               numeric(14,2) GENERATED ALWAYS AS (qty * rate * 1.18 + round_off_amt) STORED,
  prepared_by_employee_id                      uuid REFERENCES employees(id),
  remark                                         text,
  created_at                                       timestamptz NOT NULL DEFAULT now(),
  CHECK (from_company_id <> to_company_id)
);
CREATE OR REPLACE FUNCTION trg_internal_invoices_doc_no() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_code text; v_num int;
BEGIN
  SELECT short_code INTO v_code FROM companies WHERE id = NEW.from_company_id;
  v_num := reserve_next_number(NEW.from_company_id, 'DOC_II', true, NEW.invoice_date);
  NEW.invoice_no := format_document_no(v_code, 'II', fy_label(NEW.invoice_date), v_num);
  NEW.company_id := NEW.from_company_id;
  RETURN NEW;
END; $$;
CREATE TRIGGER internal_invoices_before_insert BEFORE INSERT ON internal_invoices
  FOR EACH ROW WHEN (NEW.invoice_no IS NULL) EXECUTE FUNCTION trg_internal_invoices_doc_no();

-- 2026-08-06: customer-facing export sales invoice (CSB-V/CSB-IV) — item
-- from claude/pending-feature-requests-2026-08-06.md + fully scoped in
-- claude/invoice-origin-declarations-and-numbering.md. NOT the same thing
-- as `internal_invoices` above (that's company-to-company, no customs
-- content at all) — kept as a clearly separate table rather than
-- overloading one "invoices" table with two unrelated shapes.
--
-- One sales_invoice covers one OR MORE `orders` rows (a buyer-batch that
-- ships together — see orders.ref_no_base) via orders.invoice_id below,
-- rather than duplicating line-item data here; the invoice's own item
-- table is built by querying orders WHERE invoice_id = this row's id.
--
-- Numbering: invoice_no uses the order's STORE's invoice_ref_prefix (e.g.
-- "NL"), master_invoice_no uses the COMPANY's master_invoice_prefix (e.g.
-- "NYM") — both via format_invoice_no(), both reserved through
-- reserve_next_number() at generation time in application code (same
-- "app reserves, not a DB trigger" reasoning as orders.ref_no — see that
-- column's comment — because which store's prefix to use depends on which
-- orders were picked, which the DB can't know before the row exists).
CREATE TABLE sales_invoices (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                 uuid NOT NULL REFERENCES companies(id),
  store_id                     uuid NOT NULL REFERENCES stores(id),   -- whose invoice_ref_prefix was used
  invoice_no                     text NOT NULL,
  master_invoice_no                text NOT NULL,
  invoice_date                       date NOT NULL DEFAULT CURRENT_DATE,

  -- Shipment Term deliberately free text, not an enum — real samples show
  -- more than just DDP/DDU (see section 6 of the invoice notes doc).
  shipment_term                        text NOT NULL,
  csb_type                               text NOT NULL CHECK (csb_type IN ('CSB-V', 'CSB-IV')),
  courier_company                          text NOT NULL,

  -- FedEx-only, auto-generated per section 2 of the invoice notes doc
  -- (<SCHEME>/N/<TERM>/B/E/-/<DDMMYY>, SCHEME = CS5 for CSB-V / CS4 for
  -- CSB-IV) — application-computed at generation time, stored (not a
  -- generated column) because it's editable afterward like everything else
  -- on an invoice before it's finalized/printed.
  department_reference_no                    text,

  destination_country                          text,
  -- Origin declaration text, auto-selected by destination_country per
  -- section 1 of the invoice notes doc, always editable afterward — same
  -- "generate once into an editable field, never auto-resynced" pattern as
  -- HR Letters' bodyTemplate (see letter-form.tsx).
  origin_declaration                             text,

  -- Per-order (not per-company) — user confirmed 2026-08-06 this is typed
  -- in at invoice time, only when applicable (see section 1c).
  ioss_number                                      text,

  -- 2026-08-08: "WEIGHT OR DIMENSION KYU NAHI MANG RAHA" — customs
  -- declaration needs the shipment's own weight/dimensions typed in AT
  -- invoice time (may differ from whatever dispatch_invoices.shipping_
  -- weight_kg/length_cm/etc. later records for freight-billing purposes —
  -- deliberately a SEPARATE value, not a read of that table, per user's
  -- choice among the options presented). Nullable/optional like the other
  -- editable-afterward invoice fields above.
  weight_kg                                          numeric(10,3),
  length_cm                                          numeric(10,2),
  width_cm                                           numeric(10,2),
  height_cm                                          numeric(10,2),

  buyer_name_address                                 text NOT NULL,   -- copied from the order(s) at generation time, editable
  remark                                               text,

  -- Value breakdown (2026-08-10) — see db/2026-08-10-invoice-value-
  -- breakdown.sql's header comment for the full formula (verified against
  -- a real sample invoice). value_percent/invoice_value_usd/
  -- item_cost_total/insurance_total/freight_total are auto-computed for
  -- CSB-V (marketplace-based 60%, see value-breakdown.ts), left NULL/manual for CSB-IV.
  value_percent                                          numeric(5,2),
  -- 2026-08-11: despite the "_usd" suffix (kept unchanged to avoid a
  -- disruptive rename across every consumer of this column), these 4
  -- totals are in whatever currency invoice_currency below says — CSB-V
  -- now follows the order's own order_currency instead of always USD (see
  -- value-breakdown.ts). For any invoice generated before this change,
  -- invoice_currency is NULL and these are exactly what they always were:
  -- USD (CSB-V) or the order's own currency (CSB-IV, unchanged either way).
  invoice_value_usd                                      numeric(14,2),
  item_cost_total                                        numeric(14,2),
  insurance_total                                        numeric(14,2),
  freight_total                                          numeric(14,2),
  invoice_currency                                       text,   -- see comment above; NULL = legacy invoice, infer as before
  taxable_value_inr                                      numeric(14,2),
  declared_value_words                                   text,

  -- Fuller customs-invoice detail fields (2026-08-10) — see the same
  -- migration file's header comment.
  awb_no                                                 text,
  vessel_flight_no                                       text,
  port_of_discharge                                      text,
  marks_and_nos                                          text,
  no_of_packages                                         integer,
  buyer_email                                            text,
  buyer_phone                                            text,
  other_than_consignee                                   text,
  vat_number                                             text,
  eori_number                                            text,

  -- Broker + Duty Payable block (2026-08-11) — "if there is a designated
  -- broker for this shipment, please provide contact information" +
  -- "Duty & Taxes payable by () Exporter () Consignee () Other". broker_*
  -- are plain manual entry (usually blank — most shipments have no
  -- separate customs broker). duty_payable_by is auto-derived at
  -- generation time from shipment_term (DDP -> Exporter, DDU/DAP ->
  -- Consignee, else left NULL for the preparer to pick manually) — see
  -- src/lib/invoices/duty-payable.ts — but stays freely editable
  -- afterward like every other field on this table.
  broker_name                                            text,
  broker_tel                                             text,
  broker_contact                                         text,
  duty_payable_by                                        text CHECK (duty_payable_by IN ('Exporter', 'Consignee', 'Other')),
  duty_payable_other_specify                             text,

  created_by_employee_id                                 uuid NOT NULL REFERENCES employees(id),
  created_at                                               timestamptz NOT NULL DEFAULT now(),

  UNIQUE (company_id, invoice_no),
  -- 2026-09-19 (audit fix, item B2) — master_invoice_no had no uniqueness
  -- guard at all; see db/2026-09-19-sales-invoices-master-invoice-no-unique.sql
  UNIQUE (company_id, master_invoice_no)
);
CREATE INDEX idx_sales_invoices_company ON sales_invoices(company_id);

COMMENT ON TABLE sales_invoices IS
  'PID (Product Identifier) block for EU B2C orders — section 1b of the invoice notes doc — is deliberately '
  'NOT implemented yet: user asked (2026-08-06) to discuss the Manufacturer Product ID / GTIN fallback '
  'approach separately before building it. Every other section (origin declaration, numbering, Department '
  'Reference No., HSN, exporter block) is built.';

-- Added here (not on the `orders` table above, at its original definition)
-- because it references sales_invoices, which is defined after orders in
-- this file. One or more orders (a buyer-batch) point at the same invoice
-- once generated; NULL = not yet invoiced.
ALTER TABLE orders ADD COLUMN invoice_id uuid REFERENCES sales_invoices(id);
CREATE INDEX idx_orders_invoice ON orders(invoice_id);


-- =============================================================================
-- SECTION 10 — STOCK MODULE  (old sheets: Stock Master / Stock In / Stock Out)
-- "CURRENT STOCK" was a live SUMIFS(Stock In) - SUMIFS(Stock Out) formula —
-- per the task's explicit instruction, this becomes a VIEW, not a stored/
-- synced column, so it can never drift from the in/out ledger.
-- SOURCE (JK/HT/APL/AK Enterprises/Shivam) is a `parties` row, not a free
-- string — see parties table comment.
-- =============================================================================

-- Catalog: which SKU+SOURCE combinations exist at all (old Stock Master's
-- non-formula columns). A SKU+SOURCE with 0 net movement still shows here
-- with 0 stock via the view's LEFT JOINs.
CREATE TABLE stock_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_party_id    uuid NOT NULL REFERENCES parties(id),
  sku_code             text NOT NULL,     -- raw-material code — a separate code space from finished-goods `skus`,
                                           -- see SCHEMA_NOTES.md open question #8
  product_name           text,
  UNIQUE (source_party_id, sku_code)
);

CREATE TABLE stock_in (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_party_id       uuid NOT NULL REFERENCES parties(id),
  sku_code                text NOT NULL,
  product_name              text,
  -- CHALAN NO. is NOT NULL-enforced at the application layer for live
  -- entry ("no stock movement without a chalan" is the user's own hard
  -- rule, enforced in saveStockIn()) but deliberately left NULLABLE here
  -- because bulk CSV backfill of historical stock predates that rule in
  -- the old system too — see CSV_UPLOAD_SHEETS comment in Code.gs.
  chalan_no                  text,
  in_date                      date,
  quantity_in                    numeric(14,2) NOT NULL,
  rate_per_qty                     numeric(14,2),
  total_amt                          numeric(14,2) GENERATED ALWAYS AS (quantity_in * COALESCE(rate_per_qty,0)) STORED,
  gst_5pct                             numeric(14,2) GENERATED ALWAYS AS (quantity_in * COALESCE(rate_per_qty,0) * 0.05) STORED,
  to_be_paid                             numeric(14,2) GENERATED ALWAYS AS (quantity_in * COALESCE(rate_per_qty,0) * 1.05) STORED,
  party_chalan_no                          text,
  our_chalan_no                              text,
  bill_no                                      text,
  bill_date                                      date,
  paid_date                                        date,
  remark                                             text,
  created_at                                           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_stock_in_source_sku ON stock_in(source_party_id, sku_code);

CREATE TABLE stock_out (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_party_id       uuid NOT NULL REFERENCES parties(id),
  sku_code                text NOT NULL,
  product_name              text,
  chalan_no                  text,     -- see stock_in.chalan_no comment
  out_date                     date,
  quantity_out                   numeric(14,2) NOT NULL,
  remark                           text,
  created_at                         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_stock_out_source_sku ON stock_out(source_party_id, sku_code);

-- =============================================================================
-- MATERIAL OUT CHALAN — 2026-08-17, header + (existing) stock_out as its
-- line items. One chalan covers several SKU/qty rows going OUT to one
-- party at once; stock_out itself is unchanged in shape, it just gets an
-- optional link back to the chalan that grouped it. This block was written
-- straight into a standalone migration on 2026-08-17
-- (db/2026-08-17-material-out-and-shipment-handover-chalans.sql) and only
-- folded into this file on 2026-08-29 when it was noticed missing here —
-- it has been live in production the whole time. `through`/`no_of_packages`
-- were added 2026-08-29 (evening) to match the physical NYKO MART chalan
-- pad — see db/2026-08-29-received-chalan-and-moc-fields.sql.
-- =============================================================================
CREATE TABLE material_out_chalans (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  party_id       uuid NOT NULL REFERENCES parties(id),   -- who the raw material was given to
  chalan_no       text UNIQUE,     -- auto-assigned, format NM/MOC/26-27/0001
  chalan_date       date NOT NULL,
  through             text,       -- optional, matches physical pad's "Through"
  no_of_packages        integer,   -- optional, matches physical pad
  remark                  text,
  created_at                timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION trg_material_out_chalans_doc_no() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_code text; v_num int;
BEGIN
  SELECT short_code INTO v_code FROM companies WHERE id = NEW.company_id;
  v_num := reserve_next_number(NEW.company_id, 'DOC_MOC', true, NEW.chalan_date);
  NEW.chalan_no := format_document_no(v_code, 'MOC', fy_label(NEW.chalan_date), v_num);
  RETURN NEW;
END; $$;
CREATE TRIGGER material_out_chalans_before_insert BEFORE INSERT ON material_out_chalans
  FOR EACH ROW WHEN (NEW.chalan_no IS NULL) EXECUTE FUNCTION trg_material_out_chalans_doc_no();
CREATE INDEX idx_material_out_chalans_company ON material_out_chalans(company_id);
CREATE INDEX idx_material_out_chalans_party ON material_out_chalans(party_id);

ALTER TABLE stock_out ADD COLUMN chalan_id uuid REFERENCES material_out_chalans(id);
CREATE INDEX idx_stock_out_chalan ON stock_out(chalan_id);
COMMENT ON COLUMN stock_out.chalan_id IS
  'Set when this row was created via the Material OUT Chalan multi-line form — several stock_out rows can '
  'share one chalan_id. NULL for rows entered the old single-row way (chalan_no free text still works as before).';

-- =============================================================================
-- SHIPMENT HANDOVER CHALAN — 2026-08-17, header + line-per-order. Groups
-- however many orders were physically handed to one courier on one day
-- under a single auto-numbered chalan. Same "written straight into a
-- standalone migration, folded in here later" history as Material OUT
-- Chalan above.
-- =============================================================================
CREATE TABLE shipment_handover_chalans (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  courier_party_id uuid NOT NULL REFERENCES parties(id),
  chalan_no        text UNIQUE,     -- auto-assigned, format NM/SHC/26-27/0001
  chalan_date        date NOT NULL,
  remark                text,
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION trg_shipment_handover_chalans_doc_no() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_code text; v_num int;
BEGIN
  SELECT short_code INTO v_code FROM companies WHERE id = NEW.company_id;
  v_num := reserve_next_number(NEW.company_id, 'DOC_SHC', true, NEW.chalan_date);
  NEW.chalan_no := format_document_no(v_code, 'SHC', fy_label(NEW.chalan_date), v_num);
  RETURN NEW;
END; $$;
CREATE TRIGGER shipment_handover_chalans_before_insert BEFORE INSERT ON shipment_handover_chalans
  FOR EACH ROW WHEN (NEW.chalan_no IS NULL) EXECUTE FUNCTION trg_shipment_handover_chalans_doc_no();
CREATE INDEX idx_shipment_handover_chalans_company ON shipment_handover_chalans(company_id);

CREATE TABLE shipment_handover_chalan_lines (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chalan_id   uuid NOT NULL REFERENCES shipment_handover_chalans(id) ON DELETE CASCADE,
  order_id      uuid NOT NULL REFERENCES orders(id),
  remark          text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  -- One order's shipment can only be handed over once.
  UNIQUE (order_id)
);
CREATE INDEX idx_shipment_handover_lines_chalan ON shipment_handover_chalan_lines(chalan_id);

-- =============================================================================
-- RECEIVED CHALAN — 2026-08-29 (evening, follow-up round). The
-- "party -> company" counterpart to Material OUT Chalan, but deliberately
-- NOT wired to stock_in — Purchase Bill and Stock In are two entirely
-- separate, unlinked systems in this app, so auto-generating a Received
-- Chalan from a Purchase Bill save must not silently create phantom
-- stock_in rows the user never entered (real double-counting risk for
-- anyone who also does a manual Stock In for the same delivery). This is a
-- paperwork/proof-of-receipt document, same design philosophy as
-- journal_vouchers — best-effort, non-blocking, snapshot-based, never a
-- ledger mutation. See db/2026-08-29-received-chalan-and-moc-fields.sql for
-- the full design rationale and the auto-generation grouping logic
-- (mirrors src/lib/bill-grouping.ts's groupBills() key, learned from the
-- Journal Voucher "one JV per invoice, not per item" fix the same evening).
-- =============================================================================
CREATE TABLE received_chalans (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id),
  party_id            uuid NOT NULL REFERENCES parties(id),   -- who the material came FROM
  chalan_no             text UNIQUE,     -- auto-assigned, format NM/RC/26-27/0001
  chalan_date             date NOT NULL,
  order_id                  uuid REFERENCES orders(id),   -- optional — "bina PO ke maal aa sakta hai"
  through                     text,      -- optional, matches physical pad
  no_of_packages                integer,  -- optional, matches physical pad
  source                       text CHECK (source IS NULL OR source IN ('manual', 'purchase_bill')),
  source_id                      uuid,   -- representative bill_pass_register.id when source='purchase_bill'; no FK (polymorphic-by-source)
  remark                            text,
  created_at                          timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION trg_received_chalans_doc_no() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_code text; v_num int;
BEGIN
  SELECT short_code INTO v_code FROM companies WHERE id = NEW.company_id;
  v_num := reserve_next_number(NEW.company_id, 'DOC_RC', true, NEW.chalan_date);
  NEW.chalan_no := format_document_no(v_code, 'RC', fy_label(NEW.chalan_date), v_num);
  RETURN NEW;
END; $$;
CREATE TRIGGER received_chalans_before_insert BEFORE INSERT ON received_chalans
  FOR EACH ROW WHEN (NEW.chalan_no IS NULL) EXECUTE FUNCTION trg_received_chalans_doc_no();
CREATE INDEX idx_received_chalans_company ON received_chalans(company_id);
CREATE INDEX idx_received_chalans_party ON received_chalans(party_id);
-- One Received Chalan per auto-generation source (mirrors journal_vouchers'
-- partial unique index on bill_pass_register_id) — manual chalans
-- (source_id NULL) are never deduped against each other.
CREATE UNIQUE INDEX uq_received_chalans_source_id
  ON received_chalans(source_id) WHERE source_id IS NOT NULL;

CREATE TABLE received_chalan_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chalan_id      uuid NOT NULL REFERENCES received_chalans(id) ON DELETE CASCADE,
  description     text NOT NULL,
  qty               numeric(14,2) NOT NULL,
  qty_unit            text NOT NULL DEFAULT 'FT'
                          CHECK (qty_unit IN ('FT', 'MTR', 'INCH', 'YARD', 'CM', 'MM', 'PCS')),
  rate                  numeric(14,2),
  remark                  text,
  created_at                timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_received_chalan_items_chalan ON received_chalan_items(chalan_id);

CREATE VIEW stock_current_view AS
SELECT
  si.id                AS stock_item_id,
  si.source_party_id,
  si.sku_code,
  si.product_name,
  COALESCE(SUM(i.quantity_in), 0) - COALESCE(SUM(o.quantity_out), 0) AS current_stock
FROM stock_items si
LEFT JOIN stock_in  i ON i.source_party_id = si.source_party_id AND i.sku_code = si.sku_code
LEFT JOIN stock_out o ON o.source_party_id = si.source_party_id AND o.sku_code = si.sku_code
GROUP BY si.id, si.source_party_id, si.sku_code, si.product_name;
COMMENT ON VIEW stock_current_view IS
  'Old Stock Master!CURRENT STOCK (SUMIFS(Stock In) - SUMIFS(Stock Out), matched on SOURCE+SKU). Computed '
  'live on every query — never stored — so it can never drift from the in/out ledger.';


-- =============================================================================
-- SECTION 11 — BILL PASS REGISTER  (old sheet: unified vendor bill-pass ledger)
-- =============================================================================
CREATE TABLE bill_pass_register (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id               uuid NOT NULL REFERENCES companies(id),
  invoice_no                 text,
  vendor_invoice_no            text,     -- "VND. INVOICE NO." — the vendor's own bill number
  invoice_type                   invoice_type,
  credit_note_id                    uuid REFERENCES credit_notes(id),
  invoice_date                        date,
  invoice_recv_date                     date,
  credit_note_date                        date,
  total_amt                                 numeric(14,2) NOT NULL DEFAULT 0,
  credit_note_amt                             numeric(14,2) NOT NULL DEFAULT 0,
  -- 2026-08-27: adj_amt — SUM of bill_pass_register_adjustments targeting
  -- this row, trigger-maintained (never hand-typed). Separate from the
  -- pre-existing credit_note_amt above (that stays plain/manual, used by
  -- Freight/Duty/Salary bill entry, untouched by this) — this is how a
  -- Debit/Credit Note's amount reduces THIS invoice's payable even when
  -- the note itself was raised against a DIFFERENT invoice. See
  -- db/2026-08-27-note-linking-and-adjustments.sql.
  adj_amt                                       numeric(14,2) NOT NULL DEFAULT 0,
  -- TO BE PAY = TOTAL AMT - CREDIT NOTE AMT - ADJ AMT; BALANCE DUE = TO BE
  -- PAY - TOTAL PAID (inlined, since a generated column can't reference
  -- another one); DUE DATE = INVOICE RECV. DATE + 7 (net-7 terms, matching
  -- the source data).
  to_be_pay                                     numeric(14,2) GENERATED ALWAYS AS (total_amt - credit_note_amt - adj_amt) STORED,
  total_paid                                      numeric(14,2) NOT NULL DEFAULT 0,   -- plain imported value (source's own formula was a broken cross-file IMPORTRANGE)
  balance_due                                       numeric(14,2) GENERATED ALWAYS AS (total_amt - credit_note_amt - adj_amt - total_paid) STORED,
  due_date                                            date GENERATED ALWAYS AS (invoice_recv_date + 7) STORED,
  party_id                                              uuid REFERENCES parties(id),
  party_type                                              text,
  shipping_pct                                              numeric(6,4),
  duty_tax_pct                                                numeric(6,4),
  prepared_by_employee_id                                       uuid REFERENCES employees(id),
  passed_by_employee_id                                           uuid REFERENCES employees(id),
  payment_by_employee_id                                            uuid REFERENCES employees(id),
  remark                                                              text,
  -- 2026-08-12: employee_id identifies WHICH employee a Salary/Advance row
  -- is for (party_id stays NULL for these — an employee isn't a vendor
  -- party). source/source_id are a loose (deliberately not-FK'd, same
  -- convention as this table's own comment below) pointer back to
  -- whichever salary_payments/employee_advances row auto-inserted this —
  -- NULL/NULL means it was typed in directly, same as every vendor bill.
  employee_id                                                            uuid REFERENCES employees(id),
  source                                                                   text,
  source_id                                                                  uuid,
  -- 2026-08-12 (round 11): new 2-level approval workflow (Approvals L1/L2
  -- dashboard tiles) — see bill_approval_status's own comment above and
  -- db/2026-08-12-round11-unbuilt-dashboard-sections.sql.
  approval_status   bill_approval_status NOT NULL DEFAULT 'Pending',
  approved_l1_by    uuid REFERENCES employees(id),
  approved_l1_at    timestamptz,
  approved_l2_by    uuid REFERENCES employees(id),
  approved_l2_at    timestamptz,
  rejected_by       uuid REFERENCES employees(id),
  rejected_at       timestamptz,
  rejection_reason  text,
  created_at                                                            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_bill_pass_company  ON bill_pass_register(company_id);
CREATE INDEX idx_bill_pass_party    ON bill_pass_register(party_id);
CREATE INDEX idx_bill_pass_employee ON bill_pass_register(employee_id);
CREATE INDEX idx_bill_pass_approval_status ON bill_pass_register(approval_status);

-- 2026-08-18 perf fix — bill-payment/page.tsx's main query is
-- `.eq(company_id).gt(balance_due, 0).order(due_date)`; idx_bill_pass_company
-- above covers the company_id half but Postgres still has to sort every
-- matching row by due_date and filter balance_due in-memory. A partial
-- index matching this exact WHERE clause lets it satisfy the whole query
-- (filter + sort) from the index alone. See db/2026-08-18-bill-pass-due-date-index.sql.
CREATE INDEX idx_bill_pass_company_due_date ON bill_pass_register(company_id, due_date) WHERE balance_due > 0;

-- 2026-08-12 (round 11): payment ledger backing the "Bill Payment"
-- dashboard tile — bill_pass_register.total_paid (above) is recomputed as
-- SUM(amount) over this table on every insert (see
-- src/app/dashboard/bill-payment/actions.ts) rather than edited by hand.
CREATE TABLE bill_pass_register_payments (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_pass_register_id    uuid NOT NULL REFERENCES bill_pass_register(id) ON DELETE CASCADE,
  amount                     numeric(14,2) NOT NULL CHECK (amount > 0),
  payment_date                  date NOT NULL,
  payment_mode                     text,     -- NEFT / RTGS / Cheque / Cash / UPI — free text, no fixed list given
  reference_no                        text,  -- cheque no. / UTR / transaction ref
  remark                                 text,
  entered_by                                uuid REFERENCES employees(id),
  entered_on                                   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_bpr_payments_bill ON bill_pass_register_payments(bill_pass_register_id);

-- 2026-08-27 — the "raised against" link for Debit/Credit Notes. Added via
-- ALTER (not inlined into the debit_notes/credit_notes CREATE TABLE blocks
-- above) purely because this schema.sql lists those two tables BEFORE
-- bill_pass_register — same forward-reference workaround the migration
-- file itself uses.
ALTER TABLE debit_notes
  ADD COLUMN bill_pass_register_id uuid REFERENCES bill_pass_register(id);
CREATE INDEX idx_debit_notes_bill_pass_register ON debit_notes(bill_pass_register_id);
ALTER TABLE credit_notes
  ADD COLUMN bill_pass_register_id uuid REFERENCES bill_pass_register(id);
CREATE INDEX idx_credit_notes_bill_pass_register ON credit_notes(bill_pass_register_id);

-- 2026-08-27 (later same day) — "esa hi credite note me karo esa hi
-- courior ke credit note debit note me karo": vendor-side party link for
-- Credit Note, mirroring debit_notes.party_id — see
-- db/2026-08-27-credit-note-party-link.sql.
ALTER TABLE credit_notes
  ADD COLUMN party_id uuid REFERENCES parties(id);
CREATE INDEX idx_credit_notes_party ON credit_notes(party_id);

-- 2026-08-29 (later, same day as the Debit Note rate-difference ALTER
-- above) — "ab esa system credit note ,internal invoice ke liye bhi
-- banao": same Rate Difference Calculator, scoped to Credit Note's
-- vendor-side (Party) flow only — the PO/buyer-refund flow above
-- (order_id/buyer_name/item_price/refund_amount) is untouched. Unlike
-- debit_notes, credit_notes never had a qty column at all, so this adds
-- all three fields. See db/2026-08-29-credit-note-rate-difference.sql.
ALTER TABLE credit_notes
  ADD COLUMN qty numeric(14,2),
  ADD COLUMN po_rate numeric(14,2),
  ADD COLUMN billed_rate numeric(14,2);

-- 2026-08-27 — cross-invoice Debit/Credit Note adjustments. "kisi bill me
-- agar credit debit adjust karna pade kisi dusre invoice me to vo bhi
-- hona chahiye" — a note's amount can reduce a DIFFERENT invoice's
-- payable than the one it was raised against (debit_notes/credit_notes.
-- bill_pass_register_id, below, is the "raised against" link; this table
-- is where it's actually APPLIED — one note can split across several
-- target bills). bill_pass_register.adj_amt (above) is the trigger-
-- maintained SUM of this table per target row — see
-- db/2026-08-27-note-linking-and-adjustments.sql for the trigger and the
-- P&L view changes that net this into purchase expense.
CREATE TABLE bill_pass_register_adjustments (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_pass_register_id      uuid NOT NULL REFERENCES bill_pass_register(id) ON DELETE CASCADE,
  debit_note_id                uuid REFERENCES debit_notes(id) ON DELETE CASCADE,
  credit_note_id                  uuid REFERENCES credit_notes(id) ON DELETE CASCADE,
  amount                             numeric(14,2) NOT NULL CHECK (amount > 0),
  remark                                text,
  created_by_employee_id                  uuid REFERENCES employees(id),
  created_at                                 timestamptz NOT NULL DEFAULT now(),
  CHECK ( (debit_note_id IS NOT NULL AND credit_note_id IS NULL)
       OR (debit_note_id IS NULL AND credit_note_id IS NOT NULL) )
);
CREATE INDEX idx_bpr_adjustments_target ON bill_pass_register_adjustments(bill_pass_register_id);
CREATE INDEX idx_bpr_adjustments_debit_note ON bill_pass_register_adjustments(debit_note_id);
CREATE INDEX idx_bpr_adjustments_credit_note ON bill_pass_register_adjustments(credit_note_id);
-- 2026-09-14 — FedEx ledger mismatch diagnosis ("fedex ke jitne ke bill
-- apne pass credit match huye ... lekin phir bhi match nahi ho raha
-- credit note adjust karne vala fourmula ki vajh se to nahi ho raha kahi
-- galt tarike se to nahi bana diya"): a courier/duty CN can reach a
-- bill's payable through TWO doors — baked into total_amt at "Send to
-- Finance" time (the send form's default is source gross − CN), and/or
-- afterwards as a bill_pass_register_adjustments row (adj_amt). Both
-- doors on the same bill = the payable was reduced TWICE, which is
-- exactly the "payments don't match" symptom. This read-only view lists
-- every finance-ledger courier/duty bill with both CN amounts side by
-- side and flags the double-applied cases; see
-- db/2026-09-14-courier-cn-audit-view.sql for the usage queries.
CREATE VIEW courier_cn_audit_view AS
SELECT
  bpr.id                                     AS bill_pass_register_id,
  bpr.company_id,
  bpr.party_id,
  bpr.vendor_invoice_no,
  bpr.invoice_type,
  bpr.source,
  bpr.source_id,
  bpr.total_amt                              AS ledger_total_amt,
  COALESCE(fb.gross_total_amt, dtb.gross_total_amt) AS source_gross_amt,
  COALESCE(fb.credit_note_amt, 0)            AS source_cn_amt,
  GREATEST(COALESCE(fb.gross_total_amt, dtb.gross_total_amt, 0) - bpr.total_amt, 0) AS cn_in_total,
  bpr.adj_amt                                AS cn_adjusted,
  bpr.credit_note_amt                        AS manual_cn_amt,
  bpr.total_paid,
  bpr.balance_due,
  (bpr.adj_amt > 0
    AND COALESCE(fb.gross_total_amt, dtb.gross_total_amt, 0) > bpr.total_amt) AS double_applied_flag
FROM bill_pass_register bpr
LEFT JOIN freight_bills fb   ON bpr.source = 'freight_bill'   AND bpr.source_id = fb.id
LEFT JOIN duty_tax_bills dtb ON bpr.source = 'duty_tax_bill'  AND bpr.source_id = dtb.id
WHERE bpr.invoice_type IN ('FREIGHT INVOICE', 'DUTY TAX');

-- 2026-09-13 — "KISI INVIOCE KI DO BAAR ENTRY NAHI AAYEGI DUPLICATE
-- RESTICATION JARURI HAI" — hard DB-level guard: a MANUALLY-ENTERED bill
-- (source IS NULL) can never repeat the same (company, party, vendor
-- invoice no., invoice type, invoice date) — that is always a double
-- entry. company_id and invoice_date are BOTH part of the key:
--   * invoice_date — small vendors restart numbering monthly ("82" in
--     two different months = two REAL documents from the same party);
--   * company_id — one vendor invoice is routinely posted to SEVERAL
--     companies (20 orders split 10/5/5 across Nyko Mart/Rugara/CASA
--     ARRA = one bill per company, same party + invoice no. — exactly
--     what the ledger cross-company merge combines).
-- Both dateless and company-less attempts failed on live data (party
-- 4c3405b2, vendor invoice "82", Purchase, 2026-03-10). coalesce
-- handles legacy undated rows. App-mirrored rows (source IS NOT NULL:
-- purchase_bill per-PO mirrors, freight/duty imports) are exempt via
-- the partial WHERE, since one real vendor document legitimately lands
-- as several mirrored rows (see db/2026-09-13-credit-note-awb-and-
-- duplicate-guard.sql).
CREATE UNIQUE INDEX uq_bill_pass_manual_no_duplicates
  ON bill_pass_register (company_id, party_id, lower(btrim(vendor_invoice_no)), invoice_type, coalesce(invoice_date, date '1900-01-01'))
  WHERE source IS NULL AND vendor_invoice_no IS NOT NULL AND btrim(vendor_invoice_no) <> '' AND party_id IS NOT NULL;

-- 2026-09-14 — cross-company invoice MERGE (db/2026-09-14-bill-merge.sql):
-- the same vendor invoice (same party + no. + type) legitimately lives as
-- separate rows under DIFFERENT companies; merging picks one KEEPER row,
-- re-points every loser's payments onto it (total_paid recomputes from the
-- payments ledger as everywhere else), zeros the losers' outstanding
-- financials and tags them — never deletes, so the audit trail and the
-- keeper's URL survive. NULL = not merged (the normal case).
ALTER TABLE bill_pass_register
  ADD COLUMN IF NOT EXISTS merged_into_bill_id uuid REFERENCES bill_pass_register(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_bpr_merged_into ON bill_pass_register(merged_into_bill_id)
  WHERE merged_into_bill_id IS NOT NULL;
CREATE OR REPLACE FUNCTION trg_bpr_adjustments_sync() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_ids uuid[];
  v_id uuid;
BEGIN
  v_ids := ARRAY[]::uuid[];
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    v_ids := v_ids || NEW.bill_pass_register_id;
  END IF;
  IF TG_OP IN ('DELETE', 'UPDATE') THEN
    v_ids := v_ids || OLD.bill_pass_register_id;
  END IF;
  FOREACH v_id IN ARRAY v_ids LOOP
    UPDATE bill_pass_register
    SET adj_amt = COALESCE((SELECT SUM(amount) FROM bill_pass_register_adjustments WHERE bill_pass_register_id = v_id), 0)
    WHERE id = v_id;
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE TRIGGER bpr_adjustments_sync_ins AFTER INSERT ON bill_pass_register_adjustments
  FOR EACH ROW EXECUTE FUNCTION trg_bpr_adjustments_sync();
CREATE TRIGGER bpr_adjustments_sync_upd AFTER UPDATE ON bill_pass_register_adjustments
  FOR EACH ROW EXECUTE FUNCTION trg_bpr_adjustments_sync();
CREATE TRIGGER bpr_adjustments_sync_del AFTER DELETE ON bill_pass_register_adjustments
  FOR EACH ROW EXECUTE FUNCTION trg_bpr_adjustments_sync();

-- 2026-08-29 (evening) — Journal Voucher (JV). User (Hindi, verbatim): "ek
-- genral voutcher banega jo bhi bills honge unke liye ... uska bhi apna
-- serial hoyega sath me jiska jiske sath JV/GRN katega uske sath link
-- hoyega" — a JV should exist for every bill, its own serial number,
-- linked back to whichever bill it belongs to. Auto-generates the instant
-- a bill lands in bill_pass_register (Purchase/Courier/Duty Bill — see
-- actions.ts's createJournalVoucherForBill, called from
-- savePurchaseBillCore/sendFreightBillToFinance/sendDutyBillToFinance).
-- Follow-up: "JV no automatic ke sath sath manual optiomn bhi hona
-- chahiye" — a manual/unlinked JV is also supported, hence
-- bill_pass_register_id is nullable and Vendor/Invoice/Debit Amount are
-- snapshotted onto this table directly rather than being a pure live join.
-- See db/2026-08-29-journal-voucher.sql for the full design rationale.
CREATE TABLE journal_vouchers (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  jv_no                   text UNIQUE,           -- assigned by trigger below, same pattern as debit_notes.debit_note_no
  jv_date                 date NOT NULL DEFAULT CURRENT_DATE,
  -- Optional link — NULL for a manually-created, free-standing JV. When
  -- set, this is the authoritative bill; a partial unique index (below)
  -- still guarantees at most one JV per bill_pass_register row, whichever
  -- path created it (auto-generate-on-send, or manual entry picking an
  -- existing bill via PartyBillPicker).
  bill_pass_register_id   uuid REFERENCES bill_pass_register(id) ON DELETE SET NULL,
  party_id                uuid REFERENCES parties(id),   -- Vendor
  vendor_invoice_no        text,
  invoice_date              date,
  debit_amount               numeric(14,2) NOT NULL DEFAULT 0,
  -- 2026-10-29: signed round-figure adjustment ALREADY included in
  -- debit_amount — pre-round-off debit = debit_amount - round_off_amt.
  -- See db/2026-10-29-round-off-all-documents.sql.
  round_off_amt               numeric(8,2) NOT NULL DEFAULT 0
                                CHECK (round_off_amt >= -1000 AND round_off_amt <= 1000),
  -- Manual/fallback Passed Amount — when bill_pass_register_id is set, the
  -- report page shows the LIVE bill_pass_register.to_be_pay instead (nets
  -- out any linked Debit/Credit Note); this column is what a manual/
  -- unlinked JV actually uses.
  passed_amount               numeric(14,2),
  item_details                  text,
  qty                             numeric(12,2),
  qty_unit                          text,
  qlty                                text,   -- Quality — free text, no other table has this concept
  particulars                          text,
  remark                                 text,
  created_by_employee_id                  uuid REFERENCES employees(id),   -- set for manual entries, NULL for auto-generated
  created_at                                timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_journal_vouchers_company ON journal_vouchers(company_id);
CREATE INDEX idx_journal_vouchers_party ON journal_vouchers(party_id);
-- Partial unique — enforces "at most one JV per bill" without blocking the
-- many JVs that have no bill_pass_register_id at all (manual/unlinked).
CREATE UNIQUE INDEX idx_journal_vouchers_bill_unique
  ON journal_vouchers(bill_pass_register_id) WHERE bill_pass_register_id IS NOT NULL;
COMMENT ON TABLE journal_vouchers IS
  'Auto-generated (on Purchase/Courier/Duty bill -> Bill Pass Register) or manually entered. Vendor/Invoice/Debit Amount are snapshotted; Passed Amount is read live from bill_pass_register.to_be_pay when linked, else uses the stored column.';
COMMENT ON COLUMN journal_vouchers.qlty IS 'Quality — free text, no other table has this concept; always manually entered.';
CREATE OR REPLACE FUNCTION trg_journal_vouchers_doc_no() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_code text; v_num int;
BEGIN
  SELECT short_code INTO v_code FROM companies WHERE id = NEW.company_id;
  v_num := reserve_next_number(NEW.company_id, 'DOC_JV', true, NEW.jv_date);
  NEW.jv_no := format_document_no(v_code, 'JV', fy_label(NEW.jv_date), v_num);
  RETURN NEW;
END; $$;
CREATE TRIGGER journal_vouchers_before_insert BEFORE INSERT ON journal_vouchers
  FOR EACH ROW WHEN (NEW.jv_no IS NULL) EXECUTE FUNCTION trg_journal_vouchers_doc_no();

-- 2026-08-12 (round 10): also auto-inserted for purchase_bills (source=
-- 'purchase_bill', unambiguous — order_id always resolves one company) and,
-- via an explicit reviewed "Send to Bill Pass Register" action, for
-- freight_bills/duty_tax_bills (source='freight_bill'/'duty_tax_bill') —
-- those two stay a manual confirm step because one invoice can span AWBs
-- across multiple companies with no stored split, so the company can't be
-- inferred safely; see actions.ts. UNIQUE (not a plain index) so a second
-- insert for the same (source, source_id) — e.g. a raced double-submit of
-- "Send to Bill Pass Register" — fails at the DB level instead of silently
-- double-posting; the app's own check-then-insert is only the first line
-- of defense, this is the real backstop.
CREATE UNIQUE INDEX uq_bill_pass_register_source
  ON bill_pass_register(source, source_id)
  WHERE source IS NOT NULL AND source_id IS NOT NULL;
COMMENT ON TABLE bill_pass_register IS
  'Old sheets: "RUG ARA-ALL BILLS" / "NYKO MART-ALL BILLS" master bill-pass ledgers, unified into one table '
  'with company_id replacing "one workbook per company". Deliberately NOT strictly FK''d to freight_bills / '
  'duty_tax_bills / purchase_bills — the source data doesn''t establish that mapping, so forcing it now risks '
  'guessing; this stays its own standalone payable ledger (see SCHEMA_NOTES.md open question #9). '
  '2026-08-12: also the single Finance-visible ledger for Salary/Advance payouts (employee_id set, party_id '
  'NULL) alongside every vendor/courier bill (party_id set, employee_id NULL) — see salary_payments / '
  'employee_advances below.';
COMMENT ON COLUMN bill_pass_register.source IS
  'NULL = manually entered (vendor/courier bill, typed in directly). ''salary_payment'' / ''employee_advance'' / '
  '''purchase_bill'' = auto-inserted the moment the source row is saved (company unambiguous in all 3 cases). '
  '''freight_bill'' / ''duty_tax_bill'' = inserted via an explicit reviewed "Send to Bill Pass Register" action '
  '(2026-08-12, round 10) since those two invoices can span multiple companies with no stored split.';


-- =============================================================================
-- SECTION 12 — SALE & PROFIT LEDGER + P&L DASHBOARD
-- Old sheet: Sale & Profit Ledger (historical, CSV-imported, bypasses the
-- live order form on purpose — see CSV_UPLOAD_SHEETS comment in Code.gs).
-- Old sheet: P&L Dashboard — 100% live formulas over the ledger -> becomes
-- 2 VIEWs (company-wise, month-wise), per the task's explicit instruction.
-- =============================================================================
CREATE TABLE sale_profit_ledger (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  store_id                  uuid REFERENCES stores(id),
  order_id                    uuid REFERENCES orders(id),   -- best-effort match; historical rows may predate `orders`
  po_rf_rg_no                   text,     -- kept as text too — historical rows aren't guaranteed to resolve to order_id
  marketplace_order_no            text,
  order_date                        date,
  invoice_no                          text,
  invoice_date                          date,
  item_category_id                        uuid REFERENCES item_categories(id),
  sizes                                     text,
  qty                                         integer,
  buyer_name                                    text,
  buyer_country                                   text,
  sale_value_usd                                    numeric(14,2),
  total_value_inr                                     numeric(14,2) NOT NULL DEFAULT 0,
  total_expenses_inr                                    numeric(14,2) NOT NULL DEFAULT 0,
  -- NET TOTAL VALUE / PORTAL EXPENSES (25%) / NET EARN / PROFIT % all
  -- inlined off total_value_inr/total_expenses_inr (can't chain generated
  -- columns) — same 25%-portal-expense assumption as the old Net Revenue
  -- sheet; NULLIF guards the division the same way the old sheet's
  -- IF(...=0,"",...) did.
  net_total_value                                         numeric(14,2) GENERATED ALWAYS AS (total_value_inr - total_expenses_inr) STORED,
  portal_expenses_25pct                                     numeric(14,2) GENERATED ALWAYS AS (total_value_inr * 0.25) STORED,
  net_earn                                                    numeric(14,2) GENERATED ALWAYS AS ((total_value_inr - total_expenses_inr) - (total_value_inr * 0.25)) STORED,
  profit_pct                                                    numeric(8,6) GENERATED ALWAYS AS (
                                                                   ((total_value_inr - total_expenses_inr) - (total_value_inr * 0.25))
                                                                   / NULLIF(total_value_inr, 0)
                                                                 ) STORED,
  delivery_status                                                 delivered_status,
  created_at                                                        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_sale_ledger_company ON sale_profit_ledger(company_id);
CREATE INDEX idx_sale_ledger_invoice_date ON sale_profit_ledger(invoice_date);

-- 2026-08-20 — Gap 4 of the "5 real gaps" plan (see
-- claude/five-gaps-implementation-plan-2026-08-20.md and
-- db/2026-08-20-internal-expenses.sql): office/cash overhead (rent,
-- electricity, fuel, etc.) not tied to any purchase order or AWB — a
-- previously-flagged gap (bank-ledger "OFFICE EXP." rows had nowhere to
-- go). Feeds the two P&L views below as a distinct overhead line, kept
-- separate from sale_profit_ledger.total_expenses_inr (per-order
-- marketplace/shipping expense — different meaning) rather than merged
-- into it. category is plain text (validated in actions.ts against an
-- app-level Set, not a DB enum) since the category list is open-ended.
CREATE TABLE internal_expenses (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  expense_date            date NOT NULL,
  category                text NOT NULL,
  amount_inr              numeric(14,2) NOT NULL CHECK (amount_inr > 0),
  payment_mode            text,
  remark                  text,
  created_by_employee_id  uuid REFERENCES employees(id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  -- 2026-10-28 — office expenses became vendor-bill shaped (see
  -- db/2026-10-28-internal-expense-bills.sql): the bill's header fields sit
  -- on every line row and the lines of one bill share entry_group_id. A NULL
  -- entry_group_id means "this older row is its own one-line bill".
  party_id                uuid REFERENCES parties(id) ON DELETE SET NULL,
  invoice_no              text,
  invoice_date            date,
  description             text,
  entry_group_id          uuid,
  updated_at              timestamptz
);
CREATE INDEX idx_internal_expenses_company ON internal_expenses(company_id);
CREATE INDEX idx_internal_expenses_date    ON internal_expenses(expense_date);
CREATE INDEX idx_internal_expenses_group   ON internal_expenses(entry_group_id) WHERE entry_group_id IS NOT NULL;
CREATE INDEX idx_internal_expenses_party   ON internal_expenses(party_id) WHERE party_id IS NOT NULL;

-- 2026-09-15 — "kuch payment auto debit hote hai credit card se — erank,
-- etsy bill, ebay & other": the REGISTRY of recurring card auto-debits
-- (eRank, Etsy bill, eBay store…). NOT the expense itself — each month's
-- actual expense still lands in internal_expenses (stamped with
-- recurring_debit_id + recurring_month) so the P&L views keep folding it
-- in unchanged. See db/2026-09-15-recurring-card-debits.sql for the full
-- rationale (idempotency cursor last_logged_month, day_of_month clamping,
-- variable-amount bills).
CREATE TABLE recurring_card_debits (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  vendor_name       text NOT NULL,
  category          text NOT NULL DEFAULT 'Bank/Card Charges',
  amount            numeric(14,2) CHECK (amount IS NULL OR amount > 0),
  card_label        text,
  day_of_month      int NOT NULL CHECK (day_of_month BETWEEN 1 AND 31),
  active            boolean NOT NULL DEFAULT true,
  last_logged_month text,
  remark            text,
  created_by_employee_id uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now()
  -- NOTE (2026-09-19): expression uniqueness (lower(vendor_name)) can't be a
  -- table constraint in Postgres — it was a syntax error here. See the
  -- dedicated unique index right below the table.
);
CREATE UNIQUE INDEX uq_recurring_card_debits_company_vendor
  ON recurring_card_debits(company_id, lower(vendor_name));
CREATE INDEX idx_recurring_card_debits_company ON recurring_card_debits(company_id) WHERE active;
-- (company_id, lower(vendor_name)) unique index emitted above, right after
-- the table — see the NOTE inside the CREATE TABLE.
ALTER TABLE internal_expenses
  ADD COLUMN recurring_debit_id uuid REFERENCES recurring_card_debits(id) ON DELETE SET NULL;
ALTER TABLE internal_expenses
  ADD COLUMN recurring_month text;
CREATE INDEX idx_internal_expenses_recurring ON internal_expenses(recurring_debit_id) WHERE recurring_debit_id IS NOT NULL;
CREATE UNIQUE INDEX uq_internal_expenses_recurring_month
  ON internal_expenses(recurring_debit_id, recurring_month)
  WHERE recurring_debit_id IS NOT NULL AND recurring_month IS NOT NULL;

-- 2026-08-20 (order-value fix, part 2 — P&L goes live): user confirmed P&L
-- should also switch to orders.order_value_inr as its revenue driver
-- instead of only ever reading the CSV-imported sale_profit_ledger. Per
-- the user's own decisions this round: (1) expenses = order-tied Courier +
-- Duty (via freight_reconciliation_view/duty_reconciliation_view, summed
-- per order) PLUS every purchase_bills row company-wide, whether or not
-- it's linked to a specific order (g_total_plus_gst, GST-inclusive — same
-- convention as gross_shipping_amt/duty_gross_amt); (2) month grouping is
-- now orders.order_date (not an invoice date). Cancelled orders are
-- excluded from revenue and expense (a cancelled order isn't a real sale)
-- — Returned stays included, since a return is a fulfilled sale that came
-- back; refunds are handled by the separate `refunds` table, out of scope
-- here. This is an assumption, not a confirmed user decision — flag if
-- Cancelled/Returned handling should differ.
--
-- 2026-08-25 RESOLVED: user confirmed ("ha kar do isko bhi") — Returned
-- (and any other refunded, non-Cancelled) order's revenue here now nets
-- against its refund(s). See `order_refund_totals` in
-- pl_dashboard_by_company_view / pl_dashboard_by_month_view below, and the
-- same fix in src/app/dashboard/reports/sale-profit/page.tsx.
--
-- sale_profit_ledger is NOT dropped and NOT ignored: rows with order_id
-- IS NULL are genuinely historical entries that predate the live `orders`
-- table (per that table's own comment — the Statement Entry CSV-import
-- screen still exists for exactly this backfill case) and have no other
-- source, so they're still added in. Rows WITH an order_id are now
-- skipped here (the live order they point at is already counted via
-- `orders` directly) to avoid double-counting the same sale twice.
CREATE VIEW order_courier_duty_expense_view AS
SELECT
  o.id AS order_id, o.company_id, o.order_date, o.status,
  COALESCE(courier.amt, 0) AS courier_expense_inr,
  COALESCE(duty.amt, 0)    AS duty_expense_inr
FROM orders o
LEFT JOIN (SELECT order_id, SUM(gross_shipping_amt) AS amt FROM freight_reconciliation_view GROUP BY order_id) courier ON courier.order_id = o.id
LEFT JOIN (SELECT order_id, SUM(duty_gross_amt)      AS amt FROM duty_reconciliation_view    GROUP BY order_id) duty    ON duty.order_id    = o.id;
COMMENT ON VIEW order_courier_duty_expense_view IS
  'Per-order Courier+Duty expense (summed across every AWB/shipment on that order), used by the live P&L views '
  'below. Not itself company-scoped in RLS — inherits from `orders`.';

-- 2026-08-25: resolves the "flag if Cancelled/Returned handling should
-- differ" note above — user confirmed Returned-order revenue SHOULD be
-- netted against its refund(s). `order_refund_totals` sums
-- order_refunds.refund_amount_inr (app-computed at save time via the same
-- computeCurrencyConversion() every order value uses — see
-- saveOrderRefund, orders/actions.ts) per order, and total_sale_value_inr
-- below now subtracts it. This covers every refund, not just Returned
-- orders' — including the new goodwill/duty-only refund on an order that
-- stays Dispatched/Delivered (see order-hold-cancel-actions.tsx) — since
-- any money actually paid back to a buyer should reduce recognized
-- revenue regardless of which status button was clicked. Cancelled orders
-- are unaffected either way: their FULL order_value_inr is already
-- excluded by the FILTER below, refund or not.
-- ============================================================================
-- (2026-09-19) pl_dashboard_by_company_view is now defined in SECTION 17f
-- (2026-09-17b final shape with total_sale_value_usd, folded from
-- db/2026-09-17b-pl-usd-and-company-month.sql) — it must come AFTER the
-- marketplace/bank tables its CTEs join (a fresh apply failed here before
-- the move).
-- ============================================================================


-- ============================================================================
-- (2026-09-19) pl_dashboard_by_month_view is now defined in SECTION 17g
-- (per-company round-9 shape, rebuilt from
-- db/2026-09-18-pl-month-per-company.sql) — it must come AFTER the
-- marketplace/bank tables its CTEs join (a fresh apply failed here before
-- the move). The old all-companies shape that lived here merged every
-- company into one row per month — wrong for a multi-company system.
-- ============================================================================


-- 2026-09-19 (audit fix, item C6) — pl_dashboard_by_company_month_view,
-- pl_dashboard_by_store_view, current_employee_id(), finance_dashboard_
-- monthly() and finance_dashboard_unlinked_purchase_washing() all existed
-- live and in database.ts but were never added here — documentation debt
-- flagged by the audit, not a runtime risk (this file isn't executed;
-- it's the assembled reference). Backfilled below from their own source
-- migrations (db/2026-09-17b-pl-usd-and-company-month.sql,
-- db/2026-09-19-pl-store-finance-purchase-cn-netting.sql) and, for
-- current_employee_id (no tracked migration file defines it — created
-- directly at some point), from its live definition.

-- (2026-09-19 audit fix, item C6) pl_dashboard_by_company_month_view and
-- pl_dashboard_by_store_view were backfilled here, but SECTION 17 (P&L
-- appendix, end of file) defines both — including the 2026-09-19 purchase-
-- credit-note NETTING of expense_purchase_inr. Duplicate definitions = last
-- CREATE wins on a fresh apply, which would silently un-net the number, and
-- the mid-file copies also forward-referenced etsy_ledger_lines. They now
-- live ONLY in SECTION 17 (17g and 17f).

-- (2026-09-19 audit fix, item C6) finance_dashboard_monthly() and
-- finance_dashboard_unlinked_purchase_washing() were first backfilled here,
-- but SECTION 17h (end of file) already folds them — including the 2026-09-19
-- credit-note NETTING of expense_purchase_inr. Two definitions = last CREATE
-- wins on a fresh apply, which silently un-netted the number; they now live
-- ONLY in SECTION 17h. See db/2026-09-18b-finance-dashboard-rpc.sql +
-- db/2026-09-18c-pl-purchase-washing-order-linked.sql +
-- db/2026-09-19-pl-store-finance-purchase-cn-netting.sql.


-- =============================================================================
-- SECTION 13 — REFUNDS  (old sheets: Dispatch & Refund / FBA Refund / No Dispatch & Refund — unified)
-- The 3 old sheets were the same shape with 2 small variations (FBA Refund
-- has no ITEM ID; No Dispatch & Refund adds a REASON) — normalized into
-- one table with a `source` discriminator instead of 3 near-duplicate
-- tables, per the task's instruction not to treat near-identical sheets as
-- separate flat tables where normalization is the better call.
-- =============================================================================
CREATE TABLE refunds (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source                 refund_source NOT NULL,
  pass_by_employee_id      uuid REFERENCES employees(id),   -- old "PASS BY RD SIR"
  marketplace_order_no       text,
  item_id                      text,     -- NULL for source = 'FBA' (old FBA Refund sheet had no ITEM ID column)
  buyer_name                     text,
  store_id                         uuid REFERENCES stores(id),   -- old "PORTALS"
  invoice_no                         text,
  status                               order_status,
  order_amt_usd                          numeric(14,2),
  refund_amt_usd                           numeric(14,2),
  refund_amt_pct                             numeric(8,6) GENERATED ALWAYS AS (refund_amt_usd / NULLIF(order_amt_usd, 0)) STORED,
  refund_type                                  refund_type,
  refund_date                                    date,
  credit_note_id                                   uuid REFERENCES credit_notes(id),
  reason                                             text,     -- only populated for source = 'NO_DISPATCH'
  remark                                               text,
  created_at                                             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_refunds_source ON refunds(source);
CREATE INDEX idx_refunds_store  ON refunds(store_id);


-- =============================================================================
-- SECTION 14 — PORTAL PAYMENT RECONCILIATION
-- Old sheet header preserved the source export's own column names,
-- including its typos/odd punctuation, specifically so a portal's raw CSV
-- export could be re-uploaded with zero relabeling. That reasoning was a
-- Google-Sheets-CSV-import convenience, not a data-modeling one — this
-- table uses clean snake_case columns; the IMPORT LAYER (application code,
-- not this schema) is what should keep the "match the real export headers"
-- flexibility, e.g. a per-source column-mapping config.
-- =============================================================================
CREATE TABLE portal_payment_reconciliation (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id                    uuid REFERENCES stores(id),
  marketplace_order_id           text,
  master_invoice_no                text,
  invoice_no                         text,
  invoice_amount_inr                   numeric(14,2),
  total_ord_amount_usd                   numeric(14,2),
  invoice_date                             date,
  payment_receive_refund_date                date,
  total_inr                                    numeric(14,2) NOT NULL DEFAULT 0,
  sales_tax_paid_by_buyer                        numeric(14,2) NOT NULL DEFAULT 0,
  processing_fee                                   numeric(14,2) NOT NULL DEFAULT 0,
  transaction_fee                                    numeric(14,2) NOT NULL DEFAULT 0,
  regulatory_operating_fee                             numeric(14,2) NOT NULL DEFAULT 0,
  tds                                                    numeric(14,2) NOT NULL DEFAULT 0,
  tcs                                                      numeric(14,2) NOT NULL DEFAULT 0,
  -- Total Exp. (INR) = SUM(6 fee columns); Remaining Amount (INR) = Total
  -- (INR) + Total Exp. (INR) — both verified against ~860 real order rows
  -- in the source before being trusted as live formulas; inlined here since
  -- remaining_amount_inr can't reference the total_exp_inr generated column.
  total_exp_inr                                              numeric(14,2) GENERATED ALWAYS AS (
                                                                sales_tax_paid_by_buyer + processing_fee + transaction_fee
                                                                + regulatory_operating_fee + tds + tcs
                                                              ) STORED,
  remaining_amount_inr                                         numeric(14,2) GENERATED ALWAYS AS (
                                                                total_inr + sales_tax_paid_by_buyer + processing_fee
                                                                + transaction_fee + regulatory_operating_fee + tds + tcs
                                                              ) STORED,
  -- Everything from here down (Opening Balance .. Closing Balance, the
  -- per-payout-batch section) is MANUAL/CSV-imported, not a formula — the
  -- source author tried a "Closing = Opening + Remaining + fees - Payout"
  -- hypothesis and it only matched ~80% of real rows (inconsistent with
  -- the rest of the real data, likely due to manual corrections mixed into
  -- the original), so it was deliberately left non-derived rather than
  -- risk a confidently-wrong number ~1 in 5 times. Same here.
  total_remaining_amt_date                                       date,
  total_remaining_amt                                              numeric(14,2),
  opening_balance                                                    numeric(14,2),
  listing_fees                                                         numeric(14,2),
  etsy_ads_fees                                                          numeric(14,2),
  offsite_ads_fees                                                         numeric(14,2),
  colorado_retail_delivery_fee_and_other                                     numeric(14,2),
  buyer_refunds                                                                numeric(14,2),
  etsy_subscription_plan_fees                                                    numeric(14,2),
  adjusted_invoice_no                                                              text,
  payout_from_portal                                                                 numeric(14,2),
  closing_balance                                                                      numeric(14,2),
  bank_match_sr_no                                                                       text,
  received_amt_in_bank_inr                                                                 numeric(14,2),
  received_amt_in_bank_date                                                                  date,
  bank_transaction_id                                                                          text,
  created_at                                                                                     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_portal_pmt_store ON portal_payment_reconciliation(store_id);


-- =============================================================================
-- SECTION 15 — STATEMENT-FAMILY CSV-IMPORT TABLES
-- Old sheets: Bank Statement, Etsy Ledger, eBay Transaction Report, eBay
-- Freight Invoice, eBay Shipment & Customs Report, eBay Prepaid Wallet
-- Ledger, eBay Tax Invoice Detail, Etsy Monthly Tax Invoice, eBay Financial
-- Summary Report. All are import targets for real portal/bank exports —
-- column names below are snake_cased but 1:1 with the source export
-- columns (see claude/statement-import-notes.md for the verification each
-- one went through). company_id is ADDED here (the old sheets had no such
-- column since only one PNB account / one eBay+Etsy seller account existed
-- at build time) — see SCHEMA_NOTES.md open question #10.
-- =============================================================================

CREATE TABLE bank_statement_lines (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  txn_no                text,
  txn_date                date,
  description               text,
  branch_name                 text,
  cheque_no                     text,
  dr_amount                       numeric(14,2),
  cr_amount                         numeric(14,2),
  balance                             numeric(14,2),
  kims_remarks                         text,    -- 2023/2024 export column name
  status                                 text,  -- 2025 export's renamed equivalent of KIMS Remarks
  created_at                               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_bank_stmt_company_date ON bank_statement_lines(company_id, txn_date);

CREATE TABLE etsy_ledger_lines (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  txn_date            date,
  type                  text,
  title                   text,
  info                      text,
  currency                    varchar(3),
  amount                        numeric(14,2),
  fees_and_taxes                  numeric(14,2),
  net                               numeric(14,2),
  tax_details                        text,
  -- 2026-08-13: "store par jab order aaya to kon kon si fee lagi vo uske
  -- store ke statement se milani padegi" — auto-extracted from Info (most
  -- row types) or Title (Sale/Refund rows, where Info is blank) so a
  -- store's per-order fees can be looked up by joining on
  -- orders.marketplace_order_no. Verified against a real Jan 2026 export —
  -- every row for a given order repeats "Order #<digits>" verbatim in one
  -- of these 2 columns, always this exact format. See
  -- db/2026-08-13-etsy-order-matching-and-invoice-fix.sql.
  order_number text GENERATED ALWAYS AS (
    COALESCE(substring(info from 'Order #(\d+)'), substring(title from 'Order #(\d+)'))
  ) STORED,
  created_at                           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_etsy_ledger_company_date ON etsy_ledger_lines(company_id, txn_date);
CREATE INDEX idx_etsy_ledger_order_number ON etsy_ledger_lines(order_number) WHERE order_number IS NOT NULL;

CREATE TABLE ebay_transaction_lines (
  id                             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                       uuid NOT NULL REFERENCES companies(id),
  transaction_creation_date          date,
  type                                  text,
  order_number                           text,
  legacy_order_id                          text,
  buyer_username                             text,
  buyer_name                                   text,
  ship_to_city                                   text,
  ship_to_province_region_state                    text,
  ship_to_zip                                        text,
  ship_to_country                                      text,
  net_amount                                             numeric(14,2),
  payout_currency                                          varchar(3),
  payout_date                                                date,
  payout_id                                                    text,
  payout_method                                                  text,
  payout_status                                                    text,
  reason_for_hold                                                    text,
  item_id                                                              text,
  transaction_id                                                         text,
  item_title                                                               text,
  custom_label                                                               text,
  quantity                                                                     integer,
  item_subtotal                                                                  numeric(14,2),
  shipping_and_handling                                                          numeric(14,2),
  seller_collected_tax                                                           numeric(14,2),
  ebay_collected_tax                                                             numeric(14,2),
  seller_specified_vat_rate                                                      numeric(8,4),   -- absent in 2 of the 3 real export variants; imports NULL for those
  final_value_fee_fixed                                                          numeric(14,2),
  final_value_fee_variable                                                       numeric(14,2),
  regulatory_operating_fee                                                       numeric(14,2),
  very_high_inad_fee                                                             numeric(14,2),   -- "Very high 'item not as described' fee"
  below_standard_performance_fee                                                 numeric(14,2),
  international_fee                                                              numeric(14,2),
  charity_donation                                                               numeric(14,2),
  deposit_processing_fee                                                         numeric(14,2),
  gross_transaction_amount                                                       numeric(14,2),
  transaction_currency                                                           varchar(3),
  exchange_rate                                                                  numeric(14,6),
  reference_id                                                                   text,
  description                                                                    text,
  created_at                                                                     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_ebay_txn_company_date ON ebay_transaction_lines(company_id, transaction_creation_date);
CREATE INDEX idx_ebay_txn_order_number ON ebay_transaction_lines(order_number);

CREATE TABLE ebay_freight_invoice_lines (
  id                              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                        uuid NOT NULL REFERENCES companies(id),
  awb_no                               text,
  ship_date                              date,
  ebay_invoice_date                        date,
  seller_id                                  text,
  logistic_service_provider                    text,
  service_type                                   text,
  ebay_item_no_or_dispute_id                       text,
  declared_weight                                    numeric(10,3),
  chargeable_weight                                    numeric(10,3),
  destination                                            text,
  freight_amount                                           numeric(14,2) NOT NULL DEFAULT 0,
  emergency_surcharge                                        numeric(14,2) NOT NULL DEFAULT 0,
  oda                                                          numeric(14,2) NOT NULL DEFAULT 0,
  opa                                                            numeric(14,2) NOT NULL DEFAULT 0,
  ip_surcharge                                                     numeric(14,2) NOT NULL DEFAULT 0,
  declared_value_insurance                                           numeric(14,2) NOT NULL DEFAULT 0,
  address_correction                                                   numeric(14,2) NOT NULL DEFAULT 0,
  oversize_piece                                                         numeric(14,2) NOT NULL DEFAULT 0,
  overweight_piece                                                         numeric(14,2) NOT NULL DEFAULT 0,
  additional_handling_charges                                                numeric(14,2) NOT NULL DEFAULT 0,
  restricted_destination_charges                                               numeric(14,2) NOT NULL DEFAULT 0,
  elevated_risk_charges                                                          numeric(14,2) NOT NULL DEFAULT 0,
  shipment_preparation                                                             numeric(14,2) NOT NULL DEFAULT 0,
  duty_enablement_fees                                                               numeric(14,2) NOT NULL DEFAULT 0,
  duty_charges                                                                         numeric(14,2) NOT NULL DEFAULT 0,
  other_destination_charges                                                              numeric(14,2) NOT NULL DEFAULT 0,
  others                                                                                   numeric(14,2) NOT NULL DEFAULT 0,
  billing_amount_usd                                                                         numeric(14,2),   -- no stated derivation in source (currency conversion) — manual
  credit_amount                                                                                numeric(14,2),
  credit_amount_usd                                                                              numeric(14,2),
  -- Both formulas below are literally named in the source header itself
  -- ("Total Other Charges (L+M+N+...+AA)", "Total Shipping Fees (K+AB)")
  -- and were verified against every real row of the source file — not a
  -- guess. Inlined per the generated-column-can't-reference-generated rule.
  total_other_charges numeric(14,2) GENERATED ALWAYS AS (
    emergency_surcharge + oda + opa + ip_surcharge + declared_value_insurance + address_correction
    + oversize_piece + overweight_piece + additional_handling_charges + restricted_destination_charges
    + elevated_risk_charges + shipment_preparation + duty_enablement_fees + duty_charges
    + other_destination_charges + others
  ) STORED,
  total_shipping_fees numeric(14,2) GENERATED ALWAYS AS (
    freight_amount + (
      emergency_surcharge + oda + opa + ip_surcharge + declared_value_insurance + address_correction
      + oversize_piece + overweight_piece + additional_handling_charges + restricted_destination_charges
      + elevated_risk_charges + shipment_preparation + duty_enablement_fees + duty_charges
      + other_destination_charges + others
    )
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_ebay_freight_awb ON ebay_freight_invoice_lines(awb_no);

-- Old sheet: eBay Shipment & Customs Report (daily_shipment_report) — 59
-- columns, entirely manual/CSV-import (nothing in the source states any of
-- these as a formula). Closely analogous to dispatch_invoices but kept
-- separate: it's eBay's own independently-generated record, not something
-- this business keys into Dispatch & Invoice.
CREATE TABLE ebay_shipment_customs_lines (
  id                              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                        uuid NOT NULL REFERENCES companies(id),
  tracking_no_awb                     text,
  paid_unpaid                           text,
  seller_id                               text,
  seller_name                               text,
  seller_company_name                         text,
  ebay_order_date                               date,
  order_id                                        text,
  ebay_item_no                                      text,
  buyer_name                                          text,
  buyer_id                                              text,
  buyer_tax_id                                            text,
  buyer_country                                             text,
  delivery_date                                               date,
  booking_date                                                  date,
  lsp_name                                                        text,
  lsp_service_type                                                  text,
  shipment_purpose                                                    text,
  scheduled_pickup_date                                                 date,
  actual_pickup_date                                                      date,
  shipping_invoice_no                                                       text,
  shipping_invoice_date                                                       date,
  quantity                                                                      integer,
  item_description                                                                text,
  hsn_code_export_country                                                           text,
  commodity_code_import_country                                                        text,
  meis                                                                                    text,
  gstin_no                                                                                  text,
  iec                                                                                         text,
  pan_no                                                                                         text,
  terms_of_trade_invoice                                                                          text,
  igst_bond_or_ut                                                                                     text,
  igst_amount                                                                                            numeric(14,2),
  ebay_fedex_account_no                                                                                    text,
  lsp_shipping_status                                                                                        text,
  currency_code                                                                                                varchar(3),
  invoice_value                                                                                                  numeric(14,2),
  declared_product_value                                                                                           numeric(14,2),
  declared_shipping_cost                                                                                             numeric(14,2),
  other_landing_cost                                                                                                   numeric(14,2),
  is_multiple_line_item_order                                                                                           boolean,
  other_charges                                                                                                          numeric(14,2),
  oda_charges                                                                                                              numeric(14,2),
  emergency_situation_surcharge                                                                                            numeric(14,2),
  est_duty                                                                                                                   numeric(14,2),
  est_duty_enablement_fees                                                                                                     numeric(14,2),
  commercial_clearance_charges                                                                                                   numeric(14,2),
  overweight_charges                                                                                                             numeric(14,2),
  oversize_charges                                                                                                                 numeric(14,2),
  elevated_risk_charges                                                                                                            numeric(14,2),
  restricted_destination_charges                                                                                                     numeric(14,2),
  additional_handling_charges                                                                                                          numeric(14,2),
  pod_charges                                                                                                                            numeric(14,2),
  ag_order                                                                                                                                 text,
  bucket                                                                                                                                     text,
  prepaid_postpaid                                                                                                                            text,
  country_of_manufacture                                                                                                                        text,
  shipment_selected_keyword                                                                                                                       text,
  cancellation_reason                                                                                                                              text,
  cancellation_remark                                                                                                                                text,
  created_at                                                                                                                                           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_ebay_shipment_awb ON ebay_shipment_customs_lines(tracking_no_awb);

-- 2026-08-13: NEW marketplace — "amazon" (user's own word, ground-up
-- build, ground truth was 2 real "Transactions" report exports: one for
-- amazon.co.uk (GBP), one for amazon.com (USD), same seller ARTS OF
-- JAIPUR / NYKO MART. Order-linked rows (Order Payment/Refund) carry
-- Amazon's own real order ID (format "XXX-XXXXXXX-XXXXXXX") in Order ID
-- — same "native column, no extraction needed" situation as eBay's Tax
-- Invoice Detail. Account-level rows (Service Fees for
-- Subscription/Cost of Advertising/etc., Unavailable balance, Paid to
-- Amazon | Seller repayment) correctly show "---" instead. A few Service
-- Fees rows carry a non-order reference in Order ID instead (a GUID for
-- "Voucher Participation Fee", an "FBA...” code for "FBA Inbound
-- Placement Service Fee") — verified these never collide with Amazon's
-- real dashed order-ID format, so no extra filtering is needed for order
-- matching to stay correct.
-- amazon_fees is signed the same way as Etsy/eBay's fee columns
-- (negative = charge, positive = credited back on a refund) — verified
-- against real Refund rows in both files.
-- currency is NOT parsed from the CSV (the "Total" column's own header
-- literally changes per marketplace — "Total (GBP)" vs "Total (USD)" —
-- so it can't be a single static column-header mapping); each currency's
-- CSV Upload template (see src/lib/statement-import/tables.ts) hardcodes
-- its own currency value + date format instead (see next paragraph). Only
-- GBP and USD are set up so far, since those are the only 2 real exports
-- supplied — a new marketplace/currency needs its own template entry
-- once a real export for it is supplied (not guessed ahead of time).
-- Date format is a REAL per-marketplace landmine: the UK export's Date
-- column is DD/MM/YYYY ("13/08/2026"), the US export's is M/D/YYYY
-- ("8/12/2026") — confirmed against each file's own stated date range in
-- its filename. Postgres' default DateStyle would misparse (or outright
-- reject) one of these if both were imported as plain "date" text, so the
-- importer converts each to ISO before insert based on which currency
-- template was used (see csv-upload/actions.ts's date_dmy/date_mdy
-- column types).
CREATE TABLE amazon_transactions (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                 uuid NOT NULL REFERENCES companies(id),
  txn_date                     date,
  transaction_status             text,
  transaction_type                 text,
  order_id                           text,   -- Amazon's own order ID, or "---"/a non-order reference for account-level rows — see comment above
  product_details                      text,
  total_product_charges                  numeric(14,2),
  total_promotional_rebates                numeric(14,2),
  amazon_fees                                numeric(14,2),
  other                                         numeric(14,2),
  total_amount                                   numeric(14,2),
  currency                                         varchar(3) NOT NULL,
  created_at                                         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_amazon_txn_company_date ON amazon_transactions(company_id, txn_date);
CREATE INDEX idx_amazon_txn_order_id ON amazon_transactions(order_id) WHERE order_id != '---';

CREATE TABLE ebay_wallet_ledger_lines (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                  uuid NOT NULL REFERENCES companies(id),
  awb_number_or_transaction_id  text,
  credit_debit_amount             numeric(14,2),
  operation                         text,
  transaction_mode                    text,
  wallet_opening_balance                 numeric(14,2),   -- given directly by the export, not derived — no formula added
  wallet_closing_balance                   numeric(14,2),
  txn_date                                   date,
  payment_method                               text,
  created_at                                     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ebay_tax_invoice_lines (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  txn_date              date,
  description             text,
  memo                      text,
  order_number                text,
  item_number                   text,
  fee_group                       text,
  fee_type                          text,
  currency                            varchar(3),
  net_amount                            numeric(14,2),
  igst_pct                                numeric(6,3),
  igst_amount                               numeric(14,2),
  total_amount                                numeric(14,2),
  charged_by_entity                             text,
  created_at                                      timestamptz NOT NULL DEFAULT now()
);

-- 2026-08-17 perf fix — was missing the (company_id, date) + order-number
-- index pair that etsy_ledger_lines/amazon_transactions already have; see
-- db/2026-08-17-ebay-indexes-and-order-status-rpc.sql.
CREATE INDEX idx_ebay_tax_company_date ON ebay_tax_invoice_lines(company_id, txn_date);
CREATE INDEX idx_ebay_tax_order_number ON ebay_tax_invoice_lines(order_number) WHERE order_number IS NOT NULL;

-- Old sheet: Etsy Monthly Tax Invoice — PDF-only statement, entered by hand
-- via the "Statement Entry" screen (not CSV-uploadable).
CREATE TABLE etsy_monthly_tax_invoices (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                    uuid NOT NULL REFERENCES companies(id),
  invoice_no                      text NOT NULL,
  invoice_date                      date,
  period_from                         date,
  period_to                             date,
  subscription_plan_fees                  numeric(14,2) NOT NULL DEFAULT 0,
  listing_fees_qty                          integer NOT NULL DEFAULT 0,
  listing_fees                                numeric(14,2) NOT NULL DEFAULT 0,
  -- 2026-08-13: a real Jan 2026 invoice showed a SECOND, flat "Listing
  -- Fees" line with no stated qty/unit price (distinct from the qty-based
  -- one above) — confirmed by the invoice's own Subtotal only reconciling
  -- once this is included. See db/2026-08-13-etsy-order-matching-and-
  -- invoice-fix.sql.
  listing_fees_other                          numeric(14,2) NOT NULL DEFAULT 0,
  transaction_fees                              numeric(14,2) NOT NULL DEFAULT 0,
  -- 2026-08-13: real Feb-Jul 2026 invoices showed 2 more real line-item
  -- shapes the Jan-only sample hadn't revealed yet — verified against all
  -- 7 months (Jan-Jul 2026) real PDFs, not guessed:
  --  1) a THIRD, distinct "Renew Fees" line (qty x $0.20), separate from
  --     "Renew Expired Fees"/"Renew Sold Fees" below — seen in the real
  --     March 2026 invoice (qty 1, INR19).
  --  2) "Renew Expired Fees" and "Renew Sold Fees" can EACH also carry a
  --     second, flat "--"-priced line (same shape as listing_fees_other
  --     above) alongside their qty-based line — seen in Mar/Apr/May/Jun.
  -- Mirrors listing_fees/listing_fees_other's qty+flat pattern so the
  -- Statement Entry form can be filled in exactly line-by-line off the
  -- real PDF without the user having to hand-sum two rows themselves.
  renew_fees_qty                                  integer NOT NULL DEFAULT 0,
  renew_fees                                        numeric(14,2) NOT NULL DEFAULT 0,
  renew_expired_fees_qty                          integer NOT NULL DEFAULT 0,
  renew_expired_fees                                numeric(14,2) NOT NULL DEFAULT 0,
  renew_expired_fees_other                            numeric(14,2) NOT NULL DEFAULT 0,
  renew_sold_fees_qty                                 integer NOT NULL DEFAULT 0,
  renew_sold_fees                                       numeric(14,2) NOT NULL DEFAULT 0,
  renew_sold_fees_other                                   numeric(14,2) NOT NULL DEFAULT 0,
  -- 2026-09-19: a real invoice carries a separate one-time "Account
  -- Opening Fee" line; the Statement Entry form has always collected it
  -- (src/app/dashboard/statements/statement-entry-forms.tsx) and the
  -- insert action always sent it — but the column itself was never folded
  -- into schema.sql, so every Etsy statement insert failed with
  -- "column account_opening_fee does not exist". Folded back here and
  -- added to all three generated-column formulas below.
  account_opening_fee                                        numeric(14,2) NOT NULL DEFAULT 0,
  etsy_ads_fees                                           numeric(14,2) NOT NULL DEFAULT 0,
  processing_fees                                           numeric(14,2) NOT NULL DEFAULT 0,
  offsite_ads_fees                                            numeric(14,2) NOT NULL DEFAULT 0,
  regulatory_operating_fees                                     numeric(14,2) NOT NULL DEFAULT 0,
  promotional_discount                                            numeric(14,2) NOT NULL DEFAULT 0,
  gst_pct                                                           numeric(6,4) NOT NULL DEFAULT 0,
  total_eur                                                           numeric(14,2),
  -- Subtotal = sum of every real fee column above minus the promotional
  -- discount; GST Amount = Subtotal * GST %; Total = Subtotal + GST
  -- Amount. All 3 inlined (can't chain generated columns). Verified
  -- 2026-08-13 against ALL 7 real Jan-Jul 2026 invoices (not just Jan) by
  -- re-summing every printed line item in Python and comparing to each
  -- invoice's own printed Subtotal: residuals were +2/-1/-3/0/+3/-1/-1
  -- rupees respectively — always a couple of rupees either direction,
  -- never growing. This is the SAME disclosed rounding artifact the
  -- original 2026-08-01 build already flagged (Etsy rounds each line to
  -- the nearest rupee before printing, so summing the already-rounded
  -- lines doesn't perfectly equal the PDF's own separately-rounded
  -- Subtotal) — not a formula defect. If a future invoice shows a gap
  -- much bigger than a few rupees, that's worth re-examining.
  subtotal_inr numeric(14,2) GENERATED ALWAYS AS (
    subscription_plan_fees + listing_fees + listing_fees_other + transaction_fees
    + renew_fees + renew_expired_fees + renew_expired_fees_other + renew_sold_fees + renew_sold_fees_other
    + etsy_ads_fees + processing_fees + offsite_ads_fees + regulatory_operating_fees + account_opening_fee - promotional_discount
  ) STORED,
  gst_amount_inr numeric(14,2) GENERATED ALWAYS AS (
    (subscription_plan_fees + listing_fees + listing_fees_other + transaction_fees
     + renew_fees + renew_expired_fees + renew_expired_fees_other + renew_sold_fees + renew_sold_fees_other
     + etsy_ads_fees + processing_fees + offsite_ads_fees + regulatory_operating_fees + account_opening_fee - promotional_discount)
    * gst_pct
  ) STORED,
  total_inr numeric(14,2) GENERATED ALWAYS AS (
    (subscription_plan_fees + listing_fees + listing_fees_other + transaction_fees
     + renew_fees + renew_expired_fees + renew_expired_fees_other + renew_sold_fees + renew_sold_fees_other
     + etsy_ads_fees + processing_fees + offsite_ads_fees + regulatory_operating_fees + account_opening_fee - promotional_discount)
    * (1 + gst_pct)
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, invoice_no)
);

-- Old sheet: eBay Financial Summary Report — PDF-only, hand-entered. The
-- roll-up columns (Refunds Net, Fees Txn Net, Fees Subtotal Net, Expenses
-- Total Net, Net Transfers Net, Adjustments Net, and the sanity-check "Net
-- Cash Movement") chain 3-4 levels deep — rather than fight Postgres'
-- can't-reference-a-generated-column rule with deeply inlined expressions,
-- these are a VIEW instead (ebay_financial_summary_computed_view below),
-- matching the source's own description of the last one as "this system's
-- own derived roll-up ... a sanity-check figure only", i.e. reporting, not
-- a fact to store.
CREATE TABLE ebay_financial_summary (
  id                            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                      uuid NOT NULL REFERENCES companies(id),
  period_from                       date NOT NULL,
  period_to                           date NOT NULL,
  generated_date                        date,
  orders_credits                          numeric(14,2) NOT NULL DEFAULT 0,
  orders_net                                numeric(14,2) NOT NULL DEFAULT 0,
  refunds_gross_refunds                       numeric(14,2) NOT NULL DEFAULT 0,
  refunds_gross_claims                          numeric(14,2) NOT NULL DEFAULT 0,
  refunds_gross_payment_disputes                  numeric(14,2) NOT NULL DEFAULT 0,
  fees_insertion_fees                               numeric(14,2) NOT NULL DEFAULT 0,
  fees_promoted_listings_fees                         numeric(14,2) NOT NULL DEFAULT 0,
  fees_other_fees                                       numeric(14,2) NOT NULL DEFAULT 0,
  fees_transaction_fees_debit                             numeric(14,2) NOT NULL DEFAULT 0,
  fees_transaction_fees_credit                              numeric(14,2) NOT NULL DEFAULT 0,
  fees_advanced_listing_upgrade_fees                          numeric(14,2) NOT NULL DEFAULT 0,
  expenses_shipping_labels                                       numeric(14,2) NOT NULL DEFAULT 0,
  expenses_donations                                               numeric(14,2) NOT NULL DEFAULT 0,
  net_transfers_charges                                              numeric(14,2) NOT NULL DEFAULT 0,
  net_transfers_payouts                                                numeric(14,2) NOT NULL DEFAULT 0,
  adjustments_debit                                                      numeric(14,2) NOT NULL DEFAULT 0,
  adjustments_credit                                                       numeric(14,2) NOT NULL DEFAULT 0,
  created_at                                                                 timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, period_from, period_to)
);

CREATE VIEW ebay_financial_summary_computed_view AS
SELECT
  s.*,
  (refunds_gross_refunds + refunds_gross_claims + refunds_gross_payment_disputes)                 AS refunds_net,
  (fees_transaction_fees_debit + fees_transaction_fees_credit)                                      AS fees_transaction_fees_net,
  (fees_insertion_fees + fees_promoted_listings_fees + fees_other_fees
    + (fees_transaction_fees_debit + fees_transaction_fees_credit) + fees_advanced_listing_upgrade_fees) AS expenses_fees_subtotal_net,
  ((fees_insertion_fees + fees_promoted_listings_fees + fees_other_fees
    + (fees_transaction_fees_debit + fees_transaction_fees_credit) + fees_advanced_listing_upgrade_fees)
   + expenses_shipping_labels + expenses_donations)                                                  AS expenses_total_net,
  (net_transfers_charges + net_transfers_payouts)                                                    AS net_transfers_net,
  (adjustments_debit + adjustments_credit)                                                           AS adjustments_net,
  ( orders_net
    + (refunds_gross_refunds + refunds_gross_claims + refunds_gross_payment_disputes)
    + ((fees_insertion_fees + fees_promoted_listings_fees + fees_other_fees
        + (fees_transaction_fees_debit + fees_transaction_fees_credit) + fees_advanced_listing_upgrade_fees)
       + expenses_shipping_labels + expenses_donations)
    + (net_transfers_charges + net_transfers_payouts)
    + (adjustments_debit + adjustments_credit)
  )                                                                                                   AS net_cash_movement_check
FROM ebay_financial_summary s;

-- 2026-08-13: "eBay Financial statement" — a DIFFERENT, simpler PDF report
-- from ebay_financial_summary above (real eBay Commerce Inc. filename
-- "Financial_StatementXxx0126.pdf", vs. the older/richer "Financial
-- Summary Report" the table above was built from). This one is a monthly
-- running-balance statement: opening funds carries forward as next
-- month's opening funds (verified: Jan's Closing 0.00 = Feb's Opening
-- 0.00; Apr's Closing 153.43 = May's Opening 153.43, etc., across 8 real
-- consecutive real monthly PDFs, Dec 2025-Jul 2026).
-- closing_funds_computed's formula (straight signed sum of every field —
-- each already carries the sign printed on the PDF, e.g. "Other fees"
-- and "Payouts" are usually negative) was verified against 4 of the 8
-- real months (Jan/Apr/Jul/Aug-generated) and reproduced the PDF's own
-- printed Closing funds EXACTLY (not just close) every time — a much
-- tighter reconciliation than Etsy's per-line-rounding case, since this
-- report shows only 2-decimal USD figures with no intermediate rounding
-- step. closing_funds_stated is still hand-typed from the PDF (not
-- dropped) so a real data-entry mistake shows up as a mismatch against
-- the generated column, same audit pattern as this file's other
-- computed-vs-stated columns.
CREATE TABLE ebay_monthly_financial_statement (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                  uuid NOT NULL REFERENCES companies(id),
  statement_number              text,   -- the PDF's own GUID-style "Statement number"
  period_from                     date NOT NULL,
  period_to                         date NOT NULL,
  generated_date                      date,
  opening_funds                         numeric(14,2) NOT NULL DEFAULT 0,
  orders_total_minus_fees                 numeric(14,2) NOT NULL DEFAULT 0,
  claims                                    numeric(14,2) NOT NULL DEFAULT 0,
  refunds                                     numeric(14,2) NOT NULL DEFAULT 0,
  payment_disputes                              numeric(14,2) NOT NULL DEFAULT 0,
  shipping_labels                                 numeric(14,2) NOT NULL DEFAULT 0,
  other_fees                                        numeric(14,2) NOT NULL DEFAULT 0,
  adjustment                                          numeric(14,2) NOT NULL DEFAULT 0,
  purchases                                             numeric(14,2) NOT NULL DEFAULT 0,
  charges                                                 numeric(14,2) NOT NULL DEFAULT 0,
  payouts                                                   numeric(14,2) NOT NULL DEFAULT 0,
  closing_funds_stated                                        numeric(14,2) NOT NULL DEFAULT 0,
  closing_funds_computed numeric(14,2) GENERATED ALWAYS AS (
    opening_funds + orders_total_minus_fees + claims + refunds + payment_disputes
    + shipping_labels + other_fees + adjustment + purchases + charges + payouts
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, period_from, period_to)
);


-- =============================================================================
-- SECTION 16 — HR: ATTENDANCE, HR LETTERS
-- =============================================================================

-- ============================================================================
-- SECTION 16a-1 (2026-09-11, folded back 2026-09-19) — LEAVE TYPES + BALANCE
-- ADJUSTMENTS. Moved ABOVE attendance/leave_requests, which both reference
-- leave_types(id) — a fresh apply failed on those references before.
-- ============================================================================

CREATE TABLE leave_types (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  name                  text NOT NULL,
  code                  text,
  paid                  boolean NOT NULL DEFAULT true,
  annual_accrual_days   numeric(5,1) NOT NULL DEFAULT 0,
  accrual_frequency     text NOT NULL DEFAULT 'Monthly' CHECK (accrual_frequency IN ('Monthly', 'Upfront')),
  carry_forward_cap     numeric(5,1),
  active                boolean NOT NULL DEFAULT true,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
COMMENT ON TABLE leave_types IS
  'Real leave categories, admin-configurable per company from /dashboard/leave/admin. A company with zero rows '
  'here keeps the original single-pool leave behavior (employee_salary.allowed_leaves_per_month) unchanged.';

-- 2026-10-19 — WHO may approve leave. "jaruri nahi hai ki leave MD
-- approve kare ... jisko leave approval ke liye assign kiya jaye uska naam
-- aaye selection option aaye": instead of the workflow being hard-wired to
-- MD/Admin (users 40 & 41, who hold leave_admin), an admin can designate
-- any active employee as a leave approver. That person then appears by name
-- in the employee's own Apply-for-Leave dropdown, the application is
-- stamped with who it went to, and they can approve/reject it without
-- holding leave_admin at all. Deliberately its OWN table rather than an
-- employees.is_leave_approver flag: one row per approver keeps an audit
-- trail (who assigned them, when) and lets an approver be added/removed
-- without touching the employee master.
CREATE TABLE leave_approver_assignments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  employee_id       uuid NOT NULL REFERENCES employees(id),
  assigned_by_employee_id uuid REFERENCES employees(id),
  assigned_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, employee_id)
);
CREATE INDEX idx_leave_approver_assignments_company ON leave_approver_assignments(company_id);
ALTER TABLE leave_approver_assignments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS allow_authenticated_all ON leave_approver_assignments;
CREATE POLICY allow_authenticated_all ON leave_approver_assignments FOR ALL TO authenticated USING (true) WITH CHECK (true);
COMMENT ON TABLE leave_approver_assignments IS
  'Designated leave approvers, one row per approver per company. An employee named here can approve/reject any '
  'Pending leave request of this company without holding the leave_admin capability, and is offered by name on the '
  'Apply-for-Leve form. MD/Admin (leave_admin) can always approve as before — being listed here is additive, not a replacement.';

CREATE TABLE leave_balance_adjustments (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id             uuid NOT NULL REFERENCES employees(id),
  leave_type_id           uuid NOT NULL REFERENCES leave_types(id),
  leave_year              int NOT NULL,
  adjustment_days         numeric(5,1) NOT NULL,
  reason                  text,
  entered_by_employee_id  uuid REFERENCES employees(id),
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_leave_balance_adjustments_employee ON leave_balance_adjustments(employee_id, leave_type_id, leave_year);
COMMENT ON TABLE leave_balance_adjustments IS
  'Ledger of manual balance corrections (opening/carry-forward balances, one-off grants, mistakes fixed). The '
  'live balance for (employee, leave_type, leave_year) is: SUM(adjustment_days here) + accrued-to-date (computed '
  'live from leave_types.annual_accrual_days/accrual_frequency, see src/lib/attendance/leave-balance.ts) minus '
  'approved Leave days of that type this year (counted from attendance, not stored anywhere separately).';

-- Old sheet: Attendance — one row per person per day, from either the web
-- app's own Punch In/Punch Out (a backup for the physical biometric device)
-- or an imported TeamOffice monthly report. WORK HOURS is genuinely
-- same-row derivable from punch_in/punch_out -> generated column (the old
-- sheet computed it once in punchOut() and stored it; here it's always
-- live and can never be stale/wrong relative to the two timestamps).
CREATE TABLE attendance (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id             uuid NOT NULL REFERENCES employees(id),
  company_id                uuid NOT NULL REFERENCES companies(id),
  store_id                    uuid REFERENCES stores(id),
  attendance_date               date NOT NULL,
  punch_in                        timestamptz,
  punch_out                         timestamptz,
  work_hours                          numeric(6,2) GENERATED ALWAYS AS (
                                         CASE WHEN punch_in IS NOT NULL AND punch_out IS NOT NULL
                                              THEN round(EXTRACT(EPOCH FROM (punch_out - punch_in))::numeric / 3600, 2)
                                         END
                                       ) STORED,
  status                                 attendance_status,
  source                                   attendance_source NOT NULL,
  device_status                              attendance_status,     -- filled once a TeamOffice import lands for this person+date
  device_punch_in                              time,
  device_punch_out                               time,
  match_flag                                       text,          -- '✅ Match' / '⚠️ Mismatch: ...' / '— (single source)'
  remark                                             text,
  entered_by_employee_id                               uuid REFERENCES employees(id),
  entered_on                                             timestamptz NOT NULL DEFAULT now(),
  -- 2026-09-11 (Payroll Phase 2) — see db/2026-09-11-leave-types-and-balances.sql.
  leave_type_id                                          uuid REFERENCES leave_types(id),
  leave_unpaid                                           boolean NOT NULL DEFAULT false,
  UNIQUE (employee_id, attendance_date)
);
CREATE INDEX idx_attendance_company_date ON attendance(company_id, attendance_date);

-- =============================================================================
-- SECTION 16-c (2026-09-11, Payroll Phase 3) — Onboarding Checklist +
-- Employee Documents. See db/2026-09-11-core-hr-onboarding-orgchart-
-- documents.sql for the full migration. Gated the same as the rest of
-- /dashboard/admin/employees — requireCapability("employee_admin"), no new
-- capability added. employees.reports_to_employee_id (org chart) is
-- declared on the employees table itself, above.
-- =============================================================================
CREATE TABLE onboarding_checklist_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  title       text NOT NULL,
  sort_order  int NOT NULL DEFAULT 0,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, title)
);
COMMENT ON TABLE onboarding_checklist_items IS
  'Per-company onboarding checklist TEMPLATE — admin-configurable. See employee_onboarding_progress for '
  'who has actually completed which step.';

CREATE TABLE employee_onboarding_progress (
  employee_id             uuid NOT NULL REFERENCES employees(id),
  checklist_item_id       uuid NOT NULL REFERENCES onboarding_checklist_items(id),
  completed_at            timestamptz,
  completed_by_employee_id uuid REFERENCES employees(id),
  notes                   text,
  PRIMARY KEY (employee_id, checklist_item_id)
);
COMMENT ON TABLE employee_onboarding_progress IS
  'One row per (employee, checklist item) once first touched. No row = not yet done, same "absence '
  'derives the default" convention attendance itself uses.';

CREATE TABLE employee_documents (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id             uuid NOT NULL REFERENCES employees(id),
  company_id              uuid NOT NULL REFERENCES companies(id),
  doc_type                text NOT NULL,
  file_name               text NOT NULL,
  storage_path            text NOT NULL,
  mime_type               text,
  file_size               bigint,
  notes                   text,
  uploaded_by_employee_id uuid REFERENCES employees(id),
  uploaded_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_employee_documents_employee ON employee_documents(employee_id, uploaded_at DESC);
COMMENT ON TABLE employee_documents IS
  'ID proofs, certificates, signed letters, etc. Files live in the PRIVATE "employee-documents" Storage '
  'bucket — served only through /api/employee-document/[id], never a public/signed URL.';

-- =============================================================================
-- SECTION 16-d (2026-09-11, Payroll Phase 4 — final phase) — Full & Final
-- (FnF) Settlement. See db/2026-09-11-fnf-settlement.sql for the full
-- migration and src/lib/attendance/settlement.ts for the reference math
-- (notice shortfall, gratuity estimate). Deliberately NOT fully automated —
-- every actual rupee is a line item the admin adds, see
-- employee_settlement_line_items' own comment.
-- =============================================================================
CREATE TABLE employee_settlements (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id                 uuid NOT NULL REFERENCES employees(id),
  company_id                  uuid NOT NULL REFERENCES companies(id),
  separation_type             text NOT NULL CHECK (separation_type IN ('Resignation', 'Termination')),
  resignation_date            date NOT NULL,
  last_working_day            date NOT NULL,
  reason                      text,
  notice_period_required_days int NOT NULL DEFAULT 0,
  notice_period_served_days   int NOT NULL DEFAULT 0,
  status                      text NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Finalized', 'Paid')),
  initiated_by_employee_id    uuid REFERENCES employees(id),
  initiated_at                timestamptz NOT NULL DEFAULT now(),
  finalized_by_employee_id    uuid REFERENCES employees(id),
  finalized_at                timestamptz,
  payment_date                date,
  paid_by_employee_id         uuid REFERENCES employees(id),
  remark                      text,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  CHECK (last_working_day >= resignation_date)
);
CREATE INDEX idx_employee_settlements_employee ON employee_settlements(employee_id, created_at DESC);
CREATE INDEX idx_employee_settlements_company_status ON employee_settlements(company_id, status);
CREATE UNIQUE INDEX idx_employee_settlements_one_active ON employee_settlements(employee_id) WHERE status != 'Paid';
COMMENT ON TABLE employee_settlements IS
  'One Full & Final settlement per resignation/termination. The actual rupee amounts live entirely in '
  'employee_settlement_line_items below — this row is the case/status wrapper, never a computed total.';

CREATE TABLE employee_settlement_line_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id  uuid NOT NULL REFERENCES employee_settlements(id),
  kind           text NOT NULL CHECK (kind IN ('Addition', 'Deduction')),
  category       text NOT NULL,
  description    text,
  amount         numeric(12,2) NOT NULL CHECK (amount > 0),
  added_by_employee_id uuid REFERENCES employees(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_employee_settlement_line_items_settlement ON employee_settlement_line_items(settlement_id);
COMMENT ON TABLE employee_settlement_line_items IS
  'Every rupee on a settlement is an explicit line item the admin added. Net settlement = SUM(Addition) − '
  'SUM(Deduction), always computed live, never stored on employee_settlements. Only editable while the '
  'parent settlement is status=''Draft'' — enforced in the server action, not the DB.';

-- Old sheet: Letter Log — audit trail of every HR letter generated (the
-- letter document itself is rendered client-side from a template, never
-- stored here). ref_no auto-assigned same as the other document tables,
-- but WITHOUT the FY reset (matches getNextLetterRefNo_()'s composite
-- counter key company+letterType, no year component).
CREATE TABLE hr_letters (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  for_company_id              uuid NOT NULL REFERENCES companies(id),
  for_employee_id                uuid REFERENCES employees(id),
  for_employee_name_snapshot       text NOT NULL,   -- kept even if for_employee_id later becomes inactive/deleted
  for_employee_code_snapshot         text,
  letter_type                          letter_type NOT NULL,
  ref_no                                 text UNIQUE,   -- auto-assigned, format "PO/JL/0001" (company ref_prefix / letter-type code / seq, no FY)
  letter_date                              date NOT NULL DEFAULT CURRENT_DATE,
  remark                                     text,
  generated_by_employee_id                     uuid NOT NULL REFERENCES employees(id),
  generated_on                                   timestamptz NOT NULL DEFAULT now(),

  -- 2026-08-27 (folded 2026-09-19): full record of every issued letter
  -- (template identity + rendered body + who/what signed it) so the letter
  -- log can re-render/audit any issued letter.
  template_slug             text,
  employee_address          text,
  signatory_name            text,
  signatory_designation     text,
  subject_line              text,
  field_values              jsonb NOT NULL DEFAULT '{}'::jsonb,
  body_text                 text NOT NULL DEFAULT ''
);
CREATE INDEX idx_hr_letters_company ON hr_letters(for_company_id);

CREATE OR REPLACE FUNCTION trg_hr_letters_ref_no() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_prefix text;
  v_code   text;
  v_num    int;
  v_type_code_map jsonb := '{
    "Joining Letter":"JL", "Offer Letter":"OL", "Promotion Letter":"PL", "Increment Letter":"IL",
    "Experience Letter":"EL", "Relieving Letter":"RL", "Warning Letter":"WL", "Salary Slip":"SS",
    "Termination Letter":"TL", "Custom / Other Letter":"GL"
  }';
BEGIN
  SELECT ref_prefix INTO v_prefix FROM companies WHERE id = NEW.for_company_id;
  v_code := v_type_code_map ->> NEW.letter_type::text;
  v_num := reserve_next_number(NEW.for_company_id, 'LETTER_' || v_code, false);
  NEW.ref_no := v_prefix || '/' || v_code || '/' || lpad(v_num::text, 4, '0');
  RETURN NEW;
END; $$;
CREATE TRIGGER hr_letters_before_insert BEFORE INSERT ON hr_letters
  FOR EACH ROW WHEN (NEW.ref_no IS NULL) EXECUTE FUNCTION trg_hr_letters_ref_no();

-- 2026-08-11: Holiday calendar — specific calendar dates. NULL company_id
-- = applies to every company (a national holiday); a company_id set = that
-- one company only. Did not exist in the old system at all — genuinely
-- new. See companies.weekly_off_days above for the separate recurring
-- weekly-off pattern.
CREATE TABLE holidays (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid REFERENCES companies(id),   -- NULL = all companies
  holiday_date            date NOT NULL,
  name                    text NOT NULL,
  created_by_employee_id  uuid REFERENCES employees(id),
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_holidays_date ON holidays(holiday_date);

-- 2026-08-11: monthly salary per employee — versioned by effective_from so
-- a raise doesn't rewrite payroll history for earlier months (the payroll
-- report on /dashboard/salary always looks up the row effective as of the
-- month being calculated). Absent-day deduction convention: per-day rate =
-- monthly_salary / days in that calendar month; days absent beyond
-- allowed_leaves_per_month are deducted at that per-day rate — a
-- common/standard Indian payroll convention, NOT a verified copy of this
-- company's actual written policy (flagged in the UI too).
CREATE TABLE employee_salary (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id               uuid NOT NULL REFERENCES employees(id),
  monthly_salary            numeric(12,2) NOT NULL,
  allowed_leaves_per_month  numeric(4,1) NOT NULL DEFAULT 1,
  effective_from            date NOT NULL,
  entered_by_employee_id    uuid REFERENCES employees(id),
  created_at                timestamptz NOT NULL DEFAULT now(),

  -- 2026-09-11: Payroll Phase 1 — OPTIONAL CTC structure, alongside the
  -- flat monthly_salary above (see db/2026-09-11-payroll-ctc-structure-and-
  -- statutory-fields.sql + src/lib/attendance/statutory.ts). ctc_annual
  -- NULL = flat-salary mode, original 2026-08-11 behavior, completely
  -- unchanged. ctc_annual set = CTC mode — the Salary form auto-computes
  -- Basic/HRA/Special Allowance and saves the resulting Gross Monthly INTO
  -- monthly_salary above, so the existing attendance-deduction pipeline
  -- keeps working unchanged; these extra columns are what let
  -- submitSalaryPayment() also work out Employee/Employer PF, ESI, and
  -- Professional Tax at payment time. Rates default to current PUBLISHED
  -- figures, editable per employee — NOT verified against this company's
  -- real PF/ESI registration, confirm with a CA before relying on this for
  -- a real filing.
  ctc_annual              numeric(14,2),
  basic_percent_of_ctc    numeric(5,2)  NOT NULL DEFAULT 50,
  hra_percent_of_basic    numeric(5,2)  NOT NULL DEFAULT 50,
  employer_pf_percent     numeric(5,2)  NOT NULL DEFAULT 12,
  employee_pf_percent     numeric(5,2)  NOT NULL DEFAULT 12,
  pf_wage_ceiling         numeric(12,2) NOT NULL DEFAULT 15000,
  esi_applicable          boolean       NOT NULL DEFAULT false,
  esi_employee_percent    numeric(5,2)  NOT NULL DEFAULT 0.75,
  esi_employer_percent    numeric(5,2)  NOT NULL DEFAULT 3.25,
  professional_tax_amount numeric(10,2) NOT NULL DEFAULT 0,
  pt_state                text
);
CREATE INDEX idx_employee_salary_employee ON employee_salary(employee_id, effective_from DESC);

-- =============================================================================
-- 2026-08-12 (round 7): Employee Advance + Salary Payment — "sellery
-- advance vala bhi sahi se kaam nahi kar raha, sellery decide karne ka
-- option, agar kisi ne advance liya hai to HR section se connect hokar
-- yaha reflact hona chahiye" + "jitni sellery debit hoyegi account se to
-- uska bhi konse section me jayegi finance ke". Two distinct events that
-- were both previously untracked: employee_salary above is only the
-- fixed MONTHLY RATE (versioned), and the old /dashboard/salary payroll
-- table only ever computed a live PREVIEW from attendance — nothing
-- durable was ever written when salary was actually paid, and no
-- Advance/loan concept existed anywhere.
-- =============================================================================

-- A real loan/advance ledger, not just a free-text note. employee_id is
-- the connection point the Employees (HR) admin screen reads to show
-- "Outstanding Advance: ₹X" per person, that Salary Payment below reads
-- to offer "deduct from this month's salary", AND what auto-inserts into
-- bill_pass_register so Finance sees it the moment it's given.
CREATE TABLE employee_advances (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id           uuid NOT NULL REFERENCES employees(id),
  company_id            uuid NOT NULL REFERENCES companies(id),
  amount                numeric(14,2) NOT NULL,
  date_given            date NOT NULL,
  reason                text,
  given_by_employee_id  uuid REFERENCES employees(id),
  -- Running total of how much of this advance has been recovered so far
  -- (via one or more salary_payments.advance_deduction_amount rows) — a
  -- plain column, not a live cross-table SUM, because it needs updating
  -- transactionally alongside each salary payment that recovers part of it.
  recovered_amount      numeric(14,2) NOT NULL DEFAULT 0,
  outstanding_amount    numeric(14,2) GENERATED ALWAYS AS (amount - recovered_amount) STORED,
  -- 2026-08-12 (round 9): optional recovery schedule — "10000 advance,
  -- 10 mahine me recover karna hai to har mahine 1000 kate jaye". NULL =
  -- no schedule, fully manual amount typed each month (the original
  -- behavior). monthly_installment is GENERATED so it can never drift
  -- from amount/recovery_months.
  recovery_months       int CHECK (recovery_months IS NULL OR recovery_months > 0),
  monthly_installment   numeric(14,2) GENERATED ALWAYS AS (
                           CASE WHEN recovery_months IS NOT NULL AND recovery_months > 0
                             THEN ROUND(amount / recovery_months, 2)
                             ELSE NULL
                           END
                         ) STORED,
  remark                text,
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_employee_advances_employee ON employee_advances(employee_id);
CREATE INDEX idx_employee_advances_company  ON employee_advances(company_id);
COMMENT ON TABLE employee_advances IS
  'Real advance/loan tracking — was previously just the salary_admin capability''s description ("not yet '
  'built in the source system"). Deliberately per-advance (not one running per-employee balance) so each '
  'advance keeps its own date/reason/recovery history.';

-- The ACTUAL "salary was paid" record. UNIQUE(employee_id, pay_month)
-- mirrors the same one-per-period idempotency guard used elsewhere in
-- this codebase (daily_work_logs' carry-over unique index, tasks' submit
-- guards) — can't accidentally pay the same employee twice for one month.
CREATE TABLE salary_payments (
  id                           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id                  uuid NOT NULL REFERENCES employees(id),
  company_id                   uuid NOT NULL REFERENCES companies(id),
  pay_month                    date NOT NULL,   -- always the 1st of the month, e.g. 2026-08-01
  gross_salary                 numeric(14,2) NOT NULL,
  attendance_deduction_amount  numeric(14,2) NOT NULL DEFAULT 0,
  -- How much of this payment was withheld to recover an outstanding
  -- employee_advances balance — captured here (not just on the advance
  -- row) so a single salary payment's own breakdown is self-contained.
  advance_deduction_amount     numeric(14,2) NOT NULL DEFAULT 0,
  advance_id                   uuid REFERENCES employee_advances(id),

  -- 2026-09-11: Payroll Phase 1 — statutory amounts SNAPSHOTTED at the
  -- moment of payment (see db/2026-09-11-payroll-ctc-structure-and-
  -- statutory-fields.sql), same "the payment record is the immutable
  -- source of truth" philosophy as gross_salary/attendance_deduction_
  -- amount above. basic/hra/special_allowance are null for a flat-salary
  -- (non-CTC) payment — the payslip then shows one plain "Gross Salary"
  -- line instead of a component breakdown.
  basic_amount                 numeric(14,2),
  hra_amount                   numeric(14,2),
  special_allowance_amount     numeric(14,2),
  employee_pf_amount           numeric(14,2) NOT NULL DEFAULT 0,
  employer_pf_amount           numeric(14,2) NOT NULL DEFAULT 0,   -- employer cost, informational only — never subtracted from net_paid_amount
  employee_esi_amount          numeric(14,2) NOT NULL DEFAULT 0,
  employer_esi_amount          numeric(14,2) NOT NULL DEFAULT 0,   -- employer cost, informational only — never subtracted from net_paid_amount
  professional_tax_amount      numeric(14,2) NOT NULL DEFAULT 0,

  -- GREATEST(0, ...) floor: a defensive guarantee this never goes
  -- negative, even though nothing upstream should ever produce a
  -- deduction total larger than gross_salary in practice.
  net_paid_amount               numeric(14,2) GENERATED ALWAYS AS (GREATEST(0, gross_salary - attendance_deduction_amount - advance_deduction_amount - employee_pf_amount - employee_esi_amount - professional_tax_amount)) STORED,
  payment_date                  date NOT NULL,
  paid_by_employee_id           uuid REFERENCES employees(id),
  remark                        text,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (employee_id, pay_month)
);
CREATE INDEX idx_salary_payments_employee     ON salary_payments(employee_id);
CREATE INDEX idx_salary_payments_company_month ON salary_payments(company_id, pay_month);
COMMENT ON TABLE salary_payments IS
  'The actual "salary was paid" event — distinct from employee_salary above (the fixed MONTHLY RATE, '
  'versioned by effective_from) and from the payroll preview computeDeduction() renders live. One row per '
  'employee per pay_month once really paid — each insert also auto-inserts a mirror row into '
  'bill_pass_register (source=''salary_payment'') so it shows up in the same Finance ledger as every other bill.';

-- Atomic advance recovery (single-statement UPDATE, race-safe — see
-- db/2026-08-12-finance-salary-advance.sql for the full reasoning).
CREATE OR REPLACE FUNCTION recover_employee_advance(p_advance_id uuid, p_amount numeric)
RETURNS numeric AS $$
  UPDATE employee_advances
  SET recovered_amount = recovered_amount + p_amount
  WHERE id = p_advance_id
  RETURNING recovered_amount;
$$ LANGUAGE sql;

-- 2026-08-11: Daily Work Report — direct equivalent of the standalone
-- "NYKO MART Work & Performance" Apps Script tool's DailyLogs sheet (given
-- as a reference this round), rebuilt against Postgres. One row per work
-- item logged for a given day. Auto-saved from the UI as the employee
-- types (debounced, see attendance/daily-report-form.tsx) rather than one
-- "submit the whole day" button — updated_at is what the browser compares
-- its own localStorage draft against on page load, to decide whether an
-- unsaved draft is newer than what's already saved (refresh-safe).
CREATE TABLE daily_work_logs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id     uuid NOT NULL REFERENCES employees(id),
  company_id      uuid NOT NULL REFERENCES companies(id),
  log_date        date NOT NULL DEFAULT CURRENT_DATE,
  category        text,
  description     text NOT NULL DEFAULT '',
  target_qty      text,
  qty_done        text,
  work_status     text,   -- 'Pending' / 'In Progress' / 'Completed' / 'Next Day Carry On'
  estimated_time  text,   -- legacy free-text field, kept for old rows; superseded by the timer columns below
  time_taken      text,   -- legacy free-text field, kept for old rows; superseded by the timer columns below
  remark_sku      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  -- 2026-08-11 (round 2): "SUBMIT REPORT VALE SECTION ME ESTIMATE TIME KA
  -- OPTION HAI TO USKI JAGH PAR WATCH LAGA DO" — a real Start/Pause watch
  -- replacing the free-text Estimated Time field. timer_started_at
  -- non-null = currently running; time_spent_seconds accumulates every
  -- past Start->Pause interval; first_started_at/last_paused_at are the
  -- "kitne baje start kiya / kitne baje khatm kiya" display fields.
  --
  -- 2026-08-11 (round 4): "daily work vale section se bhi start button ko
  -- hatane ko bola tha, yaha manual entry ka option rakhna tha" — the
  -- Start/live-timer UI for THIS table is gone (Tasks keeps its own
  -- separate timer, unaffected). timer_started_at/first_started_at/
  -- last_paused_at are left in place but unused going forward.
  -- time_spent_seconds is now "Time Consumed", entered manually as
  -- hours*3600 + minutes*60 instead of clocked.
  timer_started_at    timestamptz,
  time_spent_seconds  int NOT NULL DEFAULT 0,
  first_started_at    timestamptz,
  last_paused_at       timestamptz,
  -- "ESTIMATE TIME ME HOUR OR MINUT KA COLOM HO KITNA ESTIMATE TIME
  -- LAGGA" — manually entered, stored as total minutes (hours*60 + mins).
  estimated_time_minutes int,
  -- Next-day auto-carry-over: "agar koi kaam next day ke liye mark kiya hai
  -- to vo agle din automatic Pending me dikh jaye". carried_from_log_id
  -- marks a row as the auto-created copy of a prior day's "Next Day Carry
  -- On" row; carried_forward marks the ORIGINAL row as already copied
  -- forward so carryOverPendingDailyLogs() never double-creates it.
  carried_from_log_id  uuid REFERENCES daily_work_logs(id),
  carried_forward       boolean NOT NULL DEFAULT false,
  -- 2026-08-11 (round 3): "start & pause button ko remove karo ... submit
  -- report ka option ho, submit karte hi khud ke kaam me add ho jaye or md
  -- admin ke page par show ho jaye" — the Time Watch is now Start once +
  -- Submit once (no Pause toggle). NULL = still a draft (auto-saved,
  -- refresh-safe, but not yet a "real" report); non-null = finalized —
  -- this is what My Recent Reports and the Admin/MD Team Daily Work Log
  -- view now filter on, so half-typed drafts never show there.
  submitted_at         timestamptz,
  -- 2026-09-01 — "Today's Work -> Carry Forward": priority didn't exist on
  -- this table before (tasks.priority already had this exact shape,
  -- matched here). carried_to_date is set only on an ORIGINAL row once
  -- explicitly Carried Forward (work_status -> 'Carried Forward',
  -- carried_forward -> true, submitted_at set so it's finalized/visible in
  -- history the same way every other filter on this table already works)
  -- — purely informational, the real date-view driver is the auto-created
  -- tomorrow row's own log_date. Carry Forward's idempotency reuses the
  -- EXISTING idx_daily_work_logs_carried_from_unique index above (a
  -- double-submit hits the same unique-violation guard the automatic
  -- next-day carry-over already relies on) — no new index needed.
  priority             text NOT NULL DEFAULT 'Medium',  -- Low / Medium / High / Urgent — matches tasks.priority
  carried_to_date      date,
  -- 2026-12-04d — submitted-report correction window (48h) + soft delete.
  -- A deleted report is hidden from every list/aggregate/export; the row and
  -- its daily_log_edit_history stay on record. Only
  -- delete_submitted_daily_log() writes deleted_at.
  deleted_at             timestamptz,
  deleted_by_employee_id uuid REFERENCES employees(id)
);
CREATE INDEX idx_daily_work_logs_employee_date ON daily_work_logs(employee_id, log_date DESC);
CREATE INDEX idx_daily_work_logs_company_date ON daily_work_logs(company_id, log_date DESC);
-- Race safety: carryOverPendingDailyLogs() does a select-then-insert (not
-- atomic) — this turns a concurrent double-carry-over into a harmless
-- no-op (second INSERT for the same source row fails unique, caught by
-- the app) instead of a duplicate "Pending" row.
CREATE UNIQUE INDEX idx_daily_work_logs_carried_from_unique
  ON daily_work_logs(carried_from_log_id) WHERE carried_from_log_id IS NOT NULL;
CREATE INDEX idx_daily_work_logs_submitted ON daily_work_logs(company_id, submitted_at);
CREATE INDEX idx_daily_work_logs_not_deleted
  ON daily_work_logs(employee_id, log_date) WHERE deleted_at IS NULL;

-- 2026-12-04d — submitted Daily Work Report edit/delete window (48h) + edit
-- history. One row per correction: who changed a report and when. Written
-- only by update_submitted_daily_log()/delete_submitted_daily_log() below,
-- both measured from the row's OWN submitted_at and matched by employee_id.
CREATE TABLE daily_log_edit_history (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  log_id         uuid NOT NULL REFERENCES daily_work_logs(id) ON DELETE CASCADE,
  employee_id    uuid REFERENCES employees(id),
  employee_name  text NOT NULL DEFAULT '',
  action         text NOT NULL,
  changed_fields text[] NOT NULL DEFAULT '{}',
  changed_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT daily_log_edit_history_action CHECK (action IN ('update', 'delete'))
);
CREATE INDEX idx_daily_log_edit_history_log ON daily_log_edit_history(log_id, changed_at DESC);

ALTER TABLE daily_log_edit_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE daily_log_edit_history FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION daily_log_edit_window_hours()
RETURNS int
LANGUAGE sql
IMMUTABLE
AS $$ SELECT 48 $$;

CREATE OR REPLACE FUNCTION update_submitted_daily_log(
  p_log_id        uuid,
  p_employee_id   uuid,
  p_employee_name text,
  p_changes       jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_log    daily_work_logs%ROWTYPE;
  v_fields text[] := '{}';
BEGIN
  SELECT * INTO v_log
    FROM daily_work_logs
   WHERE id = p_log_id AND employee_id = p_employee_id;
  IF NOT FOUND OR v_log.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'DAILY_LOG_NOT_FOUND';
  END IF;
  IF v_log.submitted_at IS NULL THEN
    RAISE EXCEPTION 'DAILY_LOG_NOT_SUBMITTED';
  END IF;
  IF now() - v_log.submitted_at > make_interval(hours => daily_log_edit_window_hours()) THEN
    RAISE EXCEPTION 'DAILY_LOG_WINDOW_CLOSED';
  END IF;
  IF p_changes IS NULL OR p_changes = '{}'::jsonb THEN
    RAISE EXCEPTION 'DAILY_LOG_NOTHING_TO_UPDATE';
  END IF;

  IF p_changes ? 'category'               THEN v_fields := array_append(v_fields, 'category'); END IF;
  IF p_changes ? 'description'            THEN v_fields := array_append(v_fields, 'description'); END IF;
  IF p_changes ? 'target_qty'             THEN v_fields := array_append(v_fields, 'target_qty'); END IF;
  IF p_changes ? 'qty_done'               THEN v_fields := array_append(v_fields, 'qty_done'); END IF;
  IF p_changes ? 'work_status'            THEN v_fields := array_append(v_fields, 'work_status'); END IF;
  IF p_changes ? 'remark_sku'             THEN v_fields := array_append(v_fields, 'remark_sku'); END IF;
  IF p_changes ? 'priority'               THEN v_fields := array_append(v_fields, 'priority'); END IF;
  IF p_changes ? 'estimated_time_minutes' THEN v_fields := array_append(v_fields, 'estimated_time_minutes'); END IF;
  IF p_changes ? 'time_spent_seconds'     THEN v_fields := array_append(v_fields, 'time_spent_seconds'); END IF;

  IF array_length(v_fields, 1) IS NULL THEN
    RAISE EXCEPTION 'DAILY_LOG_NOTHING_TO_UPDATE';
  END IF;

  UPDATE daily_work_logs
     SET category = CASE WHEN p_changes ? 'category'
                         THEN NULLIF(btrim(p_changes->>'category'), '') ELSE category END,
         description = CASE WHEN p_changes ? 'description'
                            THEN btrim(p_changes->>'description') ELSE description END,
         target_qty = CASE WHEN p_changes ? 'target_qty'
                           THEN NULLIF(btrim(p_changes->>'target_qty'), '') ELSE target_qty END,
         qty_done = CASE WHEN p_changes ? 'qty_done'
                         THEN NULLIF(btrim(p_changes->>'qty_done'), '') ELSE qty_done END,
         work_status = CASE WHEN p_changes ? 'work_status'
                            THEN NULLIF(p_changes->>'work_status', '') ELSE work_status END,
         remark_sku = CASE WHEN p_changes ? 'remark_sku'
                           THEN NULLIF(btrim(p_changes->>'remark_sku'), '') ELSE remark_sku END,
         priority = CASE WHEN p_changes ? 'priority'
                         THEN COALESCE(NULLIF(p_changes->>'priority', ''), priority) ELSE priority END,
         estimated_time_minutes = CASE WHEN p_changes ? 'estimated_time_minutes'
                                       THEN NULLIF(p_changes->>'estimated_time_minutes', '')::int
                                       ELSE estimated_time_minutes END,
         time_spent_seconds = CASE WHEN p_changes ? 'time_spent_seconds'
                                   THEN GREATEST(0, LEAST(24 * 60 * 60, (p_changes->>'time_spent_seconds')::int))
                                   ELSE time_spent_seconds END,
         updated_at = now()
   WHERE id = p_log_id;

  INSERT INTO daily_log_edit_history (log_id, employee_id, employee_name, action, changed_fields, changed_at)
  VALUES (p_log_id, p_employee_id, left(COALESCE(p_employee_name, ''), 120), 'update', v_fields, now());

  RETURN jsonb_build_object('changedFields', to_jsonb(v_fields), 'updatedAt', now());
END;
$$;

CREATE OR REPLACE FUNCTION delete_submitted_daily_log(
  p_log_id        uuid,
  p_employee_id   uuid,
  p_employee_name text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_log daily_work_logs%ROWTYPE;
BEGIN
  SELECT * INTO v_log
    FROM daily_work_logs
   WHERE id = p_log_id AND employee_id = p_employee_id;
  IF NOT FOUND OR v_log.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'DAILY_LOG_NOT_FOUND';
  END IF;
  IF v_log.submitted_at IS NULL THEN
    RAISE EXCEPTION 'DAILY_LOG_NOT_SUBMITTED';
  END IF;
  IF now() - v_log.submitted_at > make_interval(hours => daily_log_edit_window_hours()) THEN
    RAISE EXCEPTION 'DAILY_LOG_WINDOW_CLOSED';
  END IF;

  UPDATE daily_work_logs
     SET deleted_at = now(),
         deleted_by_employee_id = p_employee_id,
         updated_at = now()
   WHERE id = p_log_id;

  INSERT INTO daily_log_edit_history (log_id, employee_id, employee_name, action, changed_fields, changed_at)
  VALUES (p_log_id, p_employee_id, left(COALESCE(p_employee_name, ''), 120), 'delete', '{}', now());

  RETURN jsonb_build_object('deletedAt', now());
END;
$$;

REVOKE ALL ON FUNCTION daily_log_edit_window_hours() FROM PUBLIC;
REVOKE ALL ON FUNCTION update_submitted_daily_log(uuid, uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION delete_submitted_daily_log(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION daily_log_edit_window_hours() TO service_role;
GRANT EXECUTE ON FUNCTION update_submitted_daily_log(uuid, uuid, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION delete_submitted_daily_log(uuid, uuid, text) TO service_role;

-- 2026-09-04 — Daily Work Planner (fixed/recurring templates). Admin/HR
-- builds a per-ROLE baseline (scope='role', matched to
-- getAuthedEmployee().roleName — see require-capability.ts) AND each
-- employee can add their own personal recurring items on top
-- (scope='employee'). Both layers apply at once. Every day,
-- materializeWorkPlanTemplatesForToday() (src/lib/attendance/
-- work-plan-templates.ts, called from attendance/page.tsx the same way
-- carryOverPendingDailyLogs() already is) auto-inserts one daily_work_logs
-- row per still-missing active template item for that employee+day, tagged
-- via source_template_id below — from there it's a completely normal
-- Today's Work row (editable/completable/carry-forward-able), just badged
-- "🗂️ Template" the same spirit as the existing "📋 From Task" badge
-- (markTaskDone(), tasks/actions.ts) but with a real FK instead of that
-- badge's description-prefix convention.
--
-- role_name (not role_id): getAuthedEmployee() already resolves and
-- returns roleName on every request with no extra query paid by this
-- feature; roles.name is UNIQUE NOT NULL so REFERENCES roles(name) is as
-- safe as an id FK. scope + the CHECK constraint below (rather than two
-- separate tables) keeps "exactly one of role_name/employee_id" enforced
-- at the DB level, not just in the admin/employee CRUD actions.
CREATE TABLE work_plan_templates (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  scope         text NOT NULL CHECK (scope IN ('role', 'employee')),
  role_name     text REFERENCES roles(name),   -- set only when scope = 'role'
  employee_id   uuid REFERENCES employees(id), -- set only when scope = 'employee'
  category      text,
  description   text NOT NULL,
  target_qty    text,
  sort_order    int NOT NULL DEFAULT 0,
  active        boolean NOT NULL DEFAULT true,
  created_by    uuid NOT NULL REFERENCES employees(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT work_plan_templates_scope_target_chk CHECK (
    (scope = 'role'     AND role_name IS NOT NULL AND employee_id IS NULL) OR
    (scope = 'employee' AND employee_id IS NOT NULL AND role_name IS NULL)
  )
);
CREATE INDEX idx_work_plan_templates_role_scope ON work_plan_templates(company_id, role_name) WHERE scope = 'role';
CREATE INDEX idx_work_plan_templates_employee_scope ON work_plan_templates(employee_id) WHERE scope = 'employee';

-- Added via ALTER (rather than inline in the CREATE TABLE above) purely
-- because work_plan_templates has to exist first for this FK to resolve —
-- daily_work_logs itself was created earlier in this file. Set only on a
-- row auto-materialized from a template — see work_plan_templates' own
-- comment above.
ALTER TABLE daily_work_logs
  ADD COLUMN source_template_id uuid REFERENCES work_plan_templates(id);
-- Idempotency: at most one materialized row per (employee, day, template)
-- — same partial-unique-index shape as idx_daily_work_logs_carried_from_unique
-- above (see db/2026-09-01-daily-work-carry-forward.sql's header comment
-- for that precedent).
CREATE UNIQUE INDEX idx_daily_work_logs_source_template_unique
  ON daily_work_logs(employee_id, log_date, source_template_id) WHERE source_template_id IS NOT NULL;

-- 2026-08-11 (round 2): Task Assignment — direct rebuild of the legacy
-- "NYKO MART — Work & Performance System" Apps Script tool's Tasks sheet
-- (id/from/to/website/category/priority/deadline/status/description/
-- timeSpentSec/timerStartedAt), matching the screenshots given this round.
-- "TASK KOI BHI KISI KO ASSIGN KAR DE" — any employee can assign a task to
-- any other employee they share company access with (see task_management
-- capability below, granted to every role). company_id is the ASSIGNEE's
-- company (whose team/report this task counts under), not the assigner's.
CREATE TABLE tasks (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                uuid NOT NULL REFERENCES companies(id),
  assigned_by_employee_id   uuid NOT NULL REFERENCES employees(id),
  assigned_to_employee_id   uuid NOT NULL REFERENCES employees(id),
  website                   text,             -- free text, e.g. store/marketplace name (mirrors legacy "Website" column)
  category                  text,
  priority                  text NOT NULL DEFAULT 'Medium',   -- Low / Medium / High / Urgent
  deadline                  date,
  status                    text NOT NULL DEFAULT 'Pending',  -- Pending / In Progress / Done
  description                text NOT NULL DEFAULT '',
  created_at                 timestamptz NOT NULL DEFAULT now(),
  completed_at                timestamptz,
  -- Live per-task timer — same Start/Pause shape as daily_work_logs above.
  timer_started_at          timestamptz,
  time_spent_seconds        int NOT NULL DEFAULT 0,
  first_started_at          timestamptz,
  last_paused_at            timestamptz,
  -- 2026-12-04c — edit/delete window (48h from created_at) + history.
  updated_at                timestamptz NOT NULL DEFAULT now(),
  deleted_at                timestamptz,
  deleted_by_employee_id    uuid REFERENCES employees(id)
);
CREATE INDEX idx_tasks_assigned_to ON tasks(assigned_to_employee_id, status);
CREATE INDEX idx_tasks_assigned_by ON tasks(assigned_by_employee_id);
CREATE INDEX idx_tasks_company ON tasks(company_id, status);

-- 2026-12-04c — task edit/delete window (48h) + edit history.
-- One row per update/delete: who changed a task and when. Written only by
-- update_task_details()/delete_task_within_window() below, service role only.
CREATE TABLE task_edit_history (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id        uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  employee_id    uuid REFERENCES employees(id),
  employee_name  text NOT NULL DEFAULT '',
  action         text NOT NULL,
  changed_fields text[] NOT NULL DEFAULT '{}',
  changed_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_edit_history_action CHECK (action IN ('update', 'delete'))
);
CREATE INDEX idx_task_edit_history_task ON task_edit_history(task_id, changed_at DESC);

ALTER TABLE task_edit_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_edit_history FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION task_edit_window_hours()
RETURNS int
LANGUAGE sql
IMMUTABLE
AS $$ SELECT 48 $$;

COMMENT ON FUNCTION task_edit_window_hours() IS
  '2026-12-04c. The edit/delete window, in hours, measured from tasks.created_at (so a back-dated task counts from its back date).';

CREATE OR REPLACE FUNCTION update_task_details(
  p_task_id      uuid,
  p_employee_id  uuid,
  p_employee_name text,
  p_changes      jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_task   tasks%ROWTYPE;
  v_fields text[] := '{}';
BEGIN
  SELECT * INTO v_task FROM tasks WHERE id = p_task_id;
  IF NOT FOUND OR v_task.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'TASK_NOT_FOUND';
  END IF;
  IF now() - v_task.created_at > make_interval(hours => task_edit_window_hours()) THEN
    RAISE EXCEPTION 'TASK_EDIT_WINDOW_CLOSED';
  END IF;
  IF p_changes IS NULL OR p_changes = '{}'::jsonb THEN
    RAISE EXCEPTION 'TASK_NOTHING_TO_UPDATE';
  END IF;

  IF p_changes ? 'description' THEN v_fields := array_append(v_fields, 'description'); END IF;
  IF p_changes ? 'category'    THEN v_fields := array_append(v_fields, 'category'); END IF;
  IF p_changes ? 'priority'    THEN v_fields := array_append(v_fields, 'priority'); END IF;
  IF p_changes ? 'deadline'    THEN v_fields := array_append(v_fields, 'deadline'); END IF;
  IF p_changes ? 'website'     THEN v_fields := array_append(v_fields, 'website'); END IF;

  IF array_length(v_fields, 1) IS NULL THEN
    RAISE EXCEPTION 'TASK_NOTHING_TO_UPDATE';
  END IF;

  UPDATE tasks
     SET description = COALESCE(NULLIF(p_changes->>'description', ''), description),
         category    = CASE WHEN p_changes ? 'category' THEN NULLIF(p_changes->>'category', '') ELSE category END,
         priority    = COALESCE(NULLIF(p_changes->>'priority', ''), priority),
         deadline    = CASE WHEN p_changes ? 'deadline' THEN NULLIF(p_changes->>'deadline', '')::date ELSE deadline END,
         website     = CASE WHEN p_changes ? 'website' THEN NULLIF(p_changes->>'website', '') ELSE website END,
         updated_at  = now()
   WHERE id = p_task_id;

  INSERT INTO task_edit_history (task_id, employee_id, employee_name, action, changed_fields, changed_at)
  VALUES (p_task_id, p_employee_id, left(COALESCE(p_employee_name, ''), 120), 'update', v_fields, now());

  RETURN jsonb_build_object('updatedAt', now(), 'changedFields', to_jsonb(v_fields));
END;
$$;

CREATE OR REPLACE FUNCTION delete_task_within_window(
  p_task_id       uuid,
  p_employee_id   uuid,
  p_employee_name text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_task tasks%ROWTYPE;
BEGIN
  SELECT * INTO v_task FROM tasks WHERE id = p_task_id;
  IF NOT FOUND OR v_task.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'TASK_NOT_FOUND';
  END IF;
  IF now() - v_task.created_at > make_interval(hours => task_edit_window_hours()) THEN
    RAISE EXCEPTION 'TASK_DELETE_WINDOW_CLOSED';
  END IF;

  UPDATE tasks
     SET deleted_at = now(),
         deleted_by_employee_id = p_employee_id,
         updated_at = now()
   WHERE id = p_task_id;

  INSERT INTO task_edit_history (task_id, employee_id, employee_name, action, changed_fields, changed_at)
  VALUES (p_task_id, p_employee_id, left(COALESCE(p_employee_name, ''), 120), 'delete', '{}', now());

  RETURN jsonb_build_object('deletedAt', now());
END;
$$;

REVOKE ALL ON FUNCTION task_edit_window_hours() FROM PUBLIC;
REVOKE ALL ON FUNCTION update_task_details(uuid, uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION delete_task_within_window(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION task_edit_window_hours() TO service_role;
GRANT EXECUTE ON FUNCTION update_task_details(uuid, uuid, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION delete_task_within_window(uuid, uuid, text) TO service_role;

-- 2026-09-09 — additive per-IST-day breakdown of tasks.time_spent_seconds
-- (never the source of truth for the lifetime total — see
-- db/2026-09-09-task-daily-time-log.sql for the full context comment).
CREATE TABLE task_daily_time_log (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id        uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  log_date       date NOT NULL,
  seconds_spent  int  NOT NULL DEFAULT 0,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, log_date)
);
CREATE INDEX idx_task_daily_time_log_task ON task_daily_time_log(task_id, log_date);

CREATE OR REPLACE FUNCTION add_task_daily_time(p_task_id uuid, p_log_date date, p_seconds int)
RETURNS void
LANGUAGE sql
AS $$
  INSERT INTO task_daily_time_log (task_id, log_date, seconds_spent, updated_at)
  VALUES (p_task_id, p_log_date, GREATEST(p_seconds, 0), now())
  ON CONFLICT (task_id, log_date)
  DO UPDATE SET
    seconds_spent = task_daily_time_log.seconds_spent + GREATEST(p_seconds, 0),
    updated_at = now();
$$;

-- =============================================================================
-- 2026-08-12 (round 8): Leave Request -> MD/Admin Approval -> Coverage
-- Assignment. An employee applies (with an application/reason text) for a
-- date range; MD/Admin approves or rejects; once approved, MD/Admin can
-- assign another employee to cover the absent employee's store work,
-- which auto-grants that covering employee access to the store for
-- exactly the assigned dates (see leave_coverage_assignments below and
-- getAuthedEmployee() in src/lib/auth/require-capability.ts).
-- =============================================================================
-- 2026-10-17: 'Cancelled' added — a withdrawn application (employee came
-- to office / changed plans) or an admin-pulled approval. Distinct from
-- Rejected: nobody denied it, it was pulled back. See
-- db/2026-10-17-leave-audit-and-lifecycle.sql.
CREATE TYPE leave_request_status AS ENUM ('Pending', 'Approved', 'Rejected', 'Cancelled');

CREATE TABLE leave_requests (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id             uuid NOT NULL REFERENCES employees(id),
  company_id              uuid NOT NULL REFERENCES companies(id),
  from_date               date NOT NULL,
  to_date                 date NOT NULL,
  reason                  text NOT NULL,   -- the "application" text the employee writes
  status                  leave_request_status NOT NULL DEFAULT 'Pending',
  requested_at            timestamptz NOT NULL DEFAULT now(),
  decided_by_employee_id  uuid REFERENCES employees(id),
  decided_at              timestamptz,
  decision_remark         text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  -- 2026-09-11 (Payroll Phase 2) — see db/2026-09-11-leave-types-and-balances.sql.
  -- NULL = untyped request, original behavior unchanged (flat monthly allowance).
  leave_type_id           uuid REFERENCES leave_types(id),
  -- 2026-10-17 (leave audit + lifecycle) — see
  -- db/2026-10-17-leave-audit-and-lifecycle.sql. Application-time browser
  -- geolocation, best-effort exactly like punch GPS (NULL when denied).
  applied_lat             double precision,
  applied_lng             double precision,
  applied_accuracy_m      numeric(8, 2),
  -- Set when a Pending/Approved request is withdrawn (employee) or pulled
  -- back (admin). decided_at stays as the original decision time.
  cancelled_by_employee_id uuid REFERENCES employees(id),
  cancelled_at            timestamptz,
  cancelled_remark        text,
  -- 2026-10-19 — "jaruri nahi hai ki leave MD approve kare ... jisko leave
  -- approval ke liye assign kiya jaye uska naam aaye selection option aaye".
  -- Which designated approver the employee chose on the Apply form (stamped
  -- at submit time, NULL = unassigned / MD). Does NOT replace the leave_admin
  -- capability — MD/Admin can still always approve — it routes the request to
  -- a named approver who can then decide it without holding leave_admin.
  approver_employee_id   uuid REFERENCES employees(id),
  CHECK (to_date >= from_date)
);
CREATE INDEX idx_leave_requests_employee ON leave_requests(employee_id, from_date DESC);
CREATE INDEX idx_leave_requests_company_status ON leave_requests(company_id, status);
COMMENT ON TABLE leave_requests IS
  'Real leave application + MD/Admin approval workflow. status starts Pending; a decided request (Approved/'
  'Rejected) is never re-decided — decided_by/decided_at/decision_remark are set together — but an Approved one '
  'can later be Cancelled (withdrawn), with cancelled_by/cancelled_at recorded separately.';

-- Append-only audit trail for every lifecycle event on a request —
-- Applied / Approved / Rejected / Cancelled / Half Day / Shortened —
-- so "kisne kab kya kiya" survives later modifications (2026-10-17).
CREATE TABLE leave_request_events (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  leave_request_id   uuid NOT NULL REFERENCES leave_requests(id) ON DELETE CASCADE,
  -- plain text on purpose — the lifecycle set is expected to grow
  event_type         text NOT NULL,
  actor_employee_id  uuid REFERENCES employees(id),
  event_at           timestamptz NOT NULL DEFAULT now(),
  details            text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_leave_request_events_request ON leave_request_events(leave_request_id, event_at);
COMMENT ON TABLE leave_request_events IS
  'Append-only audit trail of every lifecycle event on a leave request (who did what, when, remark). Never updated; deleted only with the request (CASCADE).';

-- Who covers an absent (on-approved-leave) employee's store work, and for
-- exactly which dates. This row IS the access grant — getAuthedEmployee()
-- unions any store with an active (today BETWEEN from_date AND to_date)
-- row here into that employee's storeIds/companyIds for the duration,
-- automatically, no separate toggle. Deliberately a SEPARATE table from
-- employee_store_access (permanent Ad Spend store scoping) rather than
-- inserting into it directly — that table's own admin panel does a
-- delete-then-insert of the FULL set on every edit, so mixing a temporary
-- grant into it risks either getting silently wiped out or wiping out a
-- real permanent grant.
CREATE TABLE leave_coverage_assignments (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  leave_request_id          uuid NOT NULL REFERENCES leave_requests(id) ON DELETE CASCADE,
  covering_employee_id      uuid NOT NULL REFERENCES employees(id),
  store_id                  uuid NOT NULL REFERENCES stores(id),
  from_date                 date NOT NULL,
  to_date                   date NOT NULL,
  assigned_by_employee_id   uuid NOT NULL REFERENCES employees(id),
  assigned_at               timestamptz NOT NULL DEFAULT now(),
  remark                    text,
  created_at                timestamptz NOT NULL DEFAULT now(),
  CHECK (to_date >= from_date)
);
CREATE INDEX idx_leave_coverage_leave_request ON leave_coverage_assignments(leave_request_id);
CREATE INDEX idx_leave_coverage_covering_employee ON leave_coverage_assignments(covering_employee_id, from_date, to_date);
COMMENT ON TABLE leave_coverage_assignments IS
  'Not unique per leave_request — MD/Admin can split coverage across multiple people/stores for one leave.';

-- =============================================================================
-- SECTION 16a-2 (2026-09-11, Payroll Phase 2) — Leave Types + Real Balances
-- See db/2026-09-11-leave-types-and-balances.sql for the full migration and
-- src/lib/attendance/leave-balance.ts for the accrual/balance math. Purely
-- additive on top of the leave_requests workflow above — an untyped
-- request (leave_type_id IS NULL, both here and on leave_requests) behaves
-- EXACTLY as before this round.
-- =============================================================================




-- =============================================================================
-- SECTION 16b (2026-08-14) — Help Center + Direct Messaging
-- "sabhi employe ko agar system ke bare me kuch puchna ho to chat boat khul
-- jaye or sabhi ko ek dusre employe se chat karni ho ya kuch bheejna ho uske
-- liye massaging option do online" — a chat-style Help Center (rule-based
-- FAQ/guide search, NOT an AI chat — same 2026-08-01 decision made once
-- already for the old system, to avoid needing the user's own AI API key
-- and an ongoing per-message cost) + 1-to-1 direct messaging between any two
-- employees, with an optional file/image attachment.
--
-- Both open to every signed-in employee, no capability gate (same pattern
-- as My Profile) — only maintaining the Help Center's own article content
-- is capability-gated (help_center_admin, Admin + MD only — see seed data
-- below). RLS policies + the private storage bucket for attachments live in
-- db/2026-08-14m-help-center-and-messaging.sql (not here — this file is
-- also applied to a plain throwaway Postgres for local type-gen/testing,
-- which has no auth.uid()/storage schema, same reason RLS is never defined
-- in this file for any other table either).
-- =============================================================================

CREATE TABLE help_articles (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category      text NOT NULL,
  title         text NOT NULL,
  keywords      text[] NOT NULL DEFAULT '{}',
  answer        text NOT NULL,
  action_href   text,          -- e.g. '/dashboard/orders' — optional "jump to this screen"
  action_label  text,          -- e.g. 'Go to Order Entry'
  sort_order    integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_help_articles_category ON help_articles(category, sort_order);

CREATE TABLE direct_messages (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_employee_id    uuid NOT NULL REFERENCES employees(id),
  recipient_employee_id uuid NOT NULL REFERENCES employees(id),
  body                  text,
  attachment_path       text,     -- Storage object path in the private 'message-attachments' bucket
  attachment_name       text,
  attachment_mime       text,
  attachment_size_bytes bigint,
  created_at            timestamptz NOT NULL DEFAULT now(),
  read_at               timestamptz,
  CONSTRAINT direct_messages_not_self CHECK (sender_employee_id <> recipient_employee_id),
  CONSTRAINT direct_messages_has_content CHECK (body IS NOT NULL OR attachment_path IS NOT NULL)
);
CREATE INDEX idx_direct_messages_thread
  ON direct_messages (LEAST(sender_employee_id, recipient_employee_id), GREATEST(sender_employee_id, recipient_employee_id), created_at);
CREATE INDEX idx_direct_messages_recipient_unread
  ON direct_messages (recipient_employee_id, read_at) WHERE read_at IS NULL;
COMMENT ON TABLE direct_messages IS
  'Private 1-to-1 messages — see db/2026-08-14m-help-center-and-messaging.sql for the RESTRICTIVE RLS '
  'policy that hard-scopes reads/writes to a message''s own sender/recipient.';

-- 2026-09-02: Group Messaging — "massaging group banane ka option hona
-- chahiye" (alongside the new Messenger-style popup UI — see
-- src/components/messages/messenger-popup.tsx). Deliberately a SEPARATE,
-- PARALLEL system from direct_messages above, not a migration of it to a
-- unified model — direct_messages' 1:1 real-time flow is already shipped
-- and working, and folding it into a "conversations" model would risk
-- that existing behavior for a feature (groups) that only needs to be
-- additive. The popup UI merges both into one visual list, but underneath
-- they stay two separate tables. Same "open to every signed-in employee,
-- no capability gate" precedent as direct_messages/My Profile.
CREATE TABLE conversations (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                      text NOT NULL,
  created_by_employee_id    uuid NOT NULL REFERENCES employees(id),
  created_at                timestamptz NOT NULL DEFAULT now()
);

-- Membership. Any current member may add more members or rename the group
-- (simplest permission model — no per-group "admin" role was asked for);
-- leaving is always self-only (removing another member isn't supported
-- this round — kept out deliberately rather than guessing a permission
-- model for it). last_read_at drives the unread badge/count, same idea as
-- direct_messages.read_at but per-member since a group has many readers.
CREATE TABLE conversation_members (
  conversation_id           uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  employee_id               uuid NOT NULL REFERENCES employees(id),
  added_by_employee_id      uuid REFERENCES employees(id),
  joined_at                 timestamptz NOT NULL DEFAULT now(),
  last_read_at              timestamptz,
  PRIMARY KEY (conversation_id, employee_id)
);
CREATE INDEX idx_conversation_members_employee ON conversation_members(employee_id);

CREATE TABLE conversation_messages (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id           uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_employee_id        uuid NOT NULL REFERENCES employees(id),
  body                      text,
  -- Same private 'message-attachments' Storage bucket as direct_messages,
  -- just a different path prefix (see group-actions.ts) — no new bucket.
  attachment_path           text,
  attachment_name           text,
  attachment_mime           text,
  attachment_size_bytes     bigint,
  created_at                timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversation_messages_has_content CHECK (body IS NOT NULL OR attachment_path IS NOT NULL)
);
CREATE INDEX idx_conversation_messages_conv_created ON conversation_messages(conversation_id, created_at);

-- Row Level Security (auth.uid()-dependent) lives ONLY in
-- db/2026-09-02-group-messaging.sql, same as direct_messages' own RLS —
-- NOT here, since this file is also applied to a plain throwaway Postgres
-- for local type-gen/testing that has no auth schema (see the
-- direct_messages comment above for the original statement of this rule).
-- Summary of what that migration adds: RESTRICTIVE-in-spirit SELECT-only
-- policies scoping every read to the requesting employee's own
-- memberships (this is the REAL gate for the popup's real-time
-- subscription — Realtime's filter syntax can't express "conversation_id
-- IN (my conversations)", so it subscribes with no per-conversation filter
-- and RLS is what actually restricts which rows reach a given employee).
-- No INSERT/UPDATE/DELETE policy for the anon/browser role is defined —
-- every WRITE goes through group-actions.ts's Server Actions via the
-- service-role client instead (bypasses RLS; application-layer checks are
-- the real gate there — same established pattern as
-- direct_messages/actions.ts), so no code path ever writes these tables
-- through the anon role.

-- Total unread GROUP message count for one employee — used for the
-- Messenger popup's badge (layout.tsx) and reusable anywhere else that
-- needs it, so the "what counts as unread" definition lives in exactly
-- one place. A message counts as unread if it's newer than this member's
-- last_read_at for that conversation (or, if they've never read it, newer
-- than when they joined — so messages sent before someone was added never
-- retroactively count against them) and wasn't sent by themselves.
CREATE OR REPLACE FUNCTION get_unread_group_message_count(p_employee_id uuid)
RETURNS integer
LANGUAGE sql STABLE AS $$
  SELECT COUNT(*)::integer
  FROM conversation_messages cm
  JOIN conversation_members mem
    ON mem.conversation_id = cm.conversation_id AND mem.employee_id = p_employee_id
  WHERE cm.sender_employee_id <> p_employee_id
    AND cm.created_at > COALESCE(mem.last_read_at, mem.joined_at);
$$;

COMMENT ON TABLE conversations IS
  'Group conversations (2026-09-02) — parallel to direct_messages, which stays untouched. See '
  'conversation_members for membership/read-state and the RLS policies just above for the real access '
  'control (writes go through group-actions.ts''s service-role Server Actions instead).';


-- =============================================================================
-- SECTION 17 — REPORTING VIEWS
-- Old: Net Revenue sheet (all-time, all-company live summary) and the CRM
-- Dashboard's ad-hoc alert scan (getAlerts_() in Code.gs) — both pure
-- queries over other tables, so both become views rather than stored data.
-- =============================================================================

-- Old sheet: Net Revenue — ALL-TIME, ALL-COMPANY totals from the LIVE
-- operational tables (Dispatch & Invoice + the 3 vendor bill tables) — this
-- is deliberately separate from pl_dashboard_*_view above, which is scoped
-- to the historical Sale & Profit Ledger import. Same 25%-portal-expense
-- assumption; change the 0.25 literal here if the real portal-fee % differs.
CREATE VIEW net_revenue_view AS
SELECT
  (SELECT COALESCE(SUM(org_sale_amt_inr), 0) FROM dispatch_invoices)                                    AS total_value_inr,
  (
    (SELECT COALESCE(SUM(total_amt), 0) FROM freight_bills)
    + (SELECT COALESCE(SUM(gross_total_amt), 0) FROM duty_tax_bills)
    + (SELECT COALESCE(SUM(g_total_plus_gst), 0) FROM purchase_bills)
  )                                                                                                       AS total_expenses_inr,
  (
    (SELECT COALESCE(SUM(org_sale_amt_inr), 0) FROM dispatch_invoices)
    - (
        (SELECT COALESCE(SUM(total_amt), 0) FROM freight_bills)
        + (SELECT COALESCE(SUM(gross_total_amt), 0) FROM duty_tax_bills)
        + (SELECT COALESCE(SUM(g_total_plus_gst), 0) FROM purchase_bills)
      )
  )                                                                                                       AS net_total_value,
  ((SELECT COALESCE(SUM(org_sale_amt_inr), 0) FROM dispatch_invoices) * 0.25)                             AS portal_expenses_25pct,
  (
    (
      (SELECT COALESCE(SUM(org_sale_amt_inr), 0) FROM dispatch_invoices)
      - (
          (SELECT COALESCE(SUM(total_amt), 0) FROM freight_bills)
          + (SELECT COALESCE(SUM(gross_total_amt), 0) FROM duty_tax_bills)
          + (SELECT COALESCE(SUM(g_total_plus_gst), 0) FROM purchase_bills)
        )
    ) - ((SELECT COALESCE(SUM(org_sale_amt_inr), 0) FROM dispatch_invoices) * 0.25)
  )                                                                                                       AS net_earn;

-- Old: getAlerts_() in Code.gs (CRM Dashboard's data-quality checks). Kept
-- as concrete, named checks (not an open-ended rules engine) — same
-- philosophy as the original. "Possible duplicate PO/RF/RG No." here uses
-- orders.ref_no_base (see section 5) instead of re-deriving it with regex
-- on every query.
CREATE VIEW data_quality_alerts_view AS
SELECT o.id AS order_id, o.company_id, o.ref_no, 'Missing buyer info' AS alert_type,
       o.ref_no || ' (' || COALESCE(s.name, 'unknown store') || ') has no buyer name/address or contact number.' AS detail
FROM orders o JOIN stores s ON s.id = o.store_id
WHERE COALESCE(o.buyer_name_address, '') = '' AND COALESCE(o.contact_no, '') = ''
UNION ALL
SELECT o.id, o.company_id, o.ref_no, 'Zero/blank order value',
       o.ref_no || ' (' || COALESCE(s.name, 'unknown store') || ') has no order value set.'
FROM orders o JOIN stores s ON s.id = o.store_id
WHERE COALESCE(o.order_value_usd, 0) <= 0
UNION ALL
SELECT o.id, o.company_id, o.ref_no, 'Exchange rate unavailable',
       o.ref_no || ' — ' || o.exchange_rate_source
FROM orders o
WHERE o.exchange_rate_source LIKE 'Unavailable%'
UNION ALL
SELECT o.id, o.company_id, o.ref_no, 'Possible duplicate PO/RF/RG No.',
       o.ref_no || ' shares a base reference number with another order and is not a recognised batch suffix.'
FROM orders o
WHERE o.ref_no !~ '-\d+/\d+$'
  AND EXISTS (
    SELECT 1 FROM orders o2
    WHERE o2.company_id = o.company_id AND o2.ref_no_base = o.ref_no_base AND o2.id <> o.id
  );

-- Old: Activity Report tab's QUERY() formula (first/last order entry time
-- per employee per day, off All_Orders_Master's ENTRY TIMESTAMP).
CREATE VIEW employee_order_activity_view AS
SELECT
  entry_by_employee_id,
  date_trunc('day', entry_timestamp)::date AS activity_date,
  min(entry_timestamp) AS first_order_time,
  max(entry_timestamp) AS last_order_time,
  count(*) AS orders_entered
FROM orders
GROUP BY entry_by_employee_id, date_trunc('day', entry_timestamp)
ORDER BY activity_date DESC, entry_by_employee_id;


-- =============================================================================
-- SECTION 17b — MARKETPLACE AUTOMATION + COURIER WEBHOOKS + SHIPGLOBAL
-- 2026-08-12 (round 7): merged in from db/2026-08-08-marketplace-connectors.sql
-- and db/2026-08-10-shipglobal.sql — both were applied directly to the live
-- Supabase project but had never been folded back into this file, so a
-- fresh local build from schema.sql alone (see README's "Local schema
-- checks") silently diverged from production: 5 tables + 1 capability
-- missing, which surfaced as a `src/types/database.ts` regeneration
-- breaking every file that already referenced these tables
-- (src/lib/courier-webhooks/apply-tracking-event.ts,
-- src/app/dashboard/shipglobal/*). Caught and fixed as part of the
-- "poore system ko dubara chaek kar lena" pass this round. No behavior
-- change — this is a pure merge, same tables/columns as those two files.
-- =============================================================================

CREATE TYPE marketplace_provider AS ENUM ('amazon','etsy','woocommerce','ebay','walmart');

-- One row per store's connection to its marketplace API.
CREATE TABLE marketplace_credentials (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id          uuid NOT NULL UNIQUE REFERENCES stores(id),
  provider          marketplace_provider NOT NULL,
  -- Encrypted with AES-256-GCM in the application layer (src/lib/crypto/
  -- secret-box.ts) BEFORE being written here — never store plain API
  -- keys/secrets. bytea holds: iv(12) || authTag(16) || ciphertext.
  api_key_enc       bytea NOT NULL,
  api_secret_enc    bytea,
  extra_config      jsonb NOT NULL DEFAULT '{}',
  is_active         boolean NOT NULL DEFAULT true,
  last_synced_at    timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid REFERENCES employees(id)
);

-- Every marketplace sync run (cron-triggered) writes one row here.
CREATE TABLE marketplace_sync_log (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id              uuid NOT NULL REFERENCES stores(id),
  started_at            timestamptz NOT NULL DEFAULT now(),
  finished_at           timestamptz,
  orders_fetched        integer NOT NULL DEFAULT 0,
  orders_created        integer NOT NULL DEFAULT 0,
  orders_skipped_dup    integer NOT NULL DEFAULT 0,
  status                text NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING','SUCCESS','FAILED')),
  error_message         text
);
CREATE INDEX idx_sync_log_store_started ON marketplace_sync_log(store_id, started_at DESC);

-- Courier tracking webhooks: raw payload always logged first, before any
-- processing — a parsing bug never loses data, everything can be replayed.
CREATE TABLE courier_webhook_log (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  received_at       timestamptz NOT NULL DEFAULT now(),
  courier_name      text NOT NULL,
  awb_no            text,
  raw_payload       jsonb NOT NULL,
  processed         boolean NOT NULL DEFAULT false,
  processed_at      timestamptz,
  error_message     text
);
CREATE INDEX idx_courier_webhook_awb ON courier_webhook_log(awb_no);
CREATE INDEX idx_courier_webhook_unprocessed ON courier_webhook_log(processed) WHERE processed = false;

-- Shipglobal — the one courier this app creates real shipments through
-- (every other courier only reacts to an AWB generated by hand elsewhere).
-- One row per company: the "who is shipping this" declaration Shipglobal
-- requires on every addOrder.php call.
CREATE TABLE shipglobal_seller_profiles (
  company_id        uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  seller_nickname   text NOT NULL,
  seller_firstname  text NOT NULL,
  seller_lastname   text NOT NULL,
  seller_mobile     text NOT NULL,
  seller_email      text NOT NULL,
  seller_company    text NOT NULL,
  seller_address1   text NOT NULL,
  seller_address2   text NOT NULL,
  seller_address3   text,
  seller_city       text NOT NULL,
  seller_postcode   text NOT NULL,
  seller_country_code text NOT NULL,
  seller_state      text NOT NULL,
  seller_tax_id_type text,
  seller_tax_id     text,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- One row per Shipglobal shipment attempt, 1:1 with an order. Two-phase
-- per Shipglobal's own API shape: addOrder.php ("created") then
-- processDestination.php ("manifested", real carrier tracking_no).
CREATE TABLE shipglobal_shipments (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id              uuid NOT NULL UNIQUE REFERENCES orders(id),
  service_code          text NOT NULL,
  currency_code          text NOT NULL DEFAULT 'USD',
  csb5_status             smallint NOT NULL DEFAULT 1,
  ship_firstname          text NOT NULL,
  ship_lastname           text NOT NULL,
  ship_mobile             text NOT NULL,
  ship_email              text NOT NULL,
  ship_company            text,
  ship_address1           text NOT NULL,
  ship_address2           text NOT NULL,
  ship_address3           text,
  ship_city                text NOT NULL,
  ship_postcode            text NOT NULL,
  ship_country_code        text NOT NULL,
  ship_state                text NOT NULL,
  item_name                 text NOT NULL,
  item_sku                  text NOT NULL,
  item_qty                  integer NOT NULL DEFAULT 1,
  item_unit_price            numeric(12,2) NOT NULL,
  item_hsn                   text NOT NULL,
  item_tax_rate               numeric(5,2) NOT NULL DEFAULT 0,
  package_weight_g              integer NOT NULL,
  package_length_cm              integer NOT NULL,
  package_breadth_cm              integer NOT NULL,
  package_height_cm                integer NOT NULL,
  ioss_number                       text,
  seller_reference                   text NOT NULL,
  mail_class                          text,
  delivery_confirmation                 text,
  manifest_code                          text,
  status                                  text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','created','manifested','failed')),
  shipglobal_order_number                  text,
  shipglobal_waybill_number                 text,
  tracking_no                                text,
  label_pdf_base64                            text,
  error_message                                text,
  raw_create_response                           jsonb,
  raw_manifest_response                          jsonb,
  created_at                                      timestamptz NOT NULL DEFAULT now(),
  created_by                                       uuid REFERENCES employees(id)
);
CREATE INDEX idx_shipglobal_shipments_order ON shipglobal_shipments(order_id);
CREATE INDEX idx_shipglobal_shipments_tracking ON shipglobal_shipments(tracking_no);

-- 2026-09-01 — real booking for the couriers ADDED to this same flow
-- (FedEx, UPS, Aramex, Delhivery, Shiprocket, plus DHL added the same day
-- via db/2026-09-01-dhl-courier-booking.sql). See
-- db/2026-09-01-multi-courier-booking-and-freight-recon.sql's header
-- comment for why these share ONE table instead of 6 near-duplicate
-- <courier>_shipments tables the way Shipglobal (above, unchanged) does.
CREATE TABLE courier_shipper_profiles (
  company_id        uuid PRIMARY KEY REFERENCES companies(id),
  contact_name       text NOT NULL,
  company_name        text NOT NULL,
  phone                 text NOT NULL,
  email                  text NOT NULL,
  address1                text NOT NULL,
  address2                 text,
  city                      text NOT NULL,
  state                      text NOT NULL,
  postcode                   text NOT NULL,
  country_code                text NOT NULL DEFAULT 'IN',
  tax_id                       text,
  updated_at                    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE courier_shipments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- 2026-09-04: 'other' added — a Manual Entry (Booked Outside) row for a
  -- courier that isn't one of the 6 integrated ones (or wasn't
  -- identified); manual_courier_name below carries the free-text name in
  -- that case. See db/2026-09-04-manual-external-booking.sql.
  courier             text NOT NULL CHECK (courier IN ('fedex', 'ups', 'aramex', 'delhivery', 'shiprocket', 'dhl', 'bluedart', 'other')),
  order_id            uuid NOT NULL REFERENCES orders(id),
  order_shipment_id   uuid REFERENCES order_shipments(id),
  service_code        text,
  ddp_ddu             text CHECK (ddp_ddu IN ('DDP', 'DDU')),
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'created', 'failed', 'cancelled')),
  awb_no              text,
  -- 2026-10-26: mirror of order_shipments.forwarding_no (the forwarder's /
  -- aggregator's own number for the same parcel) so Track Shipments can
  -- search and show it — see db/2026-10-26-order-shipment-forwarding-no.sql.
  forwarding_no       text,
  label_url           text,
  booked_amt          numeric(14,2),
  booked_currency     text,
  booked_amount_source text CHECK (booked_amount_source IN ('api', 'rate_card_estimate', 'manual')),
  request_payload     jsonb,
  response_payload    jsonb,
  error_message       text,
  -- 2026-09-04: EGS-integration round — Cancel Shipment modal on the new
  -- shipment detail page. See db/2026-09-04-egs-integration-pickup-and-cancel.sql.
  cancel_reason        text,
  cancel_remark        text,
  cancelled_at          timestamptz,
  -- 2026-09-04: Manual Entry (Booked Outside) — see comment on `courier`
  -- above and db/2026-09-04-manual-external-booking.sql.
  manual_courier_name   text,
  created_by          uuid REFERENCES employees(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, courier)
);
CREATE INDEX idx_courier_shipments_order    ON courier_shipments(order_id);
CREATE INDEX idx_courier_shipments_awb      ON courier_shipments(awb_no);
CREATE INDEX idx_courier_shipments_forwarding_no ON courier_shipments(forwarding_no) WHERE forwarding_no IS NOT NULL;
CREATE INDEX idx_courier_shipments_courier  ON courier_shipments(courier);
-- 2026-09-10 perf fix — see db/2026-09-10-courier-perf-indexes.sql. Every
-- Courier Ops Dashboard tab (Track Shipments, Courier Performance, Daily
-- Shipment Report) does `ORDER BY created_at DESC LIMIT N`, optionally
-- filtered by status — neither was covered by an index before this.
CREATE INDEX idx_courier_shipments_created_at ON courier_shipments(created_at DESC);
CREATE INDEX idx_courier_shipments_status_created ON courier_shipments(status, created_at DESC);

-- 2026-09-09 — pre-booking weight/dims on orders (bulk-editable from the
-- Pending Orders tab before a courier shipment ever exists) — see
-- db/2026-09-09-order-weight-dims-bulk.sql's header for why this is a 4th,
-- deliberately distinct location from dispatch_invoices/order_packages/
-- sales_invoices' own weight_kg/length_cm/width_cm/height_cm columns.
-- lookupOrderForCourierBooking (courier-booking/actions.ts) falls back to
-- these only when dispatch_invoices has no row yet for the order.
ALTER TABLE orders ADD COLUMN weight_kg numeric(10,3);
ALTER TABLE orders ADD COLUMN length_cm numeric(10,2);
ALTER TABLE orders ADD COLUMN width_cm  numeric(10,2);
ALTER TABLE orders ADD COLUMN height_cm numeric(10,2);

-- 2026-09-09: NDR (Non-Delivery Report / failed delivery attempt) manual
-- logging against a courier_shipments row — see
-- db/2026-09-09-ndr-tracking.sql for the full context comment. Staff log a
-- failed delivery attempt reported by the courier (phone/email, outside
-- the app); a shipment can have multiple attempts before final resolution.
-- Works for both real-API and manual-entry shipments alike since both are
-- courier_shipments rows. Gated on the existing courier_booking_shipment
-- capability, no new capability added.
CREATE TABLE courier_shipment_ndr_attempts (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  courier_shipment_id     uuid NOT NULL REFERENCES courier_shipments(id),
  attempt_no              integer NOT NULL,   -- 1-based per shipment
  reason                  text NOT NULL CHECK (reason IN ('Address Issue', 'Customer Unavailable', 'Refused', 'Weather/Force Majeure', 'Other')),
  note                    text,
  attempted_at            timestamptz NOT NULL DEFAULT now(),   -- when the failed attempt itself happened, per the courier's report
  logged_by_employee_id   uuid REFERENCES employees(id),
  logged_by_name          text NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),   -- when this row was saved
  resolved_at             timestamptz,
  resolved_by_employee_id uuid REFERENCES employees(id),
  resolved_by_name        text,
  resolved_note           text,
  UNIQUE (courier_shipment_id, attempt_no)
);
CREATE INDEX idx_ndr_attempts_shipment        ON courier_shipment_ndr_attempts(courier_shipment_id);
CREATE INDEX idx_ndr_attempts_unresolved      ON courier_shipment_ndr_attempts(reason) WHERE resolved_at IS NULL;
CREATE INDEX idx_ndr_attempts_unresolved_date ON courier_shipment_ndr_attempts(attempted_at) WHERE resolved_at IS NULL;

-- 2026-09-03: per-company, per-courier API credentials entered via the
-- Account Setup tab on /dashboard/courier-booking, instead of Vercel env
-- vars — see db/2026-09-03-courier-account-setup.sql for the full context
-- comment and src/lib/couriers/credentials.ts for the per-courier field
-- schema and the encrypt/decrypt + env-var-fallback logic.
CREATE TABLE courier_credentials (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  courier      text NOT NULL CHECK (courier IN ('fedex', 'ups', 'aramex', 'delhivery', 'shiprocket', 'dhl', 'bluedart')),
  secrets_enc  jsonb NOT NULL DEFAULT '{}',
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   uuid REFERENCES employees(id),
  UNIQUE (company_id, courier)
);
CREATE INDEX idx_courier_credentials_company ON courier_credentials(company_id);

-- 2026-09-04: EGS-integration round — Pickup Request scheduling (internal
-- request log only, NOT a live courier pickup API call — see
-- db/2026-09-04-egs-integration-pickup-and-cancel.sql's header comment).
CREATE TABLE courier_pickup_requests (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  courier                 text NOT NULL CHECK (courier IN ('fedex', 'ups', 'aramex', 'delhivery', 'shiprocket', 'dhl', 'bluedart')),
  pickup_address          text NOT NULL,
  booking_date            date NOT NULL,
  scheduled_pickup_date   date NOT NULL,
  status                  text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'confirmed', 'cancelled')),
  remark                  text,
  request_payload         jsonb,
  response_payload        jsonb,
  created_by_employee_id  uuid REFERENCES employees(id),
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_courier_pickup_requests_company ON courier_pickup_requests(company_id);
CREATE INDEX idx_courier_pickup_requests_courier ON courier_pickup_requests(courier);
CREATE INDEX idx_courier_pickup_requests_date    ON courier_pickup_requests(scheduled_pickup_date);

CREATE TABLE courier_pickup_request_awbs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pickup_request_id   uuid NOT NULL REFERENCES courier_pickup_requests(id),
  order_shipment_id   uuid NOT NULL REFERENCES order_shipments(id),
  UNIQUE (order_shipment_id)
);
CREATE INDEX idx_pickup_request_awbs_request  ON courier_pickup_request_awbs(pickup_request_id);
CREATE INDEX idx_pickup_request_awbs_shipment ON courier_pickup_request_awbs(order_shipment_id);

-- 2026-09-15 — "kuch kuch courier me shipment bhejne se pehle wallet
-- recharge karna padta hai phir baad me adjust hota hai jab uska invoice
-- aata hai": prepaid courier wallets (FedEx/UPS/Delhivery-style). Money
-- goes IN before shipments fly (recharge), invoices later consume it, and
-- the balance must stay >= 0 before a wallet payment is allowed. See
-- db/2026-09-15-courier-wallet.sql for the full design rationale — in
-- particular why consumes deliberately DON'T insert into
-- bill_pass_register_payments (that table means bank money left; a wallet
-- consume never touched the bank) and why wallet_paid is set explicitly
-- by the app instead of a trigger.
CREATE TABLE party_wallet_txns (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  party_id       uuid NOT NULL REFERENCES parties(id),
  txn_type       text NOT NULL CHECK (txn_type IN ('recharge', 'consume', 'refund')),
  direction      text NOT NULL CHECK (direction IN ('in', 'out')),
  amount         numeric(14,2) NOT NULL CHECK (amount > 0),
  txn_date       date NOT NULL,
  payment_mode   text,
  reference_no   text,
  remark         text,
  bill_pass_register_id uuid REFERENCES bill_pass_register(id) ON DELETE SET NULL,
  entered_by     uuid REFERENCES employees(id),
  entered_on     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_party_wallet_company_party ON party_wallet_txns(company_id, party_id, txn_date);
CREATE INDEX idx_party_wallet_bill ON party_wallet_txns(bill_pass_register_id) WHERE bill_pass_register_id IS NOT NULL;
CREATE UNIQUE INDEX uq_party_wallet_bill_consume
  ON party_wallet_txns(bill_pass_register_id)
  WHERE txn_type = 'consume' AND bill_pass_register_id IS NOT NULL;

-- =============================================================================
-- SECTION 17c — FREIGHT COST ESTIMATOR (Gap 5 part 1 of the 5-gaps plan)
-- 2026-08-20 — see claude/five-gaps-implementation-plan-2026-08-20.md and
-- db/2026-08-20-freight-rate-card-and-estimator.sql for full reasoning.
-- Manually-maintained rate card (no courier API — covers Aramex/On Point
-- Express, unlike ShipGlobal above which has zero pricing logic) + saved
-- estimates, optionally linked to an order.
-- =============================================================================
CREATE TABLE courier_rate_cards (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  courier_name            text NOT NULL,
  zone_label              text NOT NULL,
  min_weight_kg           numeric(10,3) NOT NULL DEFAULT 0,
  max_weight_kg           numeric(10,3) NOT NULL,
  base_rate               numeric(14,2) NOT NULL DEFAULT 0,
  rate_per_kg             numeric(14,2) NOT NULL DEFAULT 0,
  fuel_surcharge_pct      numeric(6,3) NOT NULL DEFAULT 0,
  other_charges           numeric(14,2) NOT NULL DEFAULT 0,
  currency                text NOT NULL DEFAULT 'INR',
  remark                  text,
  entered_by_employee_id  uuid REFERENCES employees(id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (min_weight_kg >= 0),
  CHECK (max_weight_kg > min_weight_kg)
);
CREATE INDEX idx_courier_rate_cards_lookup ON courier_rate_cards(company_id, courier_name, zone_label);

CREATE TABLE freight_cost_estimates (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  order_id                uuid REFERENCES orders(id) ON DELETE SET NULL,
  courier_name            text NOT NULL,
  zone_label              text NOT NULL,
  weight_kg               numeric(10,3) NOT NULL CHECK (weight_kg > 0),
  base_rate               numeric(14,2) NOT NULL,
  weight_charge           numeric(14,2) NOT NULL,
  fuel_surcharge_amt      numeric(14,2) NOT NULL,
  other_charges           numeric(14,2) NOT NULL,
  estimated_total         numeric(14,2) NOT NULL,
  currency                text NOT NULL DEFAULT 'INR',
  rate_card_id            uuid REFERENCES courier_rate_cards(id) ON DELETE SET NULL,
  remark                  text,
  created_by_employee_id  uuid REFERENCES employees(id),
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_freight_cost_estimates_company ON freight_cost_estimates(company_id);
CREATE INDEX idx_freight_cost_estimates_order   ON freight_cost_estimates(order_id);

-- =============================================================================
-- SECTION 17d - BANK & CARD RECONCILIATION (2026-09-17)
-- User's ask: "bank recolantions ke liye jese jo account add hoyega bank ka
-- agar uske alava bhi koi dusra account ho jisme pese aate ho to kese hoyega
-- us bank statement upload karne ka option ho or vo auto metic ye cler kar
-- de ki itna paisa is store se aaya" + "sath me ese hi ek se jyada credit
-- card bhi add karne ka option ho" + "statement kesa bhi ho auto adjust
-- kare collom vagera sabhi" + "har mahine statement dalae ya daily duplicate
-- entry nhi hoye". Full rationale + sanity checks:
-- db/2026-09-17-bank-recon.sql. Screen: /dashboard/bank-recon
-- (capability bank_recon - Finance/Admin/MD).
--
-- THE INVARIANT: matching only writes bank_recon_links + the statement
-- line's own link columns. bill_pass_register / internal_expenses / orders
-- are never modified by this module - "purane payment ko distrub nahi kare"
-- cuts both ways (link AND unlink are equally safe).
-- =============================================================================

-- The REGISTRY of bank accounts and credit cards (any number per company).
-- account_type: 'bank' | 'card'. company_share_pct splits a joint/personal
-- account across companies (NULL = 100%). statement_kind is reserved for
-- future direct feeds - today every account is 'upload'.
CREATE TABLE bank_recon_accounts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  account_type      text NOT NULL DEFAULT 'bank' CHECK (account_type IN ('bank', 'card')),
  account_name      text NOT NULL,
  bank_name         text,
  account_number    text,
  card_label        text,
  statement_kind    text NOT NULL DEFAULT 'upload',
  company_share_pct numeric(5,2) CHECK (company_share_pct IS NULL OR (company_share_pct > 0 AND company_share_pct <= 100)),
  opening_balance   numeric(14,2),
  active            boolean NOT NULL DEFAULT true,
  notes             text,
  created_by_employee_id uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_bank_recon_accounts_company ON bank_recon_accounts(company_id) WHERE active;

-- bank_statement_lines EXTENDED (columns added via ALTER in the migration,
-- mirrored here as indexes for documentation): recon_account_id,
-- recon_status (unmatched/suggested/linked), linked_party_id, linked_store_id,
-- linked_bill_id, linked_order_id, linked_reference, linked_at,
-- linked_by_employee_id, match_method, import_fingerprint, imported_batch_id.
-- Legacy rows (recon_account_id IS NULL, from the old PNB CSV-upload flow)
-- are stamped recon_status='linked' by the migration so they never look
-- pending. Dedupe fingerprint: UTR/ref-no when present, else
-- (account, date, +/-amount, 8-char narration stem) - two same-day same-
-- amount payments to one vendor have different UTRs so both import; a
-- re-uploaded file fingerprint-matches every row and imports nothing.

-- The recon columns themselves (2026-09-17) — the CREATE TABLE above predates
-- the recon migration, so a fresh apply needs these ALTERs before the indexes
-- below can exist:
ALTER TABLE bank_statement_lines
  ADD COLUMN recon_account_id uuid REFERENCES bank_recon_accounts(id);
ALTER TABLE bank_statement_lines
  ADD COLUMN recon_status text NOT NULL DEFAULT 'unmatched';
ALTER TABLE bank_statement_lines
  ADD COLUMN linked_party_id uuid REFERENCES parties(id);
ALTER TABLE bank_statement_lines
  ADD COLUMN linked_store_id uuid REFERENCES stores(id);
ALTER TABLE bank_statement_lines
  ADD COLUMN linked_bill_id uuid;         -- bill_pass_register.id (no FK on purpose: links must survive bill merges)
ALTER TABLE bank_statement_lines
  ADD COLUMN linked_order_id uuid REFERENCES orders(id);
ALTER TABLE bank_statement_lines
  ADD COLUMN linked_reference text;       -- human-readable "what this matched to"
ALTER TABLE bank_statement_lines
  ADD COLUMN linked_at timestamptz;
ALTER TABLE bank_statement_lines
  ADD COLUMN linked_by_employee_id uuid REFERENCES employees(id);
ALTER TABLE bank_statement_lines
  ADD COLUMN match_method text;           -- utr | order_no | invoice_no | party_name | amount_month | verified
ALTER TABLE bank_statement_lines
  ADD COLUMN import_fingerprint text;     -- dedupe key (see migration header)
ALTER TABLE bank_statement_lines
  ADD COLUMN imported_batch_id uuid;      -- groups one upload
CREATE INDEX idx_bank_stmt_account_status ON bank_statement_lines(recon_account_id, recon_status);
CREATE INDEX idx_bank_stmt_fingerprint ON bank_statement_lines(import_fingerprint) WHERE import_fingerprint IS NOT NULL;

-- One verified/matched link per statement line. Audit-only - deleting a
-- link touches nothing outside this module. target_id is the target row's
-- uuid, or 'party:<uuid>' for party-only suggestions (no bill exists yet);
-- linked_bill_id on the statement line has NO FK on purpose so links
-- survive bill merges (which re-point/zero bill rows). Verified links from
-- the dialog stamp verified_by_employee_id; auto-matched links leave it
-- NULL until the user clicks Verify ("check and verify karte hi payment
-- reference auto link ho jaye").
CREATE TABLE bank_recon_links (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  statement_line_id uuid NOT NULL REFERENCES bank_statement_lines(id) ON DELETE CASCADE,
  target_type       text NOT NULL CHECK (target_type IN ('bill_payment', 'salary_payment', 'card_expense', 'order_sale', 'expense', 'unmatched')),
  target_id         text NOT NULL,
  target_label      text NOT NULL,
  target_company_id uuid,
  matched_amount    numeric(14,2),
  match_method      text NOT NULL DEFAULT 'verified',
  match_score       numeric(5,1),
  verified_by_employee_id uuid REFERENCES employees(id),
  verified_at       timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_bank_recon_links_line ON bank_recon_links(statement_line_id);
CREATE INDEX idx_bank_recon_links_target ON bank_recon_links(target_type, target_id);

-- Per-account LEARNED column mapping (the bank's own header text -> recon
-- field) - the second upload of the same bank parses silently, whatever
-- its column naming ("collom vagera sabhi").
CREATE TABLE bank_statement_columns (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES bank_recon_accounts(id) ON DELETE CASCADE,
  file_header text NOT NULL,
  maps_to     text NOT NULL CHECK (maps_to IN ('txn_date','description','ref_no','withdrawal','deposit','balance','cheque_no')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
-- Postgres: table-level UNIQUE can't take an expression (42601 "syntax
-- error at or near (") - expression uniqueness must be its own index.
CREATE UNIQUE INDEX uq_bank_statement_columns_header
  ON bank_statement_columns(account_id, lower(file_header));



-- ============================================================================
-- SECTION 17i — COMPANION / CSB FILINGS / VENDOR ASSIGNMENTS / STOCK-OUT LINKS
-- Folded from db/2026-09-05-ai-companion-live.sql,
-- db/2026-09-05-ai-companion-refinements.sql, db/2026-08-14-csb-filings.sql,
-- db/2026-09-08-order-address-fields-and-vendor-assignments.sql,
-- db/2026-08-17-stock-out-order-links.sql. RLS policies live only in the
-- migrations (schema.sql never carried them — see its enable-RLS migration).
-- ============================================================================

-- 2026-09-05: per-employee AI companion switch + display name.
ALTER TABLE employees
  ADD COLUMN companion_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE employees
  ADD COLUMN companion_name text;

-- 2026-09-30: per-employee Telegram DM destination for punch in/out
-- notifications (folded from db/2026-09-30c-employee-telegram-chat-id.sql)
-- — the attendance page's self-serve connect flow writes it by reading the
-- employee's own /start deep-link payload out of the bot's getUpdates
-- queue. NULL = not connected; telegram-notify.ts then skips (and logs)
-- that employee. Same role employees.whatsapp_no played for the (now
-- retired) WhatsApp punch channel.
ALTER TABLE employees
  ADD COLUMN telegram_chat_id text;

-- One row per reaction the companion should show (written server-side only).
CREATE TABLE companion_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id   uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  event_type    text NOT NULL, -- 'order_placed' | 'task_assigned' | 'return_processed' | 'shipment_booked' | 'attendance_marked'
  message       text NOT NULL, -- fully-formed display text
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_companion_events_employee_created ON companion_events(employee_id, created_at);

-- Companion character image override (single row, id='default').
CREATE TABLE companion_character_image (
  id text PRIMARY KEY DEFAULT 'default',
  image_url text NOT NULL,
  prompt text,
  generated_at timestamptz NOT NULL DEFAULT now(),
  generated_by uuid REFERENCES employees(id) ON DELETE SET NULL
);

-- CSB-V customs filing register (2026-08-14; see the migration header for
-- the full column-by-column provenance from NYKO_MART_Output.xlsx).
CREATE TABLE csb_filings (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  csb_number             text NOT NULL UNIQUE,
  exchange_rate          numeric(10,4),
  total_taxable_value    numeric(14,2),
  taxable_value_currency text,
  fob_value_inr          numeric(14,2),
  filing_date            date,
  egm_number             text,
  egm_date               date,
  hawb_number            text,
  invoice_no             text,
  invoice_date           date,
  entry_by_employee_id   uuid REFERENCES employees(id),
  created_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_csb_filings_invoice_no ON csb_filings (invoice_no);
CREATE INDEX idx_csb_filings_hawb_number ON csb_filings (hawb_number);

-- Multi-cycle vendor assign/receive history (2026-09-08).
CREATE TABLE order_vendor_assignments (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id                uuid NOT NULL REFERENCES orders(id),
  cycle_no                integer NOT NULL,
  party_id                uuid NOT NULL REFERENCES parties(id),
  assigned_date           date NOT NULL,
  received_date           date,
  remark                  text,
  created_by_employee_id  uuid REFERENCES employees(id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (cycle_no > 0),
  UNIQUE (order_id, cycle_no)
);
CREATE INDEX idx_order_vendor_assignments_order ON order_vendor_assignments(order_id);
CREATE INDEX idx_order_vendor_assignments_party ON order_vendor_assignments(party_id);

-- Optional order link for raw-material Stock Out / Material OUT Chalan
-- lines (2026-08-17) — many-to-many, one movement can cover many orders.
CREATE TABLE stock_out_order_links (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stock_out_id  uuid NOT NULL REFERENCES stock_out(id) ON DELETE CASCADE,
  order_id      uuid NOT NULL REFERENCES orders(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (stock_out_id, order_id)
);
CREATE INDEX idx_stock_out_order_links_stock_out ON stock_out_order_links(stock_out_id);
CREATE INDEX idx_stock_out_order_links_order ON stock_out_order_links(order_id);


-- ============================================================================
-- SECTION 17e — P&L VIEWS, FINAL SHAPES (2026-09-19 fold-back)
-- pl_dashboard_by_company_view / pl_dashboard_by_month_view are DEFINED
-- here, not in section 12, because their CTEs join etsy_ledger_lines /
-- ebay/amazon lines / bank_recon_links (sections 15/17) — a fresh apply
-- failed on them at their old position. Shapes: company view per
-- db/2026-09-17b-pl-usd-and-company-month.sql (total_sale_value_usd
-- appended); month view per db/2026-09-18-pl-month-per-company.sql
-- (PER-COMPANY rows, round 9).
-- ============================================================================

-- 2026-11-17 — DROP before CREATE: an existing deployment's view can have the
-- same columns in a different order, and CREATE OR REPLACE then fails with
-- 42P16 ("cannot change name of view column …"). Dropping first makes a
-- re-run deterministic; nothing else depends on this view.
DROP VIEW IF EXISTS pl_dashboard_by_company_view CASCADE;
CREATE VIEW pl_dashboard_by_company_view AS
WITH order_refund_totals AS (
  SELECT order_id,
    SUM(refund_amount_inr) AS refund_total_inr,
    SUM(refund_amount_usd) AS refund_total_usd
  FROM order_refunds
  GROUP BY order_id
),
courier_agg AS (
  SELECT o.company_id,
    SUM(COALESCE(fn.net_shipping_amt, 0)) FILTER (WHERE o.status <> 'Cancelled') AS courier_net_inr,
    SUM(COALESCE(dn.net_duty_amt, 0))     FILTER (WHERE o.status <> 'Cancelled') AS duty_net_inr
  FROM orders o
  LEFT JOIN freight_awb_net_view fn ON fn.order_id = o.id
  LEFT JOIN duty_awb_net_view   dn ON dn.order_id = o.id
  WHERE o.status <> 'Cancelled'
  GROUP BY o.company_id
),
order_agg AS (
  SELECT o.company_id,
    SUM(o.order_value_inr - COALESCE(ort.refund_total_inr, 0)) FILTER (WHERE o.status <> 'Cancelled') AS total_sale_value_inr,
    SUM(o.order_value_usd - COALESCE(ort.refund_total_usd, 0)) FILTER (WHERE o.status <> 'Cancelled') AS total_sale_value_usd,
    SUM(COALESCE(fn.net_shipping_amt,0) + COALESCE(dn.net_duty_amt,0)) FILTER (WHERE o.status <> 'Cancelled') AS order_expenses_inr
  FROM orders o
  LEFT JOIN freight_awb_net_view fn ON fn.order_id = o.id
  LEFT JOIN duty_awb_net_view   dn ON dn.order_id = o.id
  LEFT JOIN order_refund_totals ort ON ort.order_id = o.id
  WHERE o.status <> 'Cancelled'
  GROUP BY o.company_id
),
purchase_agg AS (
  SELECT company_id, SUM(g_total_plus_gst) AS purchase_expenses_gross_inr
  FROM purchase_bills
  WHERE company_id IS NOT NULL
  GROUP BY company_id
),
purchase_adjustments AS (
  SELECT bpr.company_id, SUM(a.amount) AS adjustment_total_inr
  FROM bill_pass_register_adjustments a
  JOIN bill_pass_register bpr ON bpr.id = a.bill_pass_register_id
  WHERE bpr.source = 'purchase_bill'
  GROUP BY bpr.company_id
),
washing_agg AS (
  SELECT company_id, SUM(COALESCE(amount, 0) + COALESCE(debit_charges, 0)) AS washing_inr
  FROM washing_entries
  GROUP BY company_id
),
etsy_fee_by_order AS (
  SELECT o.id AS order_id, SUM(-COALESCE(e.fees_and_taxes, 0)) AS fees_inr
  FROM orders o
  JOIN etsy_ledger_lines e
    ON e.company_id = o.company_id
   AND e.order_number = btrim(regexp_replace(o.marketplace_order_no, '^\s*#+', ''))
  WHERE o.status <> 'Cancelled'
  GROUP BY o.id
),
ebay_fee_by_order AS (
  SELECT o.id AS order_id,
    SUM(COALESCE(b.total_amount, 0) * ru.rate_to_inr) AS fees_inr
  FROM orders o
  JOIN ebay_tax_invoice_lines b
    ON b.company_id = o.company_id
   AND b.order_number = btrim(regexp_replace(o.marketplace_order_no, '^\s*#+', ''))
  LEFT JOIN LATERAL get_official_rate_as_of(COALESCE(b.currency, 'USD'), COALESCE(b.txn_date, o.order_date, CURRENT_DATE)) ru ON true
  WHERE o.status <> 'Cancelled'
  GROUP BY o.id
),
amazon_fee_by_order AS (
  SELECT o.id AS order_id,
    SUM(COALESCE(a.amazon_fees, 0) * ra.rate_to_inr) AS fees_inr
  FROM orders o
  JOIN amazon_transactions a
    ON a.company_id = o.company_id
   AND a.order_id = btrim(regexp_replace(o.marketplace_order_no, '^\s*#+', ''))
  LEFT JOIN LATERAL get_official_rate_as_of(COALESCE(a.currency, 'USD'), COALESCE(a.txn_date, o.order_date, CURRENT_DATE)) ra ON true
  WHERE o.status <> 'Cancelled'
  GROUP BY o.id
),
marketplace_fee_totals AS (
  SELECT o.company_id,
    SUM(COALESCE(e.fees_inr, 0) + COALESCE(b.fees_inr, 0) + COALESCE(a.fees_inr, 0)) AS fees_matched_inr
  FROM orders o
  LEFT JOIN etsy_fee_by_order e    ON e.order_id = o.id
  LEFT JOIN ebay_fee_by_order b    ON b.order_id = o.id
  LEFT JOIN amazon_fee_by_order a  ON a.order_id = o.id
  WHERE o.status <> 'Cancelled'
    AND (e.order_id IS NOT NULL OR b.order_id IS NOT NULL OR a.order_id IS NOT NULL)
  GROUP BY o.company_id
),
bank_inflow AS (
  SELECT bsl.company_id,
    SUM(COALESCE(bsl.cr_amount, 0)) AS inflow_inr
  FROM bank_statement_lines bsl
  JOIN bank_recon_links brl ON brl.statement_line_id = bsl.id
  WHERE bsl.cr_amount IS NOT NULL
    AND brl.target_type IN ('order_sale', 'bill_payment', 'expense', 'salary_payment', 'card_expense')
  GROUP BY bsl.company_id
),
historical_agg AS (
  SELECT company_id,
    SUM(total_value_inr) AS hist_sale_inr,
    SUM(sale_value_usd) AS hist_sale_usd,
    SUM(total_expenses_inr) AS hist_expense_inr
  FROM sale_profit_ledger
  WHERE order_id IS NULL
  GROUP BY company_id
),
combined AS (
  SELECT
    c.id AS company_id, c.name AS company_name,
    COALESCE(oa.total_sale_value_inr,0) + COALESCE(ha.hist_sale_inr,0) AS total_sale_value_inr,
    COALESCE(oa.total_sale_value_usd,0) + COALESCE(ha.hist_sale_usd,0) AS total_sale_value_usd,
    COALESCE(oa.order_expenses_inr,0)
      + (COALESCE(pa.purchase_expenses_gross_inr,0) - COALESCE(padj.adjustment_total_inr,0))
      + COALESCE(wa.washing_inr, 0)
      + COALESCE(ha.hist_expense_inr,0) AS total_expenses_inr,
    COALESCE(ca.courier_net_inr, 0)             AS expense_courier_inr,
    COALESCE(ca.duty_net_inr, 0)                AS expense_duty_inr,
    COALESCE(pa.purchase_expenses_gross_inr, 0) AS expense_purchase_inr,
    -COALESCE(padj.adjustment_total_inr, 0)     AS expense_purchase_adjustments_inr,
    COALESCE(wa.washing_inr, 0)                 AS expense_washing_inr,
    COALESCE(ha.hist_expense_inr, 0)            AS expense_historical_inr,
    COALESCE(mf.fees_matched_inr, 0)            AS portal_fees_matched_inr,
    COALESCE(bi.inflow_inr, 0)                  AS bank_inflow_inr
  FROM companies c
  LEFT JOIN order_agg oa              ON oa.company_id = c.id
  LEFT JOIN purchase_agg pa           ON pa.company_id = c.id
  LEFT JOIN purchase_adjustments padj ON padj.company_id = c.id
  LEFT JOIN washing_agg wa            ON wa.company_id = c.id
  LEFT JOIN marketplace_fee_totals mf ON mf.company_id = c.id
  LEFT JOIN historical_agg ha         ON ha.company_id = c.id
  LEFT JOIN courier_agg ca            ON ca.company_id = c.id
  LEFT JOIN bank_inflow bi            ON bi.company_id = c.id
)
SELECT
  combined.company_id, company_name,
  total_sale_value_inr,
  total_expenses_inr,
  (total_sale_value_inr - total_expenses_inr)                          AS net_total_value,
  (total_sale_value_inr * 0.25)                                        AS portal_expenses_25pct,
  CASE WHEN portal_fees_matched_inr > 0 THEN portal_fees_matched_inr
       ELSE (total_sale_value_inr * 0.25) END                          AS portal_expense_effective_inr,
  ((total_sale_value_inr - total_expenses_inr)
     - CASE WHEN portal_fees_matched_inr > 0 THEN portal_fees_matched_inr
            ELSE (total_sale_value_inr * 0.25) END)                    AS net_earn,
  (((total_sale_value_inr - total_expenses_inr)
     - CASE WHEN portal_fees_matched_inr > 0 THEN portal_fees_matched_inr
            ELSE (total_sale_value_inr * 0.25) END) / NULLIF(total_sale_value_inr, 0)) AS profit_pct,
  COALESCE(ie.total_internal_expenses_inr, 0) AS total_internal_expenses_inr,
  (((total_sale_value_inr - total_expenses_inr)
     - CASE WHEN portal_fees_matched_inr > 0 THEN portal_fees_matched_inr
            ELSE (total_sale_value_inr * 0.25) END)
     - COALESCE(ie.total_internal_expenses_inr, 0)) AS net_earn_after_overhead,
  expense_courier_inr,
  expense_duty_inr,
  expense_purchase_inr,
  expense_purchase_adjustments_inr,
  expense_washing_inr,
  expense_historical_inr,
  portal_fees_matched_inr,
  bank_inflow_inr,
  total_sale_value_usd                                                  -- 2026-09-17 (evening): NEW, appended last
FROM combined
LEFT JOIN (
  SELECT company_id, SUM(amount_inr) AS total_internal_expenses_inr
  FROM internal_expenses
  WHERE category <> 'Office Asset'
  GROUP BY company_id
) ie ON ie.company_id = combined.company_id;
COMMENT ON VIEW pl_dashboard_by_company_view IS
  '2026-09-17 (evening): + total_sale_value_usd (appended last — same netting as the INR column, '
  'via orders.order_value_usd / order_refunds.refund_amount_usd / sale_profit_ledger.sale_value_usd). '
  'History: see pl_dashboard_by_month_view''s comment for everything before this.';

DROP VIEW IF EXISTS pl_dashboard_by_month_view;


CREATE OR REPLACE VIEW pl_dashboard_by_month_view AS
WITH months AS (
  SELECT company_id, date_trunc('month', order_date)::date AS month
  FROM orders WHERE status <> 'Cancelled'
  UNION
  SELECT company_id, date_trunc('month', vendor_invoice_date)::date FROM purchase_bills WHERE vendor_invoice_date IS NOT NULL
  UNION
  SELECT company_id, date_trunc('month', chalan_date)::date FROM washing_entries
  UNION
  SELECT company_id, date_trunc('month', invoice_date)::date FROM sale_profit_ledger WHERE order_id IS NULL AND invoice_date IS NOT NULL
  UNION
  SELECT company_id, date_trunc('month', expense_date)::date FROM internal_expenses WHERE category <> 'Office Asset'
),
order_refund_totals AS (
  SELECT order_id, SUM(refund_amount_inr) AS refund_total_inr, SUM(refund_amount_usd) AS refund_total_usd
  FROM order_refunds
  GROUP BY order_id
),
courier_agg AS (
  SELECT o.company_id,
    date_trunc('month', o.order_date)::date AS month,
    SUM(COALESCE(fn.net_shipping_amt, 0)) AS courier_net_inr,
    SUM(COALESCE(dn.net_duty_amt, 0))     AS duty_net_inr
  FROM orders o
  LEFT JOIN freight_awb_net_view fn ON fn.order_id = o.id
  LEFT JOIN duty_awb_net_view   dn ON dn.order_id = o.id
  WHERE o.status <> 'Cancelled'
  GROUP BY o.company_id, date_trunc('month', o.order_date)
),
order_agg AS (
  SELECT o.company_id,
    date_trunc('month', o.order_date)::date AS month,
    SUM(o.order_value_inr - COALESCE(ort.refund_total_inr, 0))         AS sale_inr,
    SUM(o.order_value_usd - COALESCE(ort.refund_total_usd, 0))         AS sale_usd,
    SUM(COALESCE(fn.net_shipping_amt,0) + COALESCE(dn.net_duty_amt,0)) AS order_expense_inr
  FROM orders o
  LEFT JOIN freight_awb_net_view fn ON fn.order_id = o.id
  LEFT JOIN duty_awb_net_view   dn ON dn.order_id = o.id
  LEFT JOIN order_refund_totals ort ON ort.order_id = o.id
  WHERE o.status <> 'Cancelled'
  GROUP BY o.company_id, date_trunc('month', o.order_date)
),
purchase_agg AS (
  SELECT company_id, date_trunc('month', vendor_invoice_date)::date AS month, SUM(g_total_plus_gst) AS purchase_expense_gross_inr
  FROM purchase_bills
  WHERE vendor_invoice_date IS NOT NULL
  GROUP BY company_id, date_trunc('month', vendor_invoice_date)
),
purchase_adjustments AS (
  SELECT bpr.company_id, date_trunc('month', bpr.invoice_date)::date AS month, SUM(a.amount) AS adjustment_total_inr
  FROM bill_pass_register_adjustments a
  JOIN bill_pass_register bpr ON bpr.id = a.bill_pass_register_id
  WHERE bpr.source = 'purchase_bill' AND bpr.invoice_date IS NOT NULL
  GROUP BY bpr.company_id, date_trunc('month', bpr.invoice_date)
),
washing_agg AS (
  SELECT company_id, date_trunc('month', chalan_date)::date AS month,
    SUM(COALESCE(amount, 0) + COALESCE(debit_charges, 0)) AS washing_inr
  FROM washing_entries
  GROUP BY company_id, date_trunc('month', chalan_date)
),
etsy_fee_by_order AS (
  SELECT o.id AS order_id,
    o.company_id,
    date_trunc('month', o.order_date)::date AS month,
    SUM(-COALESCE(e.fees_and_taxes, 0)) AS fees_inr
  FROM orders o
  JOIN etsy_ledger_lines e
    ON e.company_id = o.company_id
   AND e.order_number = btrim(regexp_replace(o.marketplace_order_no, '^\s*#+', ''))
  WHERE o.status <> 'Cancelled'
  GROUP BY o.id, o.company_id, date_trunc('month', o.order_date)
),
ebay_fee_by_order AS (
  SELECT o.id AS order_id,
    o.company_id,
    date_trunc('month', o.order_date)::date AS month,
    SUM(COALESCE(b.total_amount, 0) * ru.rate_to_inr) AS fees_inr
  FROM orders o
  JOIN ebay_tax_invoice_lines b
    ON b.company_id = o.company_id
   AND b.order_number = btrim(regexp_replace(o.marketplace_order_no, '^\s*#+', ''))
  LEFT JOIN LATERAL get_official_rate_as_of(COALESCE(b.currency, 'USD'), COALESCE(b.txn_date, o.order_date, CURRENT_DATE)) ru ON true
  WHERE o.status <> 'Cancelled'
  GROUP BY o.id, o.company_id, date_trunc('month', o.order_date)
),
amazon_fee_by_order AS (
  SELECT o.id AS order_id,
    o.company_id,
    date_trunc('month', o.order_date)::date AS month,
    SUM(COALESCE(a.amazon_fees, 0) * ra.rate_to_inr) AS fees_inr
  FROM orders o
  JOIN amazon_transactions a
    ON a.company_id = o.company_id
   AND a.order_id = btrim(regexp_replace(o.marketplace_order_no, '^\s*#+', ''))
  LEFT JOIN LATERAL get_official_rate_as_of(COALESCE(a.currency, 'USD'), COALESCE(a.txn_date, o.order_date, CURRENT_DATE)) ra ON true
  WHERE o.status <> 'Cancelled'
  GROUP BY o.id, o.company_id, date_trunc('month', o.order_date)
),
marketplace_fee_totals AS (
  SELECT om.company_id, om.month,
    SUM(COALESCE(e.fees_inr, 0) + COALESCE(b.fees_inr, 0) + COALESCE(a.fees_inr, 0)) AS fees_matched_inr
  FROM (
    SELECT DISTINCT o.company_id, o.id, date_trunc('month', o.order_date)::date AS month
    FROM orders o
    WHERE o.status <> 'Cancelled'
  ) om
  LEFT JOIN etsy_fee_by_order e    ON e.order_id = om.id
  LEFT JOIN ebay_fee_by_order b    ON b.order_id = om.id
  LEFT JOIN amazon_fee_by_order a  ON a.order_id = om.id
  WHERE e.order_id IS NOT NULL OR b.order_id IS NOT NULL OR a.order_id IS NOT NULL
  GROUP BY om.company_id, om.month
),
bank_inflow AS (
  SELECT bsl.company_id,
    date_trunc('month', bsl.txn_date)::date AS month,
    SUM(COALESCE(bsl.cr_amount, 0)) AS inflow_inr
  FROM bank_statement_lines bsl
  JOIN bank_recon_links brl ON brl.statement_line_id = bsl.id
  WHERE bsl.cr_amount IS NOT NULL AND bsl.txn_date IS NOT NULL
    AND brl.target_type IN ('order_sale', 'bill_payment', 'expense', 'salary_payment', 'card_expense')
  GROUP BY bsl.company_id, date_trunc('month', bsl.txn_date)
),
historical_agg AS (
  SELECT company_id, date_trunc('month', invoice_date)::date AS month,
    SUM(total_value_inr) AS hist_sale_inr, SUM(sale_value_usd) AS hist_sale_usd, SUM(total_expenses_inr) AS hist_expense_inr
  FROM sale_profit_ledger
  WHERE order_id IS NULL AND invoice_date IS NOT NULL
  GROUP BY company_id, date_trunc('month', invoice_date)
),
expense_agg AS (
  SELECT company_id, date_trunc('month', expense_date)::date AS month, SUM(amount_inr) AS total_internal_expenses_inr
  FROM internal_expenses
  WHERE category <> 'Office Asset'
  GROUP BY company_id, date_trunc('month', expense_date)
),
combined AS (
  SELECT
    m.company_id,
    m.month,
    COALESCE(oa.sale_inr, 0) + COALESCE(ha.hist_sale_inr, 0) AS total_sale_value_inr,
    COALESCE(oa.sale_usd, 0) + COALESCE(ha.hist_sale_usd, 0) AS total_sale_value_usd,
    COALESCE(oa.order_expense_inr, 0)
      + (COALESCE(pa.purchase_expense_gross_inr, 0) - COALESCE(padj.adjustment_total_inr, 0))
      + COALESCE(wa.washing_inr, 0)
      + COALESCE(ha.hist_expense_inr, 0) AS total_expenses_inr,
    COALESCE(ca.courier_net_inr, 0)   AS expense_courier_inr,
    COALESCE(ca.duty_net_inr, 0)      AS expense_duty_inr,
    COALESCE(pa.purchase_expense_gross_inr, 0) AS expense_purchase_inr,
    -COALESCE(padj.adjustment_total_inr, 0)    AS expense_purchase_adjustments_inr,
    COALESCE(wa.washing_inr, 0)                AS expense_washing_inr,
    COALESCE(ha.hist_expense_inr, 0)           AS expense_historical_inr,
    COALESCE(mf.fees_matched_inr, 0)           AS portal_fees_matched_inr,
    COALESCE(bi.inflow_inr, 0)                 AS bank_inflow_inr
  FROM (SELECT DISTINCT company_id, month FROM months) m
  LEFT JOIN order_agg oa              ON oa.company_id = m.company_id AND oa.month = m.month
  LEFT JOIN purchase_agg pa           ON pa.company_id = m.company_id AND pa.month = m.month
  LEFT JOIN purchase_adjustments padj ON padj.company_id = m.company_id AND padj.month = m.month
  LEFT JOIN washing_agg wa            ON wa.company_id = m.company_id AND wa.month = m.month
  LEFT JOIN marketplace_fee_totals mf ON mf.company_id = m.company_id AND mf.month = m.month
  LEFT JOIN historical_agg ha         ON ha.company_id = m.company_id AND ha.month = m.month
  LEFT JOIN courier_agg ca            ON ca.company_id = m.company_id AND ca.month = m.month
  LEFT JOIN bank_inflow bi            ON bi.company_id = m.company_id AND bi.month = m.month
)
SELECT
  c.company_id,
  co.name AS company_name,
  c.month,
  c.total_sale_value_inr,
  c.total_sale_value_usd,
  c.total_expenses_inr,
  (c.total_sale_value_inr * 0.25) AS portal_expenses_25pct,
  CASE WHEN c.portal_fees_matched_inr > 0 THEN c.portal_fees_matched_inr
       ELSE (c.total_sale_value_inr * 0.25) END AS portal_expense_effective_inr,
  ((c.total_sale_value_inr - c.total_expenses_inr)
     - CASE WHEN c.portal_fees_matched_inr > 0 THEN c.portal_fees_matched_inr
            ELSE (c.total_sale_value_inr * 0.25) END) AS net_earn,
  (((c.total_sale_value_inr - c.total_expenses_inr)
     - CASE WHEN c.portal_fees_matched_inr > 0 THEN c.portal_fees_matched_inr
            ELSE (c.total_sale_value_inr * 0.25) END) / NULLIF(c.total_sale_value_inr, 0)) AS profit_pct,
  COALESCE(ea.total_internal_expenses_inr, 0) AS total_internal_expenses_inr,
  (((c.total_sale_value_inr - c.total_expenses_inr)
     - CASE WHEN c.portal_fees_matched_inr > 0 THEN c.portal_fees_matched_inr
            ELSE (c.total_sale_value_inr * 0.25) END)
     - COALESCE(ea.total_internal_expenses_inr, 0)) AS net_earn_after_overhead,
  c.expense_courier_inr,
  c.expense_duty_inr,
  c.expense_purchase_inr,
  c.expense_purchase_adjustments_inr,
  c.expense_washing_inr,
  c.expense_historical_inr,
  c.portal_fees_matched_inr,
  c.bank_inflow_inr
FROM combined c
LEFT JOIN companies co ON co.id = c.company_id
LEFT JOIN expense_agg ea ON ea.company_id = c.company_id AND ea.month = c.month
ORDER BY c.month DESC;
COMMENT ON VIEW pl_dashboard_by_month_view IS
  '2026-09-18: per-COMPANY month rows — every aggregation groups by company_id + month so the CRM page can '
  'filter P&L by Month through the company switcher (was: all companies merged into one row per month). '
  'Portal REAL-IF-KNOWN and net-of-CN courier/duty unchanged from 2026-09-17 (late).';

-- ============================================================================
-- SECTION 17f (2026-09-18, round 8) — P&L BY MARKETPLACE/STORE
-- pl_dashboard_by_store_view: per-store P&L incl. order-linked purchase and
-- washing costs. Folded from 2026-09-18-pl-by-marketplace-store.sql (as
-- extended by 2026-09-18c-pl-purchase-washing-order-linked.sql, which lives
-- at the repo root).
-- ============================================================================

-- ============================================================================
-- 1. pl_dashboard_by_store_view — append expense_purchase_inr / expense_washing_inr
-- ============================================================================
-- db/2026-09-19-pl-store-finance-purchase-cn-netting.sql (originally
-- db/2026-09-18-pl-by-marketplace-store.sql, extended
-- db/2026-09-18c-pl-purchase-washing-order-linked.sql) — "P&L by
-- Marketplace/Store" CRM tab, one row per store.
CREATE OR REPLACE VIEW pl_dashboard_by_store_view AS
WITH order_refund_totals AS (
  SELECT order_id,
    SUM(refund_amount_inr) AS refund_total_inr,
    SUM(refund_amount_usd) AS refund_total_usd
  FROM order_refunds
  GROUP BY order_id
),
courier_agg AS (
  SELECT o.store_id,
    SUM(COALESCE(fn.net_shipping_amt, 0)) AS courier_net_inr,
    SUM(COALESCE(dn.net_duty_amt, 0))     AS duty_net_inr
  FROM orders o
  LEFT JOIN freight_awb_net_view fn ON fn.order_id = o.id
  LEFT JOIN duty_awb_net_view   dn ON dn.order_id = o.id
  WHERE o.status <> 'Cancelled'
  GROUP BY o.store_id
),
order_agg AS (
  SELECT o.store_id,
    COUNT(*) AS order_count,
    SUM(o.order_value_inr - COALESCE(ort.refund_total_inr, 0)) AS total_sale_value_inr,
    SUM(o.order_value_usd - COALESCE(ort.refund_total_usd, 0)) AS total_sale_value_usd
  FROM orders o
  LEFT JOIN order_refund_totals ort ON ort.order_id = o.id
  WHERE o.status <> 'Cancelled'
  GROUP BY o.store_id
),
etsy_fee_by_order AS (
  SELECT o.id AS order_id, o.store_id, SUM(-COALESCE(e.fees_and_taxes, 0)) AS fees_inr
  FROM orders o
  JOIN etsy_ledger_lines e
    ON e.company_id = o.company_id
   AND e.order_number = btrim(regexp_replace(o.marketplace_order_no, '^\s*#+', ''))
  WHERE o.status <> 'Cancelled'
  GROUP BY o.id, o.store_id
),
ebay_fee_by_order AS (
  SELECT o.id AS order_id, o.store_id,
    SUM(COALESCE(b.total_amount, 0) * ru.rate_to_inr) AS fees_inr
  FROM orders o
  JOIN ebay_tax_invoice_lines b
    ON b.company_id = o.company_id
   AND b.order_number = btrim(regexp_replace(o.marketplace_order_no, '^\s*#+', ''))
  LEFT JOIN LATERAL get_official_rate_as_of(COALESCE(b.currency, 'USD'), COALESCE(b.txn_date, o.order_date, CURRENT_DATE)) ru ON true
  WHERE o.status <> 'Cancelled'
  GROUP BY o.id, o.store_id
),
amazon_fee_by_order AS (
  SELECT o.id AS order_id, o.store_id,
    SUM(COALESCE(a.amazon_fees, 0) * ra.rate_to_inr) AS fees_inr
  FROM orders o
  JOIN amazon_transactions a
    ON a.company_id = o.company_id
   AND a.order_id = btrim(regexp_replace(o.marketplace_order_no, '^\s*#+', ''))
  LEFT JOIN LATERAL get_official_rate_as_of(COALESCE(a.currency, 'USD'), COALESCE(a.txn_date, o.order_date, CURRENT_DATE)) ra ON true
  WHERE o.status <> 'Cancelled'
  GROUP BY o.id, o.store_id
),
marketplace_fee_totals AS (
  SELECT om.store_id,
    SUM(COALESCE(e.fees_inr, 0) + COALESCE(b.fees_inr, 0) + COALESCE(a.fees_inr, 0)) AS fees_matched_inr
  FROM (
    SELECT DISTINCT o.id, o.store_id FROM orders o WHERE o.status <> 'Cancelled'
  ) om
  LEFT JOIN etsy_fee_by_order e   ON e.order_id = om.id
  LEFT JOIN ebay_fee_by_order b   ON b.order_id = om.id
  LEFT JOIN amazon_fee_by_order a ON a.order_id = om.id
  WHERE e.order_id IS NOT NULL OR b.order_id IS NOT NULL OR a.order_id IS NOT NULL
  GROUP BY om.store_id
),
ad_spend_agg AS (
  SELECT store_id,
    SUM(spend_usd)   AS ad_spend_usd,
    SUM(budget_usd)  AS ad_budget_usd
  FROM store_ad_spend
  GROUP BY store_id
),
purchase_agg AS (
  SELECT o.store_id, SUM(pb.g_total_plus_gst) AS purchase_inr
  FROM purchase_bills pb
  JOIN orders o ON o.id = pb.order_id
  GROUP BY o.store_id
),
purchase_adjustments AS (
  SELECT o.store_id, SUM(a.amount) AS adjustment_total_inr
  FROM bill_pass_register_adjustments a
  JOIN bill_pass_register bpr ON bpr.id = a.bill_pass_register_id
  JOIN purchase_bills pb ON pb.id = bpr.source_id
  JOIN orders o ON o.id = pb.order_id
  WHERE bpr.source = 'purchase_bill'
  GROUP BY o.store_id
),
washing_agg AS (
  SELECT store_id, SUM(COALESCE(amount, 0) + COALESCE(debit_charges, 0)) AS washing_inr
  FROM washing_entries
  WHERE store_id IS NOT NULL
  GROUP BY store_id
),
combined AS (
  SELECT
    s.id AS store_id, s.name AS store_name, s.company_id, comp.name AS company_name,
    COALESCE(oa.order_count, 0)          AS order_count,
    COALESCE(oa.total_sale_value_inr, 0) AS total_sale_value_inr,
    COALESCE(oa.total_sale_value_usd, 0) AS total_sale_value_usd,
    COALESCE(ca.courier_net_inr, 0)      AS expense_courier_inr,
    COALESCE(ca.duty_net_inr, 0)         AS expense_duty_inr,
    COALESCE(mf.fees_matched_inr, 0)     AS portal_fees_matched_inr,
    COALESCE(ad.ad_spend_usd, 0)         AS ad_spend_usd,
    COALESCE(ad.ad_budget_usd, 0)        AS ad_budget_usd,
    COALESCE(pa.purchase_inr, 0) - COALESCE(padj.adjustment_total_inr, 0) AS expense_purchase_inr,
    COALESCE(wa.washing_inr, 0)          AS expense_washing_inr
  FROM stores s
  JOIN companies comp                 ON comp.id = s.company_id
  LEFT JOIN order_agg oa              ON oa.store_id = s.id
  LEFT JOIN courier_agg ca            ON ca.store_id = s.id
  LEFT JOIN marketplace_fee_totals mf ON mf.store_id = s.id
  LEFT JOIN ad_spend_agg ad           ON ad.store_id = s.id
  LEFT JOIN purchase_agg pa           ON pa.store_id = s.id
  LEFT JOIN purchase_adjustments padj ON padj.store_id = s.id
  LEFT JOIN washing_agg wa            ON wa.store_id = s.id
)
SELECT
  store_id, store_name, company_id, company_name,
  order_count,
  total_sale_value_inr,
  total_sale_value_usd,
  expense_courier_inr,
  expense_duty_inr,
  (total_sale_value_inr * 0.25) AS portal_expenses_25pct,
  CASE WHEN portal_fees_matched_inr > 0 THEN portal_fees_matched_inr
       ELSE (total_sale_value_inr * 0.25) END AS portal_expense_effective_inr,
  portal_fees_matched_inr,
  ad_spend_usd,
  ad_budget_usd,
  expense_purchase_inr,
  expense_washing_inr,
  (total_sale_value_inr - expense_courier_inr - expense_duty_inr
    - CASE WHEN portal_fees_matched_inr > 0 THEN portal_fees_matched_inr
           ELSE (total_sale_value_inr * 0.25) END
    - expense_purchase_inr - expense_washing_inr)             AS net_before_overhead_inr,
  ((total_sale_value_inr - expense_courier_inr - expense_duty_inr
    - CASE WHEN portal_fees_matched_inr > 0 THEN portal_fees_matched_inr
           ELSE (total_sale_value_inr * 0.25) END
    - expense_purchase_inr - expense_washing_inr)
    / NULLIF(total_sale_value_inr, 0))                        AS profit_pct_before_overhead,
  (total_sale_value_usd / NULLIF(ad_spend_usd, 0))            AS roas
FROM combined
ORDER BY total_sale_value_inr DESC NULLS LAST;
COMMENT ON VIEW pl_dashboard_by_store_view IS
  '2026-09-19 (audit fix, item B3): expense_purchase_inr is NET of purchase-bill Credit/Debit Note '
  'adjustments, attributed via order_id -> store_id, same as the gross purchase sum. History: '
  '2026-09-18 (round 8) added expense_purchase_inr/expense_washing_inr via purchase_bills.order_id / '
  'washing_entries.store_id.';

-- ============================================================================
-- SECTION 17g (2026-09-17 evening) — P&L by Company × Month
-- pl_dashboard_by_company_month_view: one row per (company, month) so the
-- CRM page can sum an FY's months PER COMPANY. Folded from
-- db/2026-09-17b-pl-usd-and-company-month.sql section 3.
-- ============================================================================

-- 3. NEW: pl_dashboard_by_company_month_view — P&L by Company, FY-filterable
-- ============================================================================
-- Same shape as pl_dashboard_by_month_view (one row per month) PLUS
-- company_id/company_name, so the CRM page can sum an FY's worth of months
-- per company in JS (exactly like the existing P&L-by-Month FY selector
-- already sums plMonthRowsFiltered) to answer "this company, this FY".
-- db/2026-09-17b-pl-usd-and-company-month.sql — one row per (company,
-- month), lets the CRM page's "P&L by Company" FY selector sum an FY's
-- months per company.
-- 2026-11-17 — same drop-first rule as pl_dashboard_by_company_view: an existing
-- view with the same columns in a different order makes CREATE OR REPLACE fail
-- (42P16). This view reads only base tables, so nothing depends on it.
DROP VIEW IF EXISTS pl_dashboard_by_company_month_view CASCADE;
CREATE VIEW pl_dashboard_by_company_month_view AS
WITH company_months AS (
  SELECT DISTINCT company_id, date_trunc('month', order_date)::date AS month FROM orders WHERE status <> 'Cancelled'
  UNION
  SELECT DISTINCT company_id, date_trunc('month', vendor_invoice_date)::date AS month FROM purchase_bills WHERE vendor_invoice_date IS NOT NULL AND company_id IS NOT NULL
  UNION
  SELECT DISTINCT company_id, date_trunc('month', chalan_date)::date AS month FROM washing_entries
  UNION
  SELECT DISTINCT company_id, date_trunc('month', invoice_date)::date AS month FROM sale_profit_ledger WHERE order_id IS NULL AND invoice_date IS NOT NULL
  UNION
  SELECT DISTINCT company_id, date_trunc('month', expense_date)::date AS month FROM internal_expenses
),
order_refund_totals AS (
  SELECT order_id,
    SUM(refund_amount_inr) AS refund_total_inr,
    SUM(refund_amount_usd) AS refund_total_usd
  FROM order_refunds
  GROUP BY order_id
),
courier_agg AS (
  SELECT o.company_id, date_trunc('month', o.order_date)::date AS month,
    SUM(COALESCE(fn.net_shipping_amt, 0)) AS courier_net_inr,
    SUM(COALESCE(dn.net_duty_amt, 0))     AS duty_net_inr
  FROM orders o
  LEFT JOIN freight_awb_net_view fn ON fn.order_id = o.id
  LEFT JOIN duty_awb_net_view   dn ON dn.order_id = o.id
  WHERE o.status <> 'Cancelled'
  GROUP BY o.company_id, date_trunc('month', o.order_date)
),
order_agg AS (
  SELECT o.company_id, date_trunc('month', o.order_date)::date AS month,
    SUM(o.order_value_inr - COALESCE(ort.refund_total_inr, 0)) AS sale_inr,
    SUM(o.order_value_usd - COALESCE(ort.refund_total_usd, 0)) AS sale_usd,
    SUM(COALESCE(fn.net_shipping_amt,0) + COALESCE(dn.net_duty_amt,0)) AS order_expense_inr
  FROM orders o
  LEFT JOIN freight_awb_net_view fn ON fn.order_id = o.id
  LEFT JOIN duty_awb_net_view   dn ON dn.order_id = o.id
  LEFT JOIN order_refund_totals ort ON ort.order_id = o.id
  WHERE o.status <> 'Cancelled'
  GROUP BY o.company_id, date_trunc('month', o.order_date)
),
purchase_agg AS (
  SELECT company_id, date_trunc('month', vendor_invoice_date)::date AS month, SUM(g_total_plus_gst) AS purchase_expense_gross_inr
  FROM purchase_bills
  WHERE vendor_invoice_date IS NOT NULL AND company_id IS NOT NULL
  GROUP BY company_id, date_trunc('month', vendor_invoice_date)
),
purchase_adjustments AS (
  SELECT bpr.company_id, date_trunc('month', bpr.invoice_date)::date AS month, SUM(a.amount) AS adjustment_total_inr
  FROM bill_pass_register_adjustments a
  JOIN bill_pass_register bpr ON bpr.id = a.bill_pass_register_id
  WHERE bpr.source = 'purchase_bill' AND bpr.invoice_date IS NOT NULL
  GROUP BY bpr.company_id, date_trunc('month', bpr.invoice_date)
),
washing_agg AS (
  SELECT company_id, date_trunc('month', chalan_date)::date AS month,
    SUM(COALESCE(amount, 0) + COALESCE(debit_charges, 0)) AS washing_inr
  FROM washing_entries
  GROUP BY company_id, date_trunc('month', chalan_date)
),
etsy_fee_by_order AS (
  SELECT o.id AS order_id, o.company_id,
    date_trunc('month', o.order_date)::date AS month,
    SUM(-COALESCE(e.fees_and_taxes, 0)) AS fees_inr
  FROM orders o
  JOIN etsy_ledger_lines e
    ON e.company_id = o.company_id
   AND e.order_number = btrim(regexp_replace(o.marketplace_order_no, '^\s*#+', ''))
  WHERE o.status <> 'Cancelled'
  GROUP BY o.id, o.company_id, date_trunc('month', o.order_date)
),
ebay_fee_by_order AS (
  SELECT o.id AS order_id, o.company_id,
    date_trunc('month', o.order_date)::date AS month,
    SUM(COALESCE(b.total_amount, 0) * ru.rate_to_inr) AS fees_inr
  FROM orders o
  JOIN ebay_tax_invoice_lines b
    ON b.company_id = o.company_id
   AND b.order_number = btrim(regexp_replace(o.marketplace_order_no, '^\s*#+', ''))
  LEFT JOIN LATERAL get_official_rate_as_of(COALESCE(b.currency, 'USD'), COALESCE(b.txn_date, o.order_date, CURRENT_DATE)) ru ON true
  WHERE o.status <> 'Cancelled'
  GROUP BY o.id, o.company_id, date_trunc('month', o.order_date)
),
amazon_fee_by_order AS (
  SELECT o.id AS order_id, o.company_id,
    date_trunc('month', o.order_date)::date AS month,
    SUM(COALESCE(a.amazon_fees, 0) * ra.rate_to_inr) AS fees_inr
  FROM orders o
  JOIN amazon_transactions a
    ON a.company_id = o.company_id
   AND a.order_id = btrim(regexp_replace(o.marketplace_order_no, '^\s*#+', ''))
  LEFT JOIN LATERAL get_official_rate_as_of(COALESCE(a.currency, 'USD'), COALESCE(a.txn_date, o.order_date, CURRENT_DATE)) ra ON true
  WHERE o.status <> 'Cancelled'
  GROUP BY o.id, o.company_id, date_trunc('month', o.order_date)
),
marketplace_fee_totals AS (
  SELECT om.company_id, om.month,
    SUM(COALESCE(e.fees_inr, 0) + COALESCE(b.fees_inr, 0) + COALESCE(a.fees_inr, 0)) AS fees_matched_inr
  FROM (
    SELECT DISTINCT o.id, o.company_id, date_trunc('month', o.order_date)::date AS month
    FROM orders o
    WHERE o.status <> 'Cancelled'
  ) om
  LEFT JOIN etsy_fee_by_order e    ON e.order_id = om.id
  LEFT JOIN ebay_fee_by_order b    ON b.order_id = om.id
  LEFT JOIN amazon_fee_by_order a  ON a.order_id = om.id
  WHERE e.order_id IS NOT NULL OR b.order_id IS NOT NULL OR a.order_id IS NOT NULL
  GROUP BY om.company_id, om.month
),
bank_inflow AS (
  SELECT bsl.company_id, date_trunc('month', bsl.txn_date)::date AS month,
    SUM(COALESCE(bsl.cr_amount, 0)) AS inflow_inr
  FROM bank_statement_lines bsl
  JOIN bank_recon_links brl ON brl.statement_line_id = bsl.id
  WHERE bsl.cr_amount IS NOT NULL AND bsl.txn_date IS NOT NULL
    AND brl.target_type IN ('order_sale', 'bill_payment', 'expense', 'salary_payment', 'card_expense')
  GROUP BY bsl.company_id, date_trunc('month', bsl.txn_date)
),
historical_agg AS (
  SELECT company_id, date_trunc('month', invoice_date)::date AS month,
    SUM(total_value_inr) AS hist_sale_inr,
    SUM(sale_value_usd) AS hist_sale_usd,
    SUM(total_expenses_inr) AS hist_expense_inr
  FROM sale_profit_ledger
  WHERE order_id IS NULL AND invoice_date IS NOT NULL
  GROUP BY company_id, date_trunc('month', invoice_date)
),
expense_agg AS (
  SELECT company_id, date_trunc('month', expense_date)::date AS month, SUM(amount_inr) AS total_internal_expenses_inr
  FROM internal_expenses
  GROUP BY company_id, date_trunc('month', expense_date)
),
combined AS (
  SELECT
    cm.company_id, cm.month,
    COALESCE(oa.sale_inr, 0) + COALESCE(ha.hist_sale_inr, 0) AS total_sale_value_inr,
    COALESCE(oa.sale_usd, 0) + COALESCE(ha.hist_sale_usd, 0) AS total_sale_value_usd,
    COALESCE(oa.order_expense_inr, 0)
      + (COALESCE(pa.purchase_expense_gross_inr, 0) - COALESCE(padj.adjustment_total_inr, 0))
      + COALESCE(wa.washing_inr, 0)
      + COALESCE(ha.hist_expense_inr, 0) AS total_expenses_inr,
    COALESCE(ca.courier_net_inr, 0)   AS expense_courier_inr,
    COALESCE(ca.duty_net_inr, 0)      AS expense_duty_inr,
    COALESCE(pa.purchase_expense_gross_inr, 0) AS expense_purchase_inr,
    -COALESCE(padj.adjustment_total_inr, 0)    AS expense_purchase_adjustments_inr,
    COALESCE(wa.washing_inr, 0)                AS expense_washing_inr,
    COALESCE(ha.hist_expense_inr, 0)           AS expense_historical_inr,
    COALESCE(mf.fees_matched_inr, 0)           AS portal_fees_matched_inr,
    COALESCE(bi.inflow_inr, 0)                 AS bank_inflow_inr
  FROM company_months cm
  LEFT JOIN order_agg oa              ON oa.company_id = cm.company_id AND oa.month = cm.month
  LEFT JOIN purchase_agg pa           ON pa.company_id = cm.company_id AND pa.month = cm.month
  LEFT JOIN purchase_adjustments padj ON padj.company_id = cm.company_id AND padj.month = cm.month
  LEFT JOIN washing_agg wa            ON wa.company_id = cm.company_id AND wa.month = cm.month
  LEFT JOIN marketplace_fee_totals mf ON mf.company_id = cm.company_id AND mf.month = cm.month
  LEFT JOIN historical_agg ha         ON ha.company_id = cm.company_id AND ha.month = cm.month
  LEFT JOIN courier_agg ca            ON ca.company_id = cm.company_id AND ca.month = cm.month
  LEFT JOIN bank_inflow bi            ON bi.company_id = cm.company_id AND bi.month = cm.month
)
SELECT
  c.company_id,
  comp.name AS company_name,
  c.month,
  c.total_sale_value_inr,
  c.total_sale_value_usd,
  c.total_expenses_inr,
  (c.total_sale_value_inr * 0.25) AS portal_expenses_25pct,
  CASE WHEN c.portal_fees_matched_inr > 0 THEN c.portal_fees_matched_inr
       ELSE (c.total_sale_value_inr * 0.25) END AS portal_expense_effective_inr,
  ((c.total_sale_value_inr - c.total_expenses_inr)
     - CASE WHEN c.portal_fees_matched_inr > 0 THEN c.portal_fees_matched_inr
            ELSE (c.total_sale_value_inr * 0.25) END) AS net_earn,
  (((c.total_sale_value_inr - c.total_expenses_inr)
     - CASE WHEN c.portal_fees_matched_inr > 0 THEN c.portal_fees_matched_inr
            ELSE (c.total_sale_value_inr * 0.25) END) / NULLIF(c.total_sale_value_inr, 0)) AS profit_pct,
  COALESCE(ea.total_internal_expenses_inr, 0) AS total_internal_expenses_inr,
  (((c.total_sale_value_inr - c.total_expenses_inr)
     - CASE WHEN c.portal_fees_matched_inr > 0 THEN c.portal_fees_matched_inr
            ELSE (c.total_sale_value_inr * 0.25) END)
     - COALESCE(ea.total_internal_expenses_inr, 0)) AS net_earn_after_overhead,
  c.expense_courier_inr,
  c.expense_duty_inr,
  c.expense_purchase_inr,
  c.expense_purchase_adjustments_inr,
  c.expense_washing_inr,
  c.expense_historical_inr,
  c.portal_fees_matched_inr,
  c.bank_inflow_inr
FROM combined c
JOIN companies comp ON comp.id = c.company_id
LEFT JOIN expense_agg ea ON ea.company_id = c.company_id AND ea.month = c.month
ORDER BY c.company_id, c.month DESC;
COMMENT ON VIEW pl_dashboard_by_company_month_view IS
  '2026-09-17 (evening): one row per (company, month) — same figures as pl_dashboard_by_company_view '
  'and pl_dashboard_by_month_view, just crossed so the CRM page can sum an FY''s months PER COMPANY '
  '(the FY-by-Company selector). Sum this view''s rows for one company across all its months and it '
  'should equal that company''s row in pl_dashboard_by_company_view.';

-- ============================================================================
-- SECTION 17h (2026-09-18, round 8) — FINANCE DASHBOARD RPC FUNCTIONS
-- finance_dashboard_monthly (filter-aware monthly P&L) +
-- finance_dashboard_unlinked_purchase_washing (the explicit "not yet linked
  -- to an order" figure). Folded from db/2026-09-18b-finance-dashboard-rpc.sql
-- as extended by 2026-09-18c-pl-purchase-washing-order-linked.sql.
-- ============================================================================

-- ============================================================================
-- 2. finance_dashboard_monthly — append expense_purchase_inr / expense_washing_inr,
--    filter-aware (see header comment). Function signature is unchanged
--    (same 5 args) but the RETURNS TABLE shape changed, so DROP + CREATE
--    rather than CREATE OR REPLACE (Postgres refuses to change a function's
--    return columns via REPLACE).
-- ============================================================================
DROP FUNCTION IF EXISTS finance_dashboard_monthly(uuid, date, date, uuid, text);

CREATE OR REPLACE FUNCTION finance_dashboard_monthly(
  p_company_id uuid,
  p_from date,
  p_to date,
  p_store_id uuid DEFAULT NULL,
  p_buyer_country text DEFAULT NULL
)
RETURNS TABLE (
  month                        date,
  order_count                  bigint,
  total_sale_value_inr         numeric,
  total_sale_value_usd         numeric,
  expense_courier_inr          numeric,
  expense_duty_inr             numeric,
  portal_fees_matched_inr      numeric,
  portal_expense_effective_inr numeric,
  ad_spend_usd                 numeric,
  returns_inr                  numeric,
  expense_purchase_inr         numeric,
  expense_washing_inr          numeric
)
LANGUAGE sql STABLE AS $$
WITH filtered_orders AS (
  SELECT o.*
  FROM orders o
  WHERE o.company_id = p_company_id
    AND o.status <> 'Cancelled'
    AND o.order_date >= p_from AND o.order_date <= p_to
    AND (p_store_id IS NULL OR o.store_id = p_store_id)
    AND (p_buyer_country IS NULL OR o.buyer_country = p_buyer_country)
),
order_refund_totals AS (
  SELECT orf.order_id,
    SUM(orf.refund_amount_inr) AS refund_total_inr,
    SUM(orf.refund_amount_usd) AS refund_total_usd
  FROM order_refunds orf
  WHERE orf.order_id IN (SELECT id FROM filtered_orders)
  GROUP BY orf.order_id
),
courier_agg AS (
  SELECT date_trunc('month', fo.order_date)::date AS month,
    SUM(COALESCE(fn.net_shipping_amt, 0)) AS courier_net_inr,
    SUM(COALESCE(dn.net_duty_amt, 0))     AS duty_net_inr
  FROM filtered_orders fo
  LEFT JOIN freight_awb_net_view fn ON fn.order_id = fo.id
  LEFT JOIN duty_awb_net_view   dn ON dn.order_id = fo.id
  GROUP BY date_trunc('month', fo.order_date)
),
order_agg AS (
  SELECT date_trunc('month', fo.order_date)::date AS month,
    COUNT(*) AS order_count,
    SUM(fo.order_value_inr - COALESCE(ort.refund_total_inr, 0)) AS sale_inr,
    SUM(fo.order_value_usd - COALESCE(ort.refund_total_usd, 0)) AS sale_usd
  FROM filtered_orders fo
  LEFT JOIN order_refund_totals ort ON ort.order_id = fo.id
  GROUP BY date_trunc('month', fo.order_date)
),
etsy_fee AS (
  SELECT fo.id AS order_id, date_trunc('month', fo.order_date)::date AS month,
    SUM(-COALESCE(e.fees_and_taxes, 0)) AS fees_inr
  FROM filtered_orders fo
  JOIN etsy_ledger_lines e
    ON e.company_id = fo.company_id
   AND e.order_number = btrim(regexp_replace(fo.marketplace_order_no, '^\s*#+', ''))
  GROUP BY fo.id, date_trunc('month', fo.order_date)
),
ebay_fee AS (
  SELECT fo.id AS order_id, date_trunc('month', fo.order_date)::date AS month,
    SUM(COALESCE(b.total_amount, 0) * ru.rate_to_inr) AS fees_inr
  FROM filtered_orders fo
  JOIN ebay_tax_invoice_lines b
    ON b.company_id = fo.company_id
   AND b.order_number = btrim(regexp_replace(fo.marketplace_order_no, '^\s*#+', ''))
  LEFT JOIN LATERAL get_official_rate_as_of(COALESCE(b.currency, 'USD'), COALESCE(b.txn_date, fo.order_date, CURRENT_DATE)) ru ON true
  GROUP BY fo.id, date_trunc('month', fo.order_date)
),
amazon_fee AS (
  SELECT fo.id AS order_id, date_trunc('month', fo.order_date)::date AS month,
    SUM(COALESCE(a.amazon_fees, 0) * ra.rate_to_inr) AS fees_inr
  FROM filtered_orders fo
  JOIN amazon_transactions a
    ON a.company_id = fo.company_id
   AND a.order_id = btrim(regexp_replace(fo.marketplace_order_no, '^\s*#+', ''))
  LEFT JOIN LATERAL get_official_rate_as_of(COALESCE(a.currency, 'USD'), COALESCE(a.txn_date, fo.order_date, CURRENT_DATE)) ra ON true
  GROUP BY fo.id, date_trunc('month', fo.order_date)
),
marketplace_fee_by_order AS (
  SELECT fo.id AS order_id, date_trunc('month', fo.order_date)::date AS month,
    COALESCE(e.fees_inr, 0) + COALESCE(b.fees_inr, 0) + COALESCE(a.fees_inr, 0) AS fees_inr
  FROM filtered_orders fo
  LEFT JOIN etsy_fee e   ON e.order_id = fo.id
  LEFT JOIN ebay_fee b   ON b.order_id = fo.id
  LEFT JOIN amazon_fee a ON a.order_id = fo.id
  WHERE e.order_id IS NOT NULL OR b.order_id IS NOT NULL OR a.order_id IS NOT NULL
),
marketplace_fee_agg AS (
  SELECT month, SUM(fees_inr) AS fees_matched_inr FROM marketplace_fee_by_order GROUP BY month
),
ad_spend_agg AS (
  SELECT date_trunc('month', sas.spend_date)::date AS month,
    SUM(sas.spend_usd) AS ad_spend_usd
  FROM store_ad_spend sas
  JOIN stores s ON s.id = sas.store_id
  WHERE s.company_id = p_company_id
    AND sas.spend_date >= p_from AND sas.spend_date <= p_to
    AND (p_store_id IS NULL OR sas.store_id = p_store_id)
  GROUP BY date_trunc('month', sas.spend_date)
),
returns_agg AS (
  SELECT date_trunc('month', orf.refund_date)::date AS month,
    SUM(orf.refund_amount_inr) AS returns_inr
  FROM order_refunds orf
  JOIN orders o2 ON o2.id = orf.order_id
  WHERE o2.company_id = p_company_id
    AND orf.refund_date >= p_from AND orf.refund_date <= p_to
    AND (p_store_id IS NULL OR o2.store_id = p_store_id)
    AND (p_buyer_country IS NULL OR o2.buyer_country = p_buyer_country)
  GROUP BY date_trunc('month', orf.refund_date)
),
purchase_agg AS (
  SELECT date_trunc('month', pb.vendor_invoice_date)::date AS month,
    SUM(pb.g_total_plus_gst) AS purchase_inr
  FROM purchase_bills pb
  LEFT JOIN orders o3 ON o3.id = pb.order_id
  WHERE pb.company_id = p_company_id
    AND pb.vendor_invoice_date >= p_from AND pb.vendor_invoice_date <= p_to
    AND (
      (p_store_id IS NULL AND p_buyer_country IS NULL)
      OR (o3.id IS NOT NULL
          AND (p_store_id IS NULL OR o3.store_id = p_store_id)
          AND (p_buyer_country IS NULL OR o3.buyer_country = p_buyer_country))
    )
  GROUP BY date_trunc('month', pb.vendor_invoice_date)
),
purchase_adjustments AS (
  SELECT date_trunc('month', pb.vendor_invoice_date)::date AS month,
    SUM(a.amount) AS adjustment_total_inr
  FROM bill_pass_register_adjustments a
  JOIN bill_pass_register bpr ON bpr.id = a.bill_pass_register_id
  JOIN purchase_bills pb ON pb.id = bpr.source_id
  LEFT JOIN orders o5 ON o5.id = pb.order_id
  WHERE bpr.source = 'purchase_bill'
    AND pb.company_id = p_company_id
    AND pb.vendor_invoice_date >= p_from AND pb.vendor_invoice_date <= p_to
    AND (
      (p_store_id IS NULL AND p_buyer_country IS NULL)
      OR (o5.id IS NOT NULL
          AND (p_store_id IS NULL OR o5.store_id = p_store_id)
          AND (p_buyer_country IS NULL OR o5.buyer_country = p_buyer_country))
    )
  GROUP BY date_trunc('month', pb.vendor_invoice_date)
),
washing_agg AS (
  SELECT date_trunc('month', we.chalan_date)::date AS month,
    SUM(COALESCE(we.amount, 0) + COALESCE(we.debit_charges, 0)) AS washing_inr
  FROM washing_entries we
  LEFT JOIN orders o4 ON o4.id = we.order_id
  WHERE we.company_id = p_company_id
    AND we.chalan_date >= p_from AND we.chalan_date <= p_to
    AND (
      (p_store_id IS NULL AND p_buyer_country IS NULL)
      OR (
        (p_store_id IS NULL OR we.store_id = p_store_id)
        AND (p_buyer_country IS NULL OR (o4.id IS NOT NULL AND o4.buyer_country = p_buyer_country))
      )
    )
  GROUP BY date_trunc('month', we.chalan_date)
),
months AS (
  SELECT month FROM order_agg
  UNION SELECT month FROM ad_spend_agg
  UNION SELECT month FROM returns_agg
  UNION SELECT month FROM purchase_agg
  UNION SELECT month FROM purchase_adjustments
  UNION SELECT month FROM washing_agg
)
SELECT
  m.month,
  COALESCE(oa.order_count, 0)::bigint AS order_count,
  COALESCE(oa.sale_inr, 0)  AS total_sale_value_inr,
  COALESCE(oa.sale_usd, 0)  AS total_sale_value_usd,
  COALESCE(ca.courier_net_inr, 0) AS expense_courier_inr,
  COALESCE(ca.duty_net_inr, 0)    AS expense_duty_inr,
  COALESCE(mfa.fees_matched_inr, 0) AS portal_fees_matched_inr,
  CASE WHEN COALESCE(mfa.fees_matched_inr, 0) > 0 THEN mfa.fees_matched_inr
       ELSE COALESCE(oa.sale_inr, 0) * 0.25 END AS portal_expense_effective_inr,
  COALESCE(ad.ad_spend_usd, 0) AS ad_spend_usd,
  COALESCE(ra.returns_inr, 0)  AS returns_inr,
  COALESCE(pa.purchase_inr, 0) - COALESCE(padj.adjustment_total_inr, 0) AS expense_purchase_inr,
  COALESCE(wa.washing_inr, 0)  AS expense_washing_inr
FROM months m
LEFT JOIN order_agg oa          ON oa.month = m.month
LEFT JOIN courier_agg ca        ON ca.month = m.month
LEFT JOIN marketplace_fee_agg mfa ON mfa.month = m.month
LEFT JOIN ad_spend_agg ad       ON ad.month = m.month
LEFT JOIN returns_agg ra        ON ra.month = m.month
LEFT JOIN purchase_agg pa       ON pa.month = m.month
LEFT JOIN purchase_adjustments padj ON padj.month = m.month
LEFT JOIN washing_agg wa        ON wa.month = m.month
ORDER BY m.month;
$$;

COMMENT ON FUNCTION finance_dashboard_monthly IS
  '2026-09-18 (round 8), NETTED 2026-09-19 — includes expense_purchase_inr (net of purchase-bill '
  'CN/Debit adjustments via bill_pass_register_adjustments attributed through order_id) and '
  'expense_washing_inr, filter-aware: '
  'with no Marketplace/Country filter every bill/entry in range counts; with a filter active, only '
  'ones linked to a matching order count (washing via its own store_id; purchase via order_id). '
  'Internal/office overhead (rent, salary — genuinely not order-linked) is still added by the page '
  'itself from internal_expenses, unchanged.';

-- ============================================================================
-- 3. NEW — visibility into how much purchase/washing is NOT yet linked to
--    an order (the number that should shrink toward zero as data entry
--    gets more consistent, per the owner's "new FY se pura manage ho
--    jayega"). Company-wide only (an unlinked row has no store/country to
--    scope it to).
-- ============================================================================
CREATE OR REPLACE FUNCTION finance_dashboard_unlinked_purchase_washing(
  p_company_id uuid,
  p_from date,
  p_to date
)
RETURNS TABLE (
  unlinked_purchase_bill_count integer,
  unlinked_purchase_inr        numeric,
  unlinked_washing_entry_count integer,
  unlinked_washing_inr         numeric
)
LANGUAGE sql STABLE AS $$
  SELECT
    (SELECT COUNT(*)::int FROM purchase_bills
      WHERE company_id = p_company_id AND order_id IS NULL
        AND vendor_invoice_date >= p_from AND vendor_invoice_date <= p_to),
    (SELECT COALESCE(SUM(g_total_plus_gst), 0) FROM purchase_bills
      WHERE company_id = p_company_id AND order_id IS NULL
        AND vendor_invoice_date >= p_from AND vendor_invoice_date <= p_to),
    (SELECT COUNT(*)::int FROM washing_entries
      WHERE company_id = p_company_id AND order_id IS NULL
        AND chalan_date >= p_from AND chalan_date <= p_to),
    (SELECT COALESCE(SUM(COALESCE(amount,0) + COALESCE(debit_charges,0)), 0) FROM washing_entries
      WHERE company_id = p_company_id AND order_id IS NULL
        AND chalan_date >= p_from AND chalan_date <= p_to);
$$;

COMMENT ON FUNCTION finance_dashboard_unlinked_purchase_washing IS
  '2026-09-18 (round 8) — count + total of purchase bills / washing entries in a date range that '
  'have NO order_id, i.e. cannot be attributed to any marketplace/country. Shown on the Finance '
  'Dashboard as an explicit "not yet linked" figure — should trend toward zero as entry gets more '
  'consistent, per the owner''s own point that this is a data-entry-completeness issue, not a '
  'schema limitation.';

-- =============================================================================
-- SECTION 18 — SEED DATA
-- Structural/business-rule data only (companies, stores, roles,
-- capabilities, role_capabilities, currencies) — NOT bulk migration data
-- (the 280 Sizes values, ~90 Party Master vendor rows, SKU catalog,
-- historical Sale & Profit Ledger rows, exchange-rate history, etc.),
-- which belongs in a separate one-time migration script, not schema.sql.
-- See SCHEMA_NOTES.md for the full list of what still needs migrating.
-- =============================================================================

INSERT INTO companies (name, short_code, ref_prefix, master_invoice_prefix) VALUES
  ('Nyko Mart', 'NM', 'PO', 'NYM'),
  ('Rugara', 'RUG', 'RG', 'RA'),
  ('CASA ARRA', 'CA', 'RF', 'CASA');

INSERT INTO company_profiles (company_id, address, phone, whatsapp, email, iec, gstin, bank_name, account_no, ifsc_code, ad_code)
SELECT id, 'D-489, Sector-29, Pratap Nagar, Jaipur-302033, India', '+91 141 480 5979', '+91 774099 1175',
       'info.nykomart@gmail.com', 'CVAPS0200H', '08CVAPS0200H1Z0', 'PNB Bank', '6143002100005132', 'PUNB0614300', '0304993/PUNB0614300'
FROM companies WHERE short_code = 'NM';

INSERT INTO company_profiles (company_id, address, phone, whatsapp, email, iec, gstin, bank_name, account_no, ifsc_code, ad_code)
SELECT id, 'D-489, Sector-29, Pratap Nagar, Jaipur-302033, India', '+91 9636263302', '+91 6377911920',
       'info.rugara@gmail.com', 'BDHPL8126K', '08BDHPL8126K1Z6', 'PNB Bank', '6143002100008005', 'PUNB0614300', '0304993/PUNB0614300'
FROM companies WHERE short_code = 'RUG';

INSERT INTO company_profiles (company_id, address, phone, whatsapp, email, iec, gstin, bank_name, account_no, ifsc_code, ad_code)
SELECT id, 'Plot No. 80, Ashadeep Green Vatika, Sanganer, Bagru, Jaipur, RJ, India 303905', '+91 9254075423', '+91 9254075423',
       'info.casaarra@gmail.com', 'AUXPR4630C', '08AUXPR4630C1ZA', 'PNB Bank', '6143002100008801', 'PUNB0614300', '0304993/PUNB0614300'
FROM companies WHERE short_code = 'CA';

-- invoice_ref_prefix per claude/invoice-origin-declarations-and-numbering.md
-- section 3/5: Nyko Mart Etsy+Website -> NL, Amazon -> AN, eBay -> EBY;
-- Rugara Etsy -> ERG, Amazon -> ARG, eBay -> EBRG, Website -> WRG;
-- CASA ARRA all stores combined -> ECA.
INSERT INTO stores (company_id, name, invoice_ref_prefix)
SELECT c.id, s.name, s.prefix FROM companies c
JOIN (VALUES
  ('NM', 'Amazon Arts of Jaipur', 'AN'), ('NM', 'Etsy Arts of Jaipur', 'NL'), ('NM', 'Etsy The Decor House', 'NL'),
  ('NM', 'Etsy Handloom Decor', 'NL'), ('NM', 'Ebay Arts of Jaipur', 'EBY'), ('NM', 'Arts of Jaipur (Website)', 'NL'),
  ('NM', 'Jaipur Arts (Website)', 'NL'),
  ('RUG', 'Amazon Rugara', 'ARG'), ('RUG', 'Etsy The Rugara', 'ERG'), ('RUG', 'Ebay Rugara', 'EBRG'), ('RUG', 'The Rugara (Website)', 'WRG'),
  ('CA', 'Amazon Kanjush', 'ECA'), ('CA', 'Etsy Casa Arra', 'ECA'), ('CA', 'Etsy Kanjush', 'ECA'), ('CA', 'Ebay Casa Arra', 'ECA'),
  ('CA', 'CASA ARRA (Website)', 'ECA'), ('CA', 'Kanjush (Website)', 'ECA')
) AS s(short_code, name, prefix) ON s.short_code = c.short_code;

INSERT INTO currencies (code, name) VALUES
  ('USD','US Dollar'), ('EUR','Euro'), ('GBP','British Pound'), ('CAD','Canadian Dollar'),
  ('AUD','Australian Dollar'), ('AED','UAE Dirham'), ('JPY','Japanese Yen'), ('CHF','Swiss Franc'),
  ('SGD','Singapore Dollar'), ('INR','Indian Rupee');

INSERT INTO roles (name) VALUES
  ('Order Entry'), ('Logistics'), ('Finance'), ('Listing'), ('Photoshop/Graphics'),
  ('Inventory'), ('Higher Authority'), ('MD'), ('Admin');

INSERT INTO capabilities (code, description) VALUES
  ('order_entry',         'Open the order-entry form and submit new orders'),
  ('csv_upload',          'Bulk-load rows into the back-office log sheets via CSV'),
  ('doc_entry',           'Enter Credit Note / Debit Note / Washing Data / Internal Invoice / Freight & Duty bills'),
  ('stock_entry',         'Enter Stock In / Stock Out movements'),
  ('bill_payment',        'Bill-payment entry (not yet built in the source system)'),
  ('salary_admin',        'Salary payment + advance tracking, connected to Attendance and Finance'),
  ('statement_entry',     'Manual entry for the 2 PDF-only statements (Etsy Monthly Tax Invoice, eBay Financial Summary)'),
  ('party_admin',         'Add/update Party Master (vendor) records'),
  ('exchange_rate_admin', 'Maintain Exchange Rate Master'),
  ('attendance_punch',    'Punch In / Punch Out'),
  ('attendance_admin',    'Import TeamOffice attendance report, view mismatches'),
  ('crm_dashboard',       'View the company-wide CRM/overview dashboard'),
  ('approve_level1',      'First-level bill/approval sign-off (not yet built in the source system)'),
  ('approve_level2',      'Second-level bill/approval sign-off (not yet built in the source system)'),
  ('company_item_admin',  'Add new companies / item categories / sizes'),
  ('hr_letters',          'Generate HR letters (Joining/Promotion/Experience/Salary Slip/...)'),
  ('employee_admin',      'Manage the Employees roster (not yet built in the source system)'),
  ('reports',             'Access the Reports suite'),
  ('permissions_admin',   'Manage which role gets which capability — the Roles & Permissions screen itself'),
  ('invoicing',           'Generate export sales invoices (CSB-V/CSB-IV) against dispatched orders'),
  ('ad_spend_entry',      'Enter daily ad Budget/Spend per store; view the combined Orders + Ad Spend report'),
  ('ad_spend_report_all', 'View the complete Ad Spend report across ALL companies/stores (without this, ad_spend_entry is scoped to only the employee''s own assigned store(s) — see employee_store_access)'),
  ('finished_stock_view', 'View finished-goods Inventory/Stock — auto-restocked from cancelled+refunded+already-purchased orders'),
  ('task_management',    'Assign tasks to any teammate, work your own assigned tasks with a Start/Pause timer'),
  ('task_admin',         'View every employee''s tasks and daily reports company-wide (the RD Lohra / Admin / MD view)'),
  -- 2026-08-10, merged into this file 2026-08-12 (see SECTION 17b) —
  -- deliberately NOT granted to the general Order Entry role by default:
  -- creates a REAL external shipment (costs money, real customs
  -- declaration) once real Shipglobal credentials are live.
  ('shipglobal_shipment', 'Create Shipglobal shipments (real external shipment + label + customs declaration)'),
  -- 2026-08-14: Help Center itself needs NO capability (open to every
  -- signed-in employee) — this one only gates maintaining its content.
  ('help_center_admin',   'Add/edit/delete Help Center FAQ & guide articles'),
  -- 2026-08-20: Gap 4 of the 5-gaps plan — see internal_expenses table
  -- (SECTION 12) and db/2026-08-20-internal-expenses.sql. Same role grant
  -- as bill_payment (Finance, Admin).
  ('internal_expense_entry', 'Log office/cash expenses (rent, electricity, fuel, etc.) not tied to any purchase order or AWB'),
  -- 2026-08-20: Gap 5 part 1 of the 5-gaps plan — see SECTION 17c and
  -- db/2026-08-20-freight-rate-card-and-estimator.sql.
  ('freight_rate_admin', 'Maintain the Courier Rate Card (manual freight rate sheet by courier/zone/weight-slab)'),
  ('freight_estimate',   'Use the Freight Cost Estimator to estimate/compare shipping cost before booking/dispatch'),
  -- 2026-08-22: Backup Export — see db/2026-08-22-backup-export-admin.sql.
  -- Deliberately its own capability (not reusing "reports") since this
  -- bypasses per-company scoping and reads every company's orders at once.
  ('data_export_admin', 'Export every order + its generated invoice fields (all companies) as one Excel workbook — the Backup Export page'),
  -- 2026-08-24: see db/2026-08-24-audit-log.sql and
  -- db/2026-08-24-automation-rules.sql.
  ('audit_log_view',   'View the audit log — who changed/deleted what, and when'),
  ('automation_admin', 'Create/manage automation rules (trigger -> condition -> action) — the Automation Rules screen'),
  -- 2026-09-01: real booking for FedEx / UPS / Aramex / Delhivery /
  -- Shiprocket, same real-money/real-customs caution as shipglobal_shipment
  -- — see db/2026-09-01-multi-courier-booking-and-freight-recon.sql.
  ('courier_booking_shipment', 'Create real FedEx / UPS / Aramex / Delhivery / Shiprocket shipments (real external shipment + label, once live credentials are configured)'),
  -- 2026-09-02: Performance & Awards ranking dashboard — see
  -- db/2026-09-02-performance-dashboard.sql. Deliberately its own
  -- capability, not folded into attendance_admin (see capability-info.ts
  -- for the reasoning) — Admin/MD only.
  ('performance_admin', 'Team-wide Performance & Awards ranking dashboard (order value/growth, attendance, work efficiency) — Admin/MD only'),
  -- 2026-09-03: entering/editing courier API credentials (Account Setup tab
  -- on /dashboard/courier-booking) — deliberately its own capability, not
  -- folded into courier_booking_shipment (see capability-info.ts for the
  -- reasoning) — Admin/MD only. See db/2026-09-03-courier-account-setup.sql.
  ('courier_credentials_admin', 'Enter/edit courier API account credentials (FedEx, UPS, Aramex, Delhivery, Shiprocket, DHL) in the Courier Booking dashboard''s Account Setup tab — Admin/MD only'),
  -- 2026-09-08: Error Tab — see db/2026-09-08-error-log.sql. Gates VIEWING
  -- and RESOLVING the log only, Admin/MD only, same pattern as
  -- audit_log_view — raising a manual flag needs no capability at all (any
  -- signed-in employee).
  ('error_log_view', 'View and resolve the Error Tab — validation failures, failed courier bookings, and staff-flagged wrong entries — Admin/MD only');

-- 2026-09-18: capabilities that shipped in the app after this seed was
-- written but never landed in the table (fresh databases only - live
-- databases get the same rows via sync_capabilities() from the app's
-- registry, see db/2026-09-18-orders-multi-photo-and-capability-sync.sql
-- and src/lib/capability-sync.ts). leave_management/leave_admin ship with
-- no seed grant by design - MD/Admin grant them via the matrix.
INSERT INTO capabilities (code, description) VALUES
  ('leave_management', 'Apply for leave with an application, and track its approval status'),
  ('leave_admin',      'Approve/reject leave requests and assign who covers the absent employee''s store work'),
  ('bank_recon',       'Add every bank account and credit card, upload their statements (any format auto-maps), and auto-match UTR / reference / invoice / party / store payouts - old payments are never modified'),
  ('companion_admin',  'Turn the live AI companion on/off for specific employees - a per-person switch, not a role permission'),
  ('hr_letter_admin',  'Placeholder description for the help-center article-admin capability code used by older builds');

-- 2026-09-29: Team Directory — see db/2026-09-29-team-directory.sql.
-- View-only contact book; deliberately narrower field set than the
-- Employees admin (no bank/statutory/salary data is ever selected).
INSERT INTO capabilities (code, description) VALUES
  ('team_directory', 'View-only company contact book - teammates'' names, photos, designations, roles and contact details. No bank/statutory data');

INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, 'team_directory'
FROM roles r
WHERE r.name IN ('MD', 'Admin');

-- 2026-09-30: B2B Inquiry Management — see db/2026-09-30-b2b-inquiries.sql.
-- Trade-buyer inquiry pipeline: b2b_inquiries (register, folio B2B-<FY>-####,
-- follow-up dates, won/lost/converted outcome) → b2b_inquiry_items (the
-- asked-for products, free-typed) → b2b_quotations (quote/invoice Q-<FY>-####
-- with DB-computed totals) → b2b_payments (money received, payment_mode =
-- Cash / Bank Transfer / UPI / Cheque / Card / Advance + reference). MD/Admin
-- to start; grant to more roles via the matrix — zero code change.
INSERT INTO capabilities (code, description) VALUES
  ('b2b_inquiry', 'B2B Inquiry Management - handle trade-buyer inquiries end to end: register, quote, invoice, payments received (mode-wise), and reports');

INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, 'b2b_inquiry'
FROM roles r
WHERE r.name IN ('MD', 'Admin');

-- ── 2026-10-02d (B2B Export ERP) — masters FIRST, because the register
-- tables below (b2b_inquiries / b2b_quotation_items) gain optional FKs to
-- them: buyer CRM profile + the product master with AUTO SKU (CD-1001
-- Cotton Dhurrie / CR-… Carpet / JR-… Jute Rug / CK-… Cotton Kurti /
-- TC-… Table Cover — prefix per product type, number = 1000 + counter,
-- reserved app-side like every other doc) + BOM per SKU. CLV / outstanding
-- / overdue for a buyer are COMPUTED from orders + payments, never stored.
-- `specs` jsonb carries the type-specific fields (weave, pile height,
-- sleeve, print, border…) so the 5 product shapes don't need 5 tables.
CREATE TABLE b2b_buyers (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  name              text NOT NULL,
  contact_person    text,
  email             text,
  phone             text,
  country           text,
  city              text,
  website           text,
  buyer_type        text NOT NULL DEFAULT 'Wholesaler' CHECK (buyer_type IN ('Retailer', 'Wholesaler', 'Importer', 'Distributor')),
  currency          varchar(3) NOT NULL DEFAULT 'USD' REFERENCES currencies(code),
  payment_terms     text,
  shipping_terms    text,
  salesperson       text,
  notes             text,
  active            boolean NOT NULL DEFAULT true,
  entered_by_employee_id uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
CREATE INDEX idx_b2b_buyers_company ON b2b_buyers(company_id, name);

CREATE TABLE b2b_products (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  sku               text NOT NULL,           -- CD-1001 (app-reserved, scope B2B_SKU_<prefix>, number = 1000 + counter)
  name              text NOT NULL,
  product_type      text NOT NULL CHECK (product_type IN ('Cotton Dhurrie', 'Carpet', 'Jute Rug', 'Cotton Kurti', 'Table Cover')),
  category          text,
  collection        text,
  material          text,
  design            text,
  color             text,
  size_label        text,
  length_cm         numeric(10,2),
  width_cm          numeric(10,2),
  gsm               numeric(8,2),
  piece_weight_kg   numeric(10,3),
  specs             jsonb NOT NULL DEFAULT '{}'::jsonb,  -- type-specific extras
  unit              text NOT NULL DEFAULT 'pcs',
  moq               integer NOT NULL DEFAULT 0 CHECK (moq >= 0),
  production_days   integer NOT NULL DEFAULT 0 CHECK (production_days >= 0),
  packing_type      text,
  pieces_per_carton integer NOT NULL DEFAULT 0 CHECK (pieces_per_carton >= 0),
  carton_length_cm  numeric(10,2),
  carton_width_cm   numeric(10,2),
  carton_height_cm  numeric(10,2),
  fob_price         numeric(14,2) NOT NULL DEFAULT 0 CHECK (fob_price >= 0),
  exw_price         numeric(14,2) NOT NULL DEFAULT 0 CHECK (exw_price >= 0),
  wholesale_price   numeric(14,2) NOT NULL DEFAULT 0 CHECK (wholesale_price >= 0),
  cost_price        numeric(14,2) NOT NULL DEFAULT 0 CHECK (cost_price >= 0),
  stock_qty         integer NOT NULL DEFAULT 0,
  min_stock_qty     integer NOT NULL DEFAULT 0 CHECK (min_stock_qty >= 0),
  active            boolean NOT NULL DEFAULT true,
  entered_by_employee_id uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, sku)
);
CREATE INDEX idx_b2b_products_company ON b2b_products(company_id, name);
CREATE INDEX idx_b2b_products_type    ON b2b_products(company_id, product_type);

CREATE TABLE b2b_bom_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  product_id      uuid NOT NULL REFERENCES b2b_products(id) ON DELETE CASCADE,
  material        text NOT NULL,
  consumption     numeric(12,3) NOT NULL CHECK (consumption > 0),  -- per 1 finished unit
  unit            text NOT NULL DEFAULT 'pcs',                     -- m / yd / kg / g / pcs / ltr
  wastage_percent numeric(5,2) NOT NULL DEFAULT 0 CHECK (wastage_percent >= 0),
  display_order   integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_b2b_bom_items_product ON b2b_bom_items(product_id, display_order);

ALTER TABLE b2b_buyers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_bom_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_buyers;
CREATE POLICY allow_authenticated_all ON b2b_buyers FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_products;
CREATE POLICY allow_authenticated_all ON b2b_products FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_bom_items;
CREATE POLICY allow_authenticated_all ON b2b_bom_items FOR ALL TO authenticated USING (true) WITH CHECK (true);

CREATE TABLE b2b_inquiries (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  inquiry_no          text NOT NULL,            -- B2B-26-27-0001 (app-reserved via reserve_next_number, scope 'B2B_INQ', no-FY sentinel on the counter + FY label from inquiry_date in the number itself)
  inquiry_date        date NOT NULL,
  buyer_name          text NOT NULL,
  buyer_company       text,
  -- 2026-10-13 — full buyer address (PO-matching), prefills the quotation's
  -- buyer address printed on PI/CI.
  buyer_address       text,
  buyer_contact_no    text,
  buyer_email         text,
  buyer_country       text,
  source              text,                     -- walk-in / whatsapp / email / website / referral / exhibition — free text
  priority            text NOT NULL DEFAULT 'Warm' CHECK (priority IN ('Hot', 'Warm', 'Cold')),
  requirement_notes   text,
  remarks             text,
  follow_up_date      date,
  status              text NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'In Discussion', 'Quotation Sent', 'Won', 'Lost', 'Converted')),
  converted_order_id  uuid REFERENCES orders(id) ON DELETE SET NULL,
  converted_order_ref text,
  entered_by_employee_id uuid REFERENCES employees(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, inquiry_no),
  -- 2026-10-02d — link the free-typed register row to the structured buyer
  -- master when one exists (nullable: enquiries often arrive before any
  -- master data does).
  buyer_id            uuid REFERENCES b2b_buyers(id) ON DELETE SET NULL
);
CREATE INDEX idx_b2b_inquiries_company_date ON b2b_inquiries(company_id, inquiry_date DESC);
CREATE INDEX idx_b2b_inquiries_status       ON b2b_inquiries(company_id, status);
CREATE INDEX idx_b2b_inquiries_followup     ON b2b_inquiries(company_id, follow_up_date) WHERE follow_up_date IS NOT NULL AND status NOT IN ('Won', 'Lost', 'Converted');

CREATE TABLE b2b_inquiry_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inquiry_id      uuid NOT NULL REFERENCES b2b_inquiries(id) ON DELETE CASCADE,
  description     text NOT NULL,
  qty             numeric(12,2) NOT NULL DEFAULT 1 CHECK (qty > 0),
  unit            text DEFAULT 'pcs',  unit_price    numeric(14,2),
  remark        text,
  display_order integer NOT NULL DEFAULT 0,
  -- 2026-10-02d — optional link to the product master so the quotation
  -- engine can pull cost/MOQ/lead-time for estimates (nullable: enquiries
  -- arrive as free text too).
  product_id    uuid REFERENCES b2b_products(id) ON DELETE SET NULL,
  -- ── 2026-10-17b (db/2026-10-17b-b2b-area-pricing.sql) — SIZE × QTY for
  -- asked-for lines: the free-typed spec plus its parsed dims, mirroring
  -- b2b_quotation_items, so a "5000 pcs of 2.6 × 10 ft @ 5/sq ft" enquiry
  -- can show its sq ft live and price by area. App formula:
  -- computeItemDims() / lineAmount() in src/lib/b2b/erp.ts.
  size            text,
  size_length     numeric(10,2),
  size_width      numeric(10,2),
  size_thickness  numeric(10,3),
  size_unit       text DEFAULT 'ft' CHECK (size_unit IN ('ft', 'm', 'cm', 'inch') OR size_unit IS NULL)
);
CREATE INDEX idx_b2b_inquiry_items_inquiry ON b2b_inquiry_items(inquiry_id, display_order);

CREATE TABLE b2b_quotations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inquiry_id        uuid NOT NULL UNIQUE REFERENCES b2b_inquiries(id) ON DELETE CASCADE,
  company_id        uuid NOT NULL REFERENCES companies(id),
  quote_no          text NOT NULL,          -- Q-26-27-0001 (app-reserved, scope 'B2B_QUOTE')
  quote_date        date NOT NULL,
  valid_until       date,
  buyer_name        text NOT NULL,
  buyer_contact_no  text,
  buyer_email       text,
  buyer_country     text,
  subtotal          numeric(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  tax_percent       numeric(5,2) NOT NULL DEFAULT 0 CHECK (tax_percent >= 0),
  tax_amount        numeric(14,2) GENERATED ALWAYS AS (round(subtotal * tax_percent / 100.0, 2)) STORED,
  shipping_amount   numeric(14,2) NOT NULL DEFAULT 0 CHECK (shipping_amount >= 0),
  total_amount      numeric(14,2) GENERATED ALWAYS AS (round(subtotal * (1 + tax_percent / 100.0) + shipping_amount, 2)) STORED,
  currency          varchar(3) NOT NULL DEFAULT 'INR' REFERENCES currencies(code),
  terms             text,
  notes             text,
  -- 2026-10-13 (B2B PI export details) — the labeled PI/CI sections the
  -- print view was missing: buyer address, product specifications,
  -- payment terms, shipping & delivery terms and seller bank details.
  -- Multiline free text (the app never invents trade terms); NULL prints
  -- "To be confirmed" / "To be provided" on the document.
  buyer_address      text,
  product_specs      text,
  payment_terms      text,
  shipping_terms     text,
  bank_details       text,
  sent_at           timestamptz,
  entered_by_employee_id uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, quote_no),
  -- 2026-10-02d (B2B Export ERP) — costing-engine columns. Gross profit =
  -- subtotal − cost_amount and margin % are computed in APP code (never
  -- stored), so a later price edit can't leave a stale profit behind.
  -- Freight/incoterm are always entered (or from a connected rate source)
  -- — the app never guesses them.
  buyer_id          uuid REFERENCES b2b_buyers(id) ON DELETE SET NULL,  -- fwd ref: b2b_buyers is created in the 2026-10-02d block below
  incoterm          text,
  exchange_rate     numeric(16,6) NOT NULL DEFAULT 1 CHECK (exchange_rate > 0),  -- snapshot: 1 quote-currency unit = X INR
  discount_amount   numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  packing_costs     numeric(14,2) NOT NULL DEFAULT 0 CHECK (packing_costs >= 0),
  freight_amount    numeric(14,2) NOT NULL DEFAULT 0 CHECK (freight_amount >= 0),
  other_costs       numeric(14,2) NOT NULL DEFAULT 0 CHECK (other_costs >= 0),
  cost_amount       numeric(14,2) NOT NULL DEFAULT 0 CHECK (cost_amount >= 0),  -- product + packing + freight + other
  valid_from        date,
  -- ── 2026-10-13 (db/2026-10-13-b2b-pi-export-fields.sql) — export-document
  -- fields: every standard PI/CI section the CA-style review found missing
  -- (buyer full address + attention, payment condition/method/due/bank
  -- charges, ports, delivery period, partial shipment, transshipment,
  -- freight+insurance responsibility, country of origin, packing, purpose),
  -- plus tax_note/shipping_note which print INSTEAD of the numeric amounts
  -- when set (so a pending quotation says "To be confirmed" rather than a
  -- fake $0.00). Seller address/IEC/PAN/GSTIN/bank live once per company in
  -- b2b_export_profiles below, not per-quotation.
  buyer_attention   text,
  payment_condition text,
  payment_method    text,
  payment_due_note  text,
  bank_charges      text,
  port_of_loading     text,
  port_of_destination text,
  delivery_period     text,
  partial_shipment    text,
  transshipment       text,
  freight_insurance   text,
  country_of_origin   text,
  packing_details     text,
  tax_note            text,
  shipping_note       text,
  purpose             text,
  -- ── 2026-10-13 round 2 — quotation lifecycle + buyer-facing payment
  -- instructions. Draft quotes are fully editable/deletable and never
  -- shared by accident; 'Sent' is set by the Share/Mark-Sent flow.
  status              text NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Sent', 'Approved', 'Rejected', 'Expired')),
  payment_instructions text  -- bank-remittance paragraph for the buyer's bank (separate from payment_condition)
);
CREATE INDEX idx_b2b_quotations_company ON b2b_quotations(company_id, quote_date DESC);

CREATE TABLE b2b_payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quotation_id    uuid NOT NULL REFERENCES b2b_quotations(id) ON DELETE CASCADE,
  company_id      uuid NOT NULL REFERENCES companies(id),
  payment_date    date NOT NULL,
  amount          numeric(14,2) NOT NULL CHECK (amount > 0),
  payment_mode    text NOT NULL CHECK (payment_mode IN ('Cash', 'Bank Transfer', 'UPI', 'Cheque', 'Card', 'Advance')),
  reference_no    text,
  reference_date  date,
  realized        boolean NOT NULL DEFAULT true,
  remark          text,
  entered_by_employee_id uuid REFERENCES employees(id),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_b2b_payments_quotation ON b2b_payments(quotation_id);
CREATE INDEX idx_b2b_payments_company   ON b2b_payments(company_id, payment_date DESC);

ALTER TABLE b2b_inquiries     ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_inquiry_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_quotations    ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_payments      ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS allow_authenticated_all ON b2b_inquiries;
CREATE POLICY allow_authenticated_all ON b2b_inquiries FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_inquiry_items;
CREATE POLICY allow_authenticated_all ON b2b_inquiry_items FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_quotations;
CREATE POLICY allow_authenticated_all ON b2b_quotations FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_payments;
CREATE POLICY allow_authenticated_all ON b2b_payments FOR ALL TO authenticated USING (true) WITH CHECK (true);

-- ── 2026-09-30b (part 2, db/2026-09-30b-b2b-documents.sql): line items per
-- quotation (PI/CI print itemized tables) + the commercial-documents
-- register (Proforma Invoice / Commercial Invoice / Packing List), each
-- copy-numbered per quotation.
CREATE TABLE b2b_quotation_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quotation_id  uuid NOT NULL REFERENCES b2b_quotations(id) ON DELETE CASCADE,
  description   text NOT NULL,
  hsn_code      text,
  qty           numeric(12,3) NOT NULL CHECK (qty > 0),
  unit          text DEFAULT 'pcs',
  unit_price    numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  -- 2026-10-17b — WAS `GENERATED ALWAYS AS (round(qty * unit_price, 2))`.
  -- Area-priced lines ("per sq ft" + a size) must bill qty × L × W × rate,
  -- which a generated qty × rate column can never express, so the column is
  -- now APP-MAINTAINED: every writer sets it through lineAmount()
  -- (src/lib/b2b/erp.ts) — createQuotation / updateQuotation /
  -- saveEngineQuotation. Existing rows keep their qty × rate value.
  line_total    numeric(14,2) NOT NULL DEFAULT 0,
  display_order integer NOT NULL DEFAULT 0,
  -- 2026-10-13 — per-item product specifications the PI must carry
  -- (Size / Material / Manufacturing / Colour-design / Packaging), printed
  -- as a spec sub-line under each description. See
  -- db/2026-10-13-b2b-pi-export-fields.sql.
  size          text,
  material      text,
  manufacturing text,
  colour_design text,
  packaging     text,
  -- Round 2 — structured dimensions parsed from the free-typed `size` spec
  -- so the SIZE × QTY formulas (sq ft / sq mtr / CBM) compute identically
  -- everywhere. App formula: computeItemDims() in src/lib/b2b/erp.ts.
  size_length    numeric(10,2),
  size_width     numeric(10,2),
  size_thickness numeric(10,3),
  size_unit      text DEFAULT 'ft' CHECK (size_unit IN ('ft', 'm', 'cm', 'inch') OR size_unit IS NULL)
);
CREATE INDEX idx_b2b_quotation_items_quotation ON b2b_quotation_items(quotation_id, display_order);

CREATE TABLE b2b_documents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quotation_id  uuid NOT NULL REFERENCES b2b_quotations(id) ON DELETE CASCADE,
  company_id    uuid NOT NULL REFERENCES companies(id),
  doc_kind      text NOT NULL CHECK (doc_kind IN ('PI', 'CI', 'PL')),
  doc_no        text NOT NULL,          -- PI/Q-26-27-0001/01 (app-reserved)
  doc_date      date NOT NULL,
  copy_no       integer NOT NULL DEFAULT 1,   -- duplicate/triplicate marks on print
  printed_count integer NOT NULL DEFAULT 1,
  issued_by_employee_id uuid REFERENCES employees(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (quotation_id, doc_kind, copy_no)
);
CREATE INDEX idx_b2b_documents_quotation ON b2b_documents(quotation_id);
CREATE INDEX idx_b2b_documents_company   ON b2b_documents(company_id, doc_date DESC);

ALTER TABLE b2b_quotation_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_documents       ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS allow_authenticated_all ON b2b_quotation_items;
CREATE POLICY allow_authenticated_all ON b2b_quotation_items FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_documents;
CREATE POLICY allow_authenticated_all ON b2b_documents FOR ALL TO authenticated USING (true) WITH CHECK (true);

-- ── 2026-10-13 (db/2026-10-13-b2b-pi-export-fields.sql): company-level
-- export profile — seller's registered address / IEC / PAN / GSTIN / email /
-- phone AND the beneficiary bank details (name, branch, account, SWIFT,
-- intermediary) every PI/CI must carry. ONE row per company, filled once,
-- reused on every document; the print page falls back to "To be provided"
-- for anything left blank (never fabricates numbers).
CREATE TABLE IF NOT EXISTS b2b_export_profiles (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL UNIQUE REFERENCES companies(id),
  seller_address      text,   -- full registered/business address (line breaks allowed)
  iec                 text,   -- Importer Exporter Code
  pan                 text,
  gstin               text,
  email               text,
  phone               text,
  bank_beneficiary    text,   -- beneficiary name
  bank_name           text,
  bank_branch         text,
  bank_account        text,
  bank_swift          text,   -- SWIFT / BIC
  bank_intermediary   text,   -- correspondent/intermediary bank, if applicable
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE b2b_export_profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_export_profiles;
CREATE POLICY allow_authenticated_all ON b2b_export_profiles FOR ALL TO authenticated USING (true) WITH CHECK (true);

-- ── 2026-10-02d (B2B Export ERP) — the execution half of the spec, all
-- numbering app-reserved via reserve_next_number() like the register:
-- sales order → production → QC → packing → shipment, with the payment
-- schedule and follow-up queue beside them. ─────────────────────────────
CREATE TABLE b2b_sales_orders (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  order_no          text NOT NULL,           -- SO-26-27-0001 (app-reserved, scope 'B2B_SO')
  buyer_id          uuid REFERENCES b2b_buyers(id) ON DELETE SET NULL,
  inquiry_id        uuid REFERENCES b2b_inquiries(id) ON DELETE SET NULL,
  quotation_id      uuid REFERENCES b2b_quotations(id) ON DELETE SET NULL,
  order_date        date NOT NULL,
  delivery_date     date,
  destination_country text,
  incoterm          text,
  payment_terms     text,
  currency          varchar(3) NOT NULL DEFAULT 'INR' REFERENCES currencies(code),
  exchange_rate     numeric(16,6) NOT NULL DEFAULT 1 CHECK (exchange_rate > 0),  -- snapshot: 1 order-currency unit = X INR
  status            text NOT NULL DEFAULT 'Confirmed' CHECK (status IN ('Confirmed', 'In Production', 'QC', 'Packing', 'Ready to Dispatch', 'Booked', 'In Transit', 'Delivered', 'Closed', 'Cancelled')),
  -- cost buckets (app-maintained, all order-currency) for the order P&L
  -- / "why is profit low?" drill-down
  sales_value       numeric(14,2) NOT NULL DEFAULT 0,   -- SUM(items), kept in sync by the app
  product_cost      numeric(14,2) NOT NULL DEFAULT 0,
  labour_cost       numeric(14,2) NOT NULL DEFAULT 0,
  packing_cost      numeric(14,2) NOT NULL DEFAULT 0,
  freight_cost      numeric(14,2) NOT NULL DEFAULT 0,
  documentation_cost numeric(14,2) NOT NULL DEFAULT 0,
  bank_charges      numeric(14,2) NOT NULL DEFAULT 0,
  other_costs       numeric(14,2) NOT NULL DEFAULT 0,
  -- packing calculator output: cartons / net / gross / CBM
  pack_pcs_per_carton integer,
  pack_cartons      integer,
  pack_net_weight_kg  numeric(12,3),
  pack_gross_weight_kg numeric(12,3),
  pack_cbm          numeric(12,4),
  notes             text,
  entered_by_employee_id uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, order_no)
);
CREATE INDEX idx_b2b_sales_orders_company ON b2b_sales_orders(company_id, order_date DESC);
CREATE INDEX idx_b2b_sales_orders_status  ON b2b_sales_orders(company_id, status);
CREATE INDEX idx_b2b_sales_orders_buyer   ON b2b_sales_orders(buyer_id);

CREATE TABLE b2b_sales_order_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id      uuid NOT NULL REFERENCES b2b_sales_orders(id) ON DELETE CASCADE,
  product_id    uuid REFERENCES b2b_products(id) ON DELETE SET NULL,
  description   text NOT NULL,
  qty           numeric(12,2) NOT NULL CHECK (qty > 0),
  unit          text NOT NULL DEFAULT 'pcs',
  unit_price    numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  unit_cost     numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  -- 2026-10-17b — line_total was GENERATED (qty × unit_price); area-priced
  -- lines need qty × L × W × rate, so it is APP-MAINTAINED through
  -- lineAmount() like b2b_quotation_items.line_total. line_cost stays
  -- generated: cost stays per-piece (the engine's unitCost is per-unit).
  line_total    numeric(14,2) NOT NULL DEFAULT 0,
  line_cost     numeric(14,2) GENERATED ALWAYS AS (round(qty * unit_cost, 2)) STORED,
  display_order integer NOT NULL DEFAULT 0,
  -- 2026-10-17b — same size spec + parsed dims as the quotation lines
  -- ("kitna sq ft maal hua" must be answerable on the order too).
  size          text,
  size_length   numeric(10,2),
  size_width    numeric(10,2),
  size_thickness numeric(10,3),
  size_unit     text DEFAULT 'ft' CHECK (size_unit IN ('ft', 'm', 'cm', 'inch') OR size_unit IS NULL)
);
CREATE INDEX idx_b2b_sales_order_items_order ON b2b_sales_order_items(order_id, display_order);

CREATE TABLE b2b_productions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  production_no   text NOT NULL,             -- PRD-26-27-0001 (scope 'B2B_PRD')
  order_id        uuid REFERENCES b2b_sales_orders(id) ON DELETE SET NULL,
  product_id      uuid REFERENCES b2b_products(id) ON DELETE SET NULL,
  description     text NOT NULL,             -- product name snapshot
  planned_qty     numeric(12,2) NOT NULL CHECK (planned_qty > 0),
  produced_qty    numeric(12,2) NOT NULL DEFAULT 0 CHECK (produced_qty >= 0),
  start_date      date,
  due_date        date,
  status          text NOT NULL DEFAULT 'Planned' CHECK (status IN ('Planned', 'In Progress', 'Completed', 'Delayed')),
  current_stage   text NOT NULL DEFAULT 'Material Issue',
  stages          jsonb NOT NULL DEFAULT '["Material Issue","Cutting","Weaving","Stitching","Finishing","Washing","Ironing","Labeling","Packing","QC"]'::jsonb,
  priority        text NOT NULL DEFAULT 'Normal' CHECK (priority IN ('High', 'Normal', 'Low')),
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, production_no)
);
CREATE INDEX idx_b2b_productions_company ON b2b_productions(company_id, status);
CREATE INDEX idx_b2b_productions_order   ON b2b_productions(order_id);
CREATE INDEX idx_b2b_productions_due     ON b2b_productions(company_id, due_date) WHERE due_date IS NOT NULL AND status <> 'Completed';

CREATE TABLE b2b_qc_inspections (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  qc_no           text NOT NULL,             -- QC-26-27-0001 (scope 'B2B_QC')
  order_id        uuid REFERENCES b2b_sales_orders(id) ON DELETE SET NULL,
  production_id   uuid REFERENCES b2b_productions(id) ON DELETE SET NULL,
  product_id      uuid REFERENCES b2b_products(id) ON DELETE SET NULL,
  inspected_qty   numeric(12,2) NOT NULL CHECK (inspected_qty > 0),
  passed_qty      numeric(12,2) NOT NULL DEFAULT 0 CHECK (passed_qty >= 0),
  rejected_qty    numeric(12,2) NOT NULL DEFAULT 0 CHECK (rejected_qty >= 0),
  rework_qty      numeric(12,2) NOT NULL DEFAULT 0 CHECK (rework_qty >= 0),
  inspection_date date NOT NULL,
  inspector       text,
  remarks         text,
  entered_by_employee_id uuid REFERENCES employees(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, qc_no),
  CHECK (passed_qty + rejected_qty + rework_qty <= inspected_qty)
);
CREATE INDEX idx_b2b_qc_company ON b2b_qc_inspections(company_id, inspection_date DESC);
CREATE INDEX idx_b2b_qc_order   ON b2b_qc_inspections(order_id);

CREATE TABLE b2b_shipments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  shipment_no       text NOT NULL,           -- SHP-26-27-0001 (scope 'B2B_SHP')
  order_id          uuid REFERENCES b2b_sales_orders(id) ON DELETE SET NULL,
  status            text NOT NULL DEFAULT 'Booking' CHECK (status IN ('Booking', 'Ready', 'Stuffed', 'Departed', 'In Transit', 'Arrived', 'Delivered')),
  destination_country text,
  port_of_loading   text,
  port_of_discharge text,
  forwarder         text,
  shipping_line     text,
  container_no      text,
  seal_no           text,
  bl_awb            text,
  etd               date,
  eta               date,
  actual_departure  date,
  actual_arrival    date,
  freight_cost      numeric(14,2) NOT NULL DEFAULT 0,
  insurance_cost    numeric(14,2) NOT NULL DEFAULT 0,
  notes             text,
  entered_by_employee_id uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, shipment_no)
);
CREATE INDEX idx_b2b_shipments_company ON b2b_shipments(company_id, status);
CREATE INDEX idx_b2b_shipments_order   ON b2b_shipments(order_id);
CREATE INDEX idx_b2b_shipments_eta     ON b2b_shipments(company_id, eta) WHERE eta IS NOT NULL;

CREATE TABLE b2b_order_payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  order_id        uuid NOT NULL REFERENCES b2b_sales_orders(id) ON DELETE CASCADE,
  label           text NOT NULL DEFAULT 'Instalment',   -- Advance / Balance / Instalment N
  due_date        date NOT NULL,
  amount          numeric(14,2) NOT NULL CHECK (amount > 0),
  received_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (received_amount >= 0),
  received_date   date,
  payment_mode    text,
  reference_no    text,
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (received_amount <= amount)
);
CREATE INDEX idx_b2b_order_payments_order ON b2b_order_payments(order_id, due_date);
CREATE INDEX idx_b2b_order_payments_due   ON b2b_order_payments(company_id, due_date) WHERE received_amount < amount;

CREATE TABLE b2b_followups (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  entity_type     text NOT NULL CHECK (entity_type IN ('Buyer', 'Inquiry', 'Quotation', 'Order', 'Shipment')),
  entity_id       uuid NOT NULL,             -- polymorphic on purpose — no FK, any of the five can reference without cycles
  entity_label    text,                      -- denormalised name for the list
  due_date        date NOT NULL,
  note            text,
  done            boolean NOT NULL DEFAULT false,
  done_at         timestamptz,
  entered_by_employee_id uuid REFERENCES employees(id),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_b2b_followups_due ON b2b_followups(company_id, due_date) WHERE NOT done;
CREATE INDEX idx_b2b_followups_ent ON b2b_followups(entity_type, entity_id);

ALTER TABLE b2b_sales_orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_sales_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_productions       ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_qc_inspections    ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_shipments         ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_order_payments    ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_followups         ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_sales_orders;
CREATE POLICY allow_authenticated_all ON b2b_sales_orders FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_sales_order_items;
CREATE POLICY allow_authenticated_all ON b2b_sales_order_items FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_productions;
CREATE POLICY allow_authenticated_all ON b2b_productions FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_qc_inspections;
CREATE POLICY allow_authenticated_all ON b2b_qc_inspections FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_shipments;
CREATE POLICY allow_authenticated_all ON b2b_shipments FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_order_payments;
CREATE POLICY allow_authenticated_all ON b2b_order_payments FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS allow_authenticated_all ON b2b_followups;
CREATE POLICY allow_authenticated_all ON b2b_followups FOR ALL TO authenticated USING (true) WITH CHECK (true);

-- (Descriptions above are refreshed from the app''s live CAPABILITY_INFO
-- registry by sync_capabilities() on every Roles & Permissions page load,
-- so wording here is a bootstrap default only.)


-- ============================================================================
-- 2026-09-18: sync_capabilities - capability auto-sync from the app registry
-- ============================================================================
-- The Roles & Permissions page calls this with the app's live CAPABILITY_INFO
-- registry (src/lib/capability-info.ts) on every page load, so a new app
-- section appears in the matrix automatically after a deploy - no manual SQL.
-- Upserts codes + refreshes descriptions; NEVER touches role_capabilities
-- grants. Zero-arg call is a no-op (db/schema.sql's INSERT above stays the
-- fresh-database bootstrap). See
-- db/2026-09-18-orders-multi-photo-and-capability-sync.sql.
CREATE OR REPLACE FUNCTION sync_capabilities(
  p_codes        text[] DEFAULT NULL,
  p_descriptions text[] DEFAULT NULL
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_processed integer := 0;
  v_code      text;
  v_desc      text;
  i           int;
BEGIN
  IF p_codes IS NULL THEN
    RETURN 0;
  END IF;
  FOR i IN 1 .. array_length(p_codes, 1) LOOP
    v_code := btrim(coalesce(p_codes[i], ''));
    CONTINUE WHEN v_code = '';
    v_desc := NULL;
    IF p_descriptions IS NOT NULL AND i <= coalesce(array_length(p_descriptions, 1), 0) THEN
      v_desc := NULLIF(btrim(coalesce(p_descriptions[i], '')), '');
    END IF;
    INSERT INTO capabilities (code, description)
    VALUES (v_code, v_desc)
    ON CONFLICT (code) DO UPDATE
      SET description = COALESCE(EXCLUDED.description, capabilities.description);
    v_processed := v_processed + 1;
  END LOOP;
  RETURN v_processed;
END;
$func$;

COMMENT ON FUNCTION sync_capabilities(text[], text[]) IS
  '2026-09-18: upserts the app''s live CAPABILITY_INFO registry (src/lib/capability-info.ts) '
  'into capabilities with current descriptions, so new app sections appear in the '
  'Roles & Permissions matrix automatically after a deploy. Grants in role_capabilities '
  'are never touched. Zero-arg call is a no-op.';
INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, cap FROM roles r
JOIN (VALUES
  ('Order Entry',        'order_entry'), ('Order Entry', 'attendance_punch'), ('Order Entry', 'finished_stock_view'),
  ('Order Entry',        'task_management'),
  ('Logistics',          'csv_upload'),  ('Logistics',   'attendance_punch'), ('Logistics', 'finished_stock_view'),
  ('Logistics',          'task_management'),
  ('Finance',            'csv_upload'),  ('Finance', 'doc_entry'), ('Finance', 'stock_entry'),
  ('Finance',            'bill_payment'),('Finance', 'salary_admin'), ('Finance', 'statement_entry'),
  ('Finance',            'party_admin'),('Finance', 'exchange_rate_admin'), ('Finance', 'attendance_punch'),
  ('Finance',            'attendance_admin'), ('Finance', 'crm_dashboard'), ('Finance', 'invoicing'),
  ('Finance',            'ad_spend_entry'), -- 2026-08-08: Store-level Daily Spend module.
  ('Finance',            'ad_spend_report_all'), -- 2026-08-08: full cross-store report — see ad_spend_report_all comment above.
  ('Finance',            'finished_stock_view'),
  ('Finance',            'task_management'), ('Finance', 'task_admin'), -- 2026-08-11 (round 2): same set as attendance_punch/attendance_admin.
  ('Higher Authority',   'approve_level1'), ('Higher Authority', 'attendance_punch'), ('Higher Authority', 'crm_dashboard'),
  ('Higher Authority',   'ad_spend_entry'), ('Higher Authority', 'ad_spend_report_all'),
  ('Higher Authority',   'task_management'),
  ('MD',                 'approve_level2'), ('MD', 'company_item_admin'), ('MD', 'doc_entry'), ('MD', 'stock_entry'),
  ('MD',                 'statement_entry'), ('MD', 'party_admin'), ('MD', 'exchange_rate_admin'),
  ('MD',                 'attendance_punch'), ('MD', 'attendance_admin'), ('MD', 'hr_letters'), ('MD', 'crm_dashboard'),
  ('MD',                 'ad_spend_entry'), ('MD', 'ad_spend_report_all'), ('MD', 'finished_stock_view'),
  ('MD',                 'task_management'), ('MD', 'task_admin'), -- 2026-08-11 (round 2): "SABHI LOGO KI REPORT MD KE PASS DIKHE".
  ('MD',                 'employee_admin'), -- 2026-08-06: MD (the actual owner login) should be able to create new
                                             -- employee logins too, not just the separate Admin role — see pending
                                             -- item 12 ("naye user banane ka... sabhi kaam add karo").
  ('MD',                 'permissions_admin'), -- 2026-08-06: MD self-service permissions editor — item 2
                                                -- ("jisko jo permission set karni hai... vo md ke pass honi
                                                -- chhiaye vo apne login kar ke set kar sake").
  ('MD',                 'reports'), -- 2026-08-06: Universal Reports system (item 6) — MD (owner login) gets it too.
  ('MD',                 'invoicing'), -- 2026-08-06: Invoice Generation module.
  ('MD',                 'shipglobal_shipment'),
  ('MD',                 'courier_booking_shipment'), -- 2026-09-01
  ('MD',                 'help_center_admin'),
  ('Admin',              'permissions_admin'),
  ('Admin',              'company_item_admin'), ('Admin', 'employee_admin'), ('Admin', 'reports'), ('Admin', 'doc_entry'),
  ('Admin',              'invoicing'),
  ('Admin',              'stock_entry'), ('Admin', 'party_admin'), ('Admin', 'exchange_rate_admin'),
  ('Admin',              'attendance_punch'), ('Admin', 'attendance_admin'), ('Admin', 'hr_letters'), ('Admin', 'crm_dashboard'),
  ('Admin',              'ad_spend_entry'), ('Admin', 'ad_spend_report_all'), ('Admin', 'finished_stock_view'),
  ('Admin',              'task_management'), ('Admin', 'task_admin'), -- 2026-08-11 (round 2): "REPORT PURI RD LOHRA KO OR ADMIN KO DIKHE" — RD Lohra's login is this role.
  -- 2026-08-05: Admin is the account the owner actually logs in as day-to-
  -- day (unlike the old system's per-department role split) — give it every
  -- remaining capability too, so it's a true superuser role rather than
  -- missing exactly the ones (order_entry, csv_upload, etc.) an owner would
  -- hit first while testing/administering the system.
  ('Admin',              'order_entry'), ('Admin', 'csv_upload'), ('Admin', 'bill_payment'),
  ('Admin',              'salary_admin'), ('Admin', 'statement_entry'), ('Admin', 'approve_level1'),
  ('Admin',              'approve_level2'), ('Admin', 'shipglobal_shipment'), ('Admin', 'help_center_admin'),
  ('Admin',              'courier_booking_shipment'), -- 2026-09-01
  ('Finance',            'internal_expense_entry'), ('Admin', 'internal_expense_entry'), -- 2026-08-20: Gap 4, same grant set as bill_payment.
  ('Finance',            'freight_rate_admin'), ('MD', 'freight_rate_admin'), ('Admin', 'freight_rate_admin'), -- 2026-08-20: Gap 5 part 1, same grant set as exchange_rate_admin.
  ('Order Entry',        'freight_estimate'), ('Logistics', 'freight_estimate'), ('Finance', 'freight_estimate'),
  ('MD',                 'freight_estimate'), ('Admin', 'freight_estimate'),
  ('Listing',            'attendance_punch'), ('Listing', 'task_management'),
  ('Photoshop/Graphics', 'attendance_punch'), ('Photoshop/Graphics', 'task_management'),
  ('Inventory',          'stock_entry'), ('Inventory', 'attendance_punch'), ('Inventory', 'finished_stock_view'),
  ('Inventory',          'task_management'),
  ('Admin',              'data_export_admin'), ('MD', 'data_export_admin'), -- 2026-08-22: Backup Export, Admin/MD only.
  ('Admin',              'audit_log_view'), ('MD', 'audit_log_view'), -- 2026-08-24: Audit log, Admin/MD only to start.
  ('Admin',              'automation_admin'), ('MD', 'automation_admin'), -- 2026-08-24: Automation rules engine, Admin/MD only to start.
  ('Admin',              'performance_admin'), ('MD', 'performance_admin'), -- 2026-09-02: Performance & Awards ranking, Admin/MD only.
  ('Admin',              'courier_credentials_admin'), ('MD', 'courier_credentials_admin'), -- 2026-09-03: Courier Account Setup, Admin/MD only.
  ('Admin',              'error_log_view'), ('MD', 'error_log_view') -- 2026-09-08: Error Tab, Admin/MD only.
) AS rc(role_name, cap) ON rc.role_name = r.name;


-- =============================================================================
-- SECTION 17j — 2026-10-02: TeamOffice report-parity columns
-- (folded from db/2026-10-02-employee-department.sql +
--  db/2026-10-02-attendance-punch-geo.sql — dated files are one-time
--  patches for the LIVE Supabase DB, never replayed on a fresh schema.)
-- =============================================================================
-- Department column + filter on the attendance report suite
-- (Daily/Monthly/Periodic/Yearly/Location/Leave/Salary).
-- 2026-10-02b: promoted to a structured org entity — the free-text column
-- (db/2026-10-02-employee-department.sql, same day) is migrated into the
-- departments table below and dropped there; fresh databases only ever
-- see the structured form.
CREATE TABLE departments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  name        text NOT NULL,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
CREATE INDEX idx_departments_company ON departments(company_id);
COMMENT ON TABLE departments IS
  'Structured org departments per company (TeamOffice parity). employees.department_id points here; reports join for the Department column/filter. Manage from /dashboard/admin/departments.';
ALTER TABLE employees
  ADD COLUMN department_id uuid REFERENCES departments(id);
COMMENT ON COLUMN employees.department_id IS
  'Department this employee belongs to (NULL = unassigned, renders as "—"). Formerly free-text employees.department.';

-- Web-Punch GPS capture (best-effort browser geolocation at Punch In/Out;
-- server-side paths — login-hook auto punch, logout punch-out, TeamOffice
-- import — have no browser to ask and stay NULL). Powers the Location and
-- GPS report pages. numeric(9,6) ≈ 0.11 m precision.
ALTER TABLE attendance
  ADD COLUMN punch_in_lat numeric(9,6);
ALTER TABLE attendance
  ADD COLUMN punch_in_lng numeric(9,6);
ALTER TABLE attendance
  ADD COLUMN punch_out_lat numeric(9,6);
ALTER TABLE attendance
  ADD COLUMN punch_out_lng numeric(9,6);
COMMENT ON COLUMN attendance.punch_in_lat IS
  'Browser geolocation at Punch In (best-effort, NULL when unavailable/denied). Pairs with punch_in_lng — rendered as a maps link by the GPS report.';
COMMENT ON COLUMN attendance.punch_out_lat IS
  'Browser geolocation at Punch Out (best-effort, NULL when unavailable/denied). Pairs with punch_out_lng.';

-- 2026-10-02c — GPS Approve/Pending/Rejected review workflow: every
-- captured Web-Punch fix starts Pending; admins decide from
-- /dashboard/attendance/admin/gps-approvals. None = no coords to review.
ALTER TABLE attendance
  ADD COLUMN gps_status text NOT NULL DEFAULT 'None'
  CHECK (gps_status IN ('None', 'Pending', 'Approved', 'Rejected'));
ALTER TABLE attendance
  ADD COLUMN gps_decided_by_employee_id uuid REFERENCES employees(id);
ALTER TABLE attendance
  ADD COLUMN gps_decided_at timestamptz;
ALTER TABLE attendance
  ADD COLUMN gps_decision_remark text;
COMMENT ON COLUMN attendance.gps_status IS
  'Web-Punch GPS review workflow: None (no coords to review) / Pending / Approved / Rejected. Set to Pending when punch_in/out_lat,lng is captured; decided from /dashboard/attendance/admin/gps-approvals.';
COMMENT ON COLUMN attendance.gps_decision_remark IS
  'Admin remark recorded with the Approve/Rejected decision (optional).';


-- =============================================================================
-- VENDOR AGREEMENTS (folded from db/2026-11-03-vendor-agreements.sql)
-- =============================================================================
-- Agreement Generator: configurable letterhead, version-controlled templates
-- (legal-review gate), unique NKM-AGR-YYYY-NNNNNN numbers, immutable PDF
-- versions, sharing logs, signature records, audit history and expiring
-- vendor access tokens. NOTE: the private storage bucket that belongs with
-- these tables is created only by the dated file — `storage.buckets` does not
-- exist in the plain Postgres cluster this file is tested against.
CREATE TABLE agreement_letterhead_settings (
  company_id          uuid PRIMARY KEY REFERENCES companies(id),
  logo_url            text,
  legal_name          text,
  address             text,
  email               text,
  website             text,
  phone               text,
  gstin               text,
  footer_text         text,
  signature_url       text,
  brand_color         text NOT NULL DEFAULT '#0f172a',
  accent_color        text NOT NULL DEFAULT '#b45309',
  font_family         text NOT NULL DEFAULT 'Helvetica'
                        CHECK (font_family IN ('Helvetica', 'Times-Roman', 'Courier')),
  updated_by          uuid REFERENCES employees(id),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agreement_templates (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                text NOT NULL UNIQUE,
  title               text NOT NULL,
  version             integer NOT NULL DEFAULT 1 CHECK (version > 0),
  status              text NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft', 'legal_review', 'active', 'retired')),
  legally_reviewed_by text,
  legally_reviewed_on date,
  activated_at        timestamptz,
  retired_at          timestamptz,
  notes               text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agreement_number_counters (
  year       integer PRIMARY KEY,
  last_value integer NOT NULL DEFAULT 0
);

CREATE OR REPLACE FUNCTION next_agreement_ref(p_year integer) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_next integer;
BEGIN
  INSERT INTO agreement_number_counters(year, last_value)
  VALUES (p_year, 1)
  ON CONFLICT (year) DO UPDATE SET last_value = agreement_number_counters.last_value + 1
  RETURNING last_value INTO v_next;

  RETURN format('NKM-AGR-%s-%s', p_year, lpad(v_next::text, 6, '0'));
END;
$$;

CREATE TABLE agreement_documents (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref_no                 text NOT NULL UNIQUE,
  company_id             uuid NOT NULL REFERENCES companies(id),
  vendor_party_id        uuid REFERENCES parties(id),
  vendor_name_snapshot   text NOT NULL,
  template_slug          text NOT NULL,
  template_version       integer NOT NULL DEFAULT 1,
  included_clause_slugs  text[] NOT NULL DEFAULT '{}',
  status                 text NOT NULL DEFAULT 'draft'
                           CHECK (status IN ('draft', 'generated', 'shared', 'signed_received',
                                             'countersigned', 'active', 'renewed', 'terminated')),
  effective_date         date NOT NULL,
  field_values           jsonb NOT NULL DEFAULT '{}'::jsonb,
  include_witnesses      boolean NOT NULL DEFAULT true,
  document_version       integer NOT NULL DEFAULT 0,
  created_by             uuid NOT NULL REFERENCES employees(id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  last_shared_at         timestamptz,
  activated_at           timestamptz,
  terminated_at          timestamptz,
  terminated_reason      text,
  renewal_of             uuid REFERENCES agreement_documents(id),
  notes                  text
);
CREATE INDEX idx_agreement_documents_company ON agreement_documents(company_id, status);
CREATE INDEX idx_agreement_documents_vendor ON agreement_documents(vendor_party_id);
CREATE INDEX idx_agreement_documents_created ON agreement_documents(created_at DESC);

CREATE TABLE agreement_vendor_details (
  document_id       uuid PRIMARY KEY REFERENCES agreement_documents(id) ON DELETE CASCADE,
  legal_name        text NOT NULL,
  business_name     text,
  contact_person    text,
  designation       text,
  address           text NOT NULL,
  city              text,
  state             text,
  country           text,
  postal_code       text,
  email             text,
  whatsapp          text,
  gstin             text,
  registration_no   text,
  category          text,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agreement_document_versions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id       uuid NOT NULL REFERENCES agreement_documents(id) ON DELETE CASCADE,
  version           integer NOT NULL CHECK (version > 0),
  pdf_path          text NOT NULL,
  pdf_sha256        text NOT NULL,
  pdf_size          integer,
  template_version  integer NOT NULL,
  content_snapshot  jsonb NOT NULL DEFAULT '{}'::jsonb,
  generated_by      uuid REFERENCES employees(id),
  generated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version)
);
CREATE INDEX idx_agreement_versions_document ON agreement_document_versions(document_id, version DESC);

CREATE TABLE agreement_sharing_logs (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id          uuid NOT NULL REFERENCES agreement_documents(id) ON DELETE CASCADE,
  version_id           uuid REFERENCES agreement_document_versions(id),
  channel              text NOT NULL CHECK (channel IN ('whatsapp', 'email', 'download', 'vendor_link')),
  provider             text,
  status               text NOT NULL CHECK (status IN ('initiated', 'sent', 'failed', 'manual_attach_required')),
  phone                text,
  message              text,
  provider_message_id  text,
  actor_employee_id    uuid REFERENCES employees(id),
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_agreement_sharing_document ON agreement_sharing_logs(document_id, created_at DESC);

CREATE TABLE agreement_signature_records (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id        uuid NOT NULL REFERENCES agreement_documents(id) ON DELETE CASCADE,
  version_id         uuid REFERENCES agreement_document_versions(id),
  kind               text NOT NULL CHECK (kind IN ('vendor', 'counter')),
  method             text NOT NULL CHECK (method IN ('scanned_upload', 'esign_provider')),
  signer_name        text NOT NULL,
  signer_designation text,
  signed_on          date,
  pdf_path           text NOT NULL,
  pdf_sha256         text NOT NULL,
  verification       jsonb NOT NULL DEFAULT '{}'::jsonb,
  uploaded_by        uuid REFERENCES employees(id),
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_agreement_signatures_document ON agreement_signature_records(document_id, kind);

CREATE TABLE agreement_history (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id         uuid NOT NULL REFERENCES agreement_documents(id) ON DELETE CASCADE,
  action              text NOT NULL CHECK (action IN (
                        'created', 'template_selected', 'pdf_generated', 'pdf_regenerated',
                        'pdf_downloaded', 'whatsapp_share_initiated', 'whatsapp_shared',
                        'vendor_link_created', 'vendor_link_opened', 'signed_received',
                        'countersigned', 'activated', 'renewed', 'terminated', 'updated',
                        'letterhead_updated')),
  actor_employee_id   uuid REFERENCES employees(id),
  actor_name          text,
  note                text,
  meta                jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_agreement_history_document ON agreement_history(document_id, created_at DESC);

CREATE TABLE agreement_access_links (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id     uuid NOT NULL REFERENCES agreement_documents(id) ON DELETE CASCADE,
  token_hash      text NOT NULL UNIQUE,
  purpose         text NOT NULL DEFAULT 'view_and_upload'
                    CHECK (purpose IN ('view', 'view_and_upload')),
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  created_by      uuid REFERENCES employees(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_used_at    timestamptz,
  use_count       integer NOT NULL DEFAULT 0
);
CREATE INDEX idx_agreement_access_document ON agreement_access_links(document_id);

-- RLS: enabled + forced with no policies (service-role only), like hr_letters.
ALTER TABLE agreement_letterhead_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE agreement_letterhead_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE agreement_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE agreement_templates FORCE ROW LEVEL SECURITY;
ALTER TABLE agreement_number_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE agreement_number_counters FORCE ROW LEVEL SECURITY;
ALTER TABLE agreement_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE agreement_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE agreement_vendor_details ENABLE ROW LEVEL SECURITY;
ALTER TABLE agreement_vendor_details FORCE ROW LEVEL SECURITY;
ALTER TABLE agreement_document_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE agreement_document_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE agreement_sharing_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE agreement_sharing_logs FORCE ROW LEVEL SECURITY;
ALTER TABLE agreement_signature_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE agreement_signature_records FORCE ROW LEVEL SECURITY;
ALTER TABLE agreement_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE agreement_history FORCE ROW LEVEL SECURITY;
ALTER TABLE agreement_access_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE agreement_access_links FORCE ROW LEVEL SECURITY;

REVOKE ALL ON agreement_letterhead_settings FROM anon, authenticated;
REVOKE ALL ON agreement_templates FROM anon, authenticated;
REVOKE ALL ON agreement_number_counters FROM anon, authenticated;
REVOKE ALL ON agreement_documents FROM anon, authenticated;
REVOKE ALL ON agreement_vendor_details FROM anon, authenticated;
REVOKE ALL ON agreement_document_versions FROM anon, authenticated;
REVOKE ALL ON agreement_sharing_logs FROM anon, authenticated;
REVOKE ALL ON agreement_signature_records FROM anon, authenticated;
REVOKE ALL ON agreement_history FROM anon, authenticated;
REVOKE ALL ON agreement_access_links FROM anon, authenticated;

INSERT INTO agreement_templates (slug, title, version, status)
VALUES
  ('master-nda',             'Master Confidentiality & NDA Agreement', 1, 'draft'),
  ('manufacturer-supplier',  'Manufacturer & Rug Supplier Agreement', 1, 'draft'),
  ('design-ip',              'Rug Design & Intellectual Property Protection Agreement', 1, 'draft'),
  ('international-ecommerce','International E-commerce Vendor Agreement', 1, 'draft'),
  ('data-protection',        'Customer & Marketplace Data Protection Agreement', 1, 'draft'),
  ('software-developer',     'Software Developer & IT Vendor Agreement', 1, 'draft'),
  ('photographer-creative',  'Photographer & Creative Agency Agreement', 1, 'draft'),
  ('logistics-fulfilment',   'Logistics & Fulfilment Agreement', 1, 'draft'),
  ('custom',                 'Custom Agreement', 1, 'draft')
ON CONFLICT (slug) DO NOTHING;


-- =============================================================================
-- RETURN REQUESTS (folded from db/2026-11-03b-return-approval.sql)
-- =============================================================================
-- Refunds stay immediate; RETURNS are a request that only takes effect when an
-- MD/Admin approves it. See the dated file's header for the full rule.
CREATE TABLE return_requests (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id           uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  company_id         uuid NOT NULL REFERENCES companies(id),
  requested_by       uuid REFERENCES employees(id),
  requested_at       timestamptz NOT NULL DEFAULT now(),
  reason             text NOT NULL,
  note               text,
  refund_amount      numeric(14, 2),
  refund_currency    text,
  refund_date        date,
  status             text NOT NULL DEFAULT 'Pending'
                       CHECK (status IN ('Pending', 'Approved', 'Rejected')),
  decided_by         uuid REFERENCES employees(id),
  decided_at         timestamptz,
  decision_note      text,
  applied_refund_id  uuid REFERENCES order_refunds(id),
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_return_requests_company_status ON return_requests(company_id, status, requested_at DESC);
CREATE INDEX idx_return_requests_order ON return_requests(order_id);
CREATE INDEX idx_return_requests_requested_by ON return_requests(requested_by, status);
CREATE UNIQUE INDEX idx_return_requests_one_pending ON return_requests(order_id) WHERE status = 'Pending';

ALTER TABLE return_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE return_requests FORCE ROW LEVEL SECURITY;
REVOKE ALL ON return_requests FROM anon, authenticated;

INSERT INTO capabilities (code, description)
VALUES ('return_approval', 'Approve or reject customer return requests (release the refund and mark the order Returned)')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, 'return_approval'
FROM roles r
WHERE r.name IN ('MD', 'Admin')
ON CONFLICT (role_id, capability_code) DO NOTHING;


-- =============================================================================
-- OLD SHEET NAME -> NEW TABLE/VIEW MAPPING  (see SCHEMA_NOTES.md for full detail)
-- =============================================================================
-- README                              -> (n/a — this file + SCHEMA_NOTES.md)
-- Lists                               -> enum types (section 1) + item_categories / sizes / currencies / stores tables
-- All_Orders_Master + Nyko Mart +
--   Rugara + CASA ARRA                -> orders  (ONE table, company_id FK)
-- Counters                            -> sequence_counters + reserve_next_number()
-- Company_Stores + Company_Registry   -> companies + stores
-- Employees                           -> employees (+ roles, capabilities, role_capabilities)
-- Activity Report                     -> employee_order_activity_view
-- SKU_Master                          -> skus
-- Party Master                        -> parties
-- Exchange Rate Master                -> exchange_rates
-- Company_Profiles                    -> company_profiles
-- Dispatch & Invoice                  -> dispatch_invoices
-- Freight Bill                        -> freight_bills
-- Duty & Tax Bill                     -> duty_tax_bills
-- Shipping Bills                      -> shipping_bills
-- Purchase Bill                       -> purchase_bills
-- Freight Reconciliation              -> freight_bill_awb_assignments (manual data) + freight_reconciliation_view (computed) + freight_bill_variance_view (DIFRANCE AMOUNT)
-- Duty Reconciliation                 -> duty_bill_awb_assignments (manual data) + duty_reconciliation_view (computed)
-- Portal Payment Reconciliation       -> portal_payment_reconciliation
-- Bank Statement                      -> bank_statement_lines
-- (2026-09-17: Bank & Card Reconciliation extends it -> bank_recon_accounts +
--  bank_recon_links + bank_statement_columns; see SECTION 17d)
-- Etsy Ledger                         -> etsy_ledger_lines
-- eBay Transaction Report             -> ebay_transaction_lines
-- eBay Freight Invoice                -> ebay_freight_invoice_lines
-- eBay Shipment & Customs Report      -> ebay_shipment_customs_lines
-- eBay Prepaid Wallet Ledger          -> ebay_wallet_ledger_lines
-- eBay Tax Invoice Detail             -> ebay_tax_invoice_lines
-- Amazon Transactions (UK/GBP + US/USD) -> amazon_transactions
-- Etsy Monthly Tax Invoice            -> etsy_monthly_tax_invoices
-- eBay Financial Summary Report       -> ebay_financial_summary (+ ebay_financial_summary_computed_view)
-- eBay Financial statement (monthly)  -> ebay_monthly_financial_statement
-- Net Revenue                         -> net_revenue_view
-- Dispatch & Refund + FBA Refund +
--   No Dispatch & Refund              -> refunds  (ONE table, `source` discriminator)
-- Washing Data                        -> washing_entries
-- Debit Note                          -> debit_notes
-- Credit Note                         -> credit_notes
-- Internal Invoice                    -> internal_invoices
-- Stock Master                        -> stock_items (catalog) + stock_current_view (computed)
-- Stock In                            -> stock_in
-- Stock Out                           -> stock_out
-- Bill Pass Register                  -> bill_pass_register
-- Sale & Profit Ledger                -> sale_profit_ledger
-- P&L Dashboard                       -> pl_dashboard_by_company_view + pl_dashboard_by_month_view
-- Attendance                          -> attendance
-- Letter Log                          -> hr_letters
-- Vendor Agreements                   -> agreement_documents
--                                         (+ agreement_vendor_details / _document_versions /
--                                          _sharing_logs / _signature_records / _history /
--                                          _access_links / _letterhead_settings / _templates)
-- B2B Inquiries (2026-09-30)           -> b2b_inquiries + b2b_inquiry_items
--                                         + b2b_quotations + b2b_payments
-- (CRM Dashboard alerts, getAlerts_)  -> data_quality_alerts_view
-- =============================================================================

-- =============================================================================
-- 2026-11-05 — REFUND UPDATE / DELETE, ATOMIC
-- =============================================================================
-- A refund edit touches TWO rows (order_refunds + the credit note it
-- generated); a delete touches up to FOUR (refund, credit note, finished
-- stock, its movement) plus the return request that released it. PostgREST
-- cannot span those in one client-side transaction, so the writes live in
-- these two functions and every effect either lands or none does. The app
-- validates capability, the refund cap and currency conversion first, then
-- passes the already-computed values in — no financial maths happens here.
-- See db/2026-11-05-refund-edit-delete-and-measurement.sql.

CREATE OR REPLACE FUNCTION apply_order_refund_update(
  p_refund_id uuid,
  p_employee_id uuid,
  p_amount numeric,
  p_currency varchar,
  p_date date,
  p_reason text,
  p_qty numeric,
  p_payment_mode text,
  p_reference_no text,
  p_remarks text,
  p_basis numeric,
  p_order_value numeric,
  p_shipping numeric,
  p_duty numeric,
  p_inr numeric,
  p_usd numeric,
  p_refund_type refund_type
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id uuid;
  v_cn_id uuid;
BEGIN
  UPDATE order_refunds SET
    refund_amount = p_amount,
    refund_currency = p_currency,
    refund_date = p_date,
    reason = p_reason,
    refund_qty = p_qty,
    payment_mode = p_payment_mode,
    reference_no = p_reference_no,
    remarks = p_remarks,
    refund_basis_percent = p_basis,
    order_value_refund_amount = coalesce(p_order_value, 0),
    shipping_refund_amount = coalesce(p_shipping, 0),
    duty_refund_amount = coalesce(p_duty, 0),
    refund_amount_inr = p_inr,
    refund_amount_usd = p_usd,
    updated_at = now(),
    updated_by_employee_id = p_employee_id
  WHERE id = p_refund_id
  RETURNING order_id, credit_note_id INTO v_order_id, v_cn_id;

  IF v_order_id IS NULL THEN
    RAISE EXCEPTION 'Refund % not found', p_refund_id;
  END IF;

  -- The auto-generated Credit Note is part of the same financial record —
  -- amount, date, currency split and FULL/PARTIAL label move with the
  -- refund. A credit note belonging to a DIFFERENT order is never touched.
  IF v_cn_id IS NOT NULL THEN
    UPDATE credit_notes SET
      credit_note_date = p_date,
      refund_amount = p_amount,
      refund_amt_usd = CASE WHEN p_currency = 'USD' THEN p_amount ELSE NULL END,
      refund_amt_inr = CASE WHEN p_currency = 'INR' THEN p_amount ELSE NULL END,
      refund_type = p_refund_type,
      remark = p_reason
    WHERE id = v_cn_id AND order_id = v_order_id;
  END IF;

  RETURN v_order_id;
END;
$$;

CREATE OR REPLACE FUNCTION apply_order_refund_delete(
  p_refund_id uuid,
  p_employee_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_refund order_refunds%ROWTYPE;
  v_order orders%ROWTYPE;
  v_cn_in_use integer := 0;
  v_restock numeric := 0;
  v_net_restocked numeric := 0;
  v_reverse numeric := 0;
  v_stock_id uuid;
  v_cn_id uuid;
BEGIN
  SELECT * INTO v_refund FROM order_refunds WHERE id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Refund not found.');
  END IF;

  SELECT * INTO v_order FROM orders WHERE id = v_refund.order_id;

  -- Deleting the credit note would silently pull a document the finance
  -- ledger already uses. Refuse instead of cascading money away; the user
  -- removes that linkage first, then deletes the refund.
  IF v_refund.credit_note_id IS NOT NULL THEN
    SELECT
      (SELECT count(*) FROM bill_pass_register WHERE credit_note_id = v_refund.credit_note_id)
      + (SELECT count(*) FROM bill_pass_register_adjustments WHERE credit_note_id = v_refund.credit_note_id)
      + (SELECT count(*) FROM refunds WHERE credit_note_id = v_refund.credit_note_id)
    INTO v_cn_in_use;
    IF v_cn_in_use > 0 THEN
      RETURN jsonb_build_object(
        'ok', false,
        'error', 'This refund''s credit note is already linked in the finance ledger. Remove that linkage first, then delete the refund.'
      );
    END IF;
  END IF;

  -- Undo exactly what the refund put into stock, and only once: net of any
  -- earlier reversal for this order. The creation path restocks the purchased
  -- qty when there is one, else the order's own qty (see saveOrderRefundCore).
  SELECT coalesce(sum(qty), 0) INTO v_restock FROM purchase_bills WHERE order_id = v_order.id;
  IF v_restock <= 0 THEN
    v_restock := coalesce(v_order.qty, 0);
  END IF;
  SELECT coalesce(sum(
           CASE
             WHEN reason = 'auto_restock_return_refund' THEN qty_change
             WHEN reason = 'auto_restock_reversal_refund_deleted' THEN -qty_change
             ELSE 0
           END), 0)
    INTO v_net_restocked
    FROM finished_stock_movements
   WHERE order_id = v_order.id;
  v_reverse := least(greatest(v_net_restocked, 0), v_restock);

  IF v_reverse > 0 THEN
    SELECT id INTO v_stock_id FROM finished_stock
     WHERE item_category_id = v_order.item_category_id
       AND sku_label = coalesce(v_order.sku_label, '')
       AND size_label = coalesce(v_order.size_label, '')
     LIMIT 1;
    IF v_stock_id IS NOT NULL THEN
      UPDATE finished_stock
         SET qty = greatest(qty - v_reverse::integer, 0), updated_at = now()
       WHERE id = v_stock_id;
    END IF;
    INSERT INTO finished_stock_movements
      (item_category_id, sku_label, size_label, qty_change, reason, order_id, entry_by_employee_id)
    VALUES
      (v_order.item_category_id, coalesce(v_order.sku_label, ''), coalesce(v_order.size_label, ''),
       -v_reverse::integer, 'auto_restock_reversal_refund_deleted', v_order.id, p_employee_id);
  END IF;

  -- A return request that released this refund keeps its Approved status and
  -- decision trail; only the dangling pointer is removed (it is a RESTRICT
  -- foreign key, so the refund row cannot go otherwise).
  UPDATE return_requests SET applied_refund_id = NULL WHERE applied_refund_id = p_refund_id;

  v_cn_id := v_refund.credit_note_id;
  IF v_cn_id IS NOT NULL THEN
    DELETE FROM credit_notes WHERE id = v_cn_id;
  END IF;
  DELETE FROM order_refunds WHERE id = p_refund_id;

  RETURN jsonb_build_object(
    'ok', true,
    'order_id', v_order.id,
    'order_ref_no', v_order.ref_no,
    'reversed_qty', v_reverse,
    'credit_note_id', v_cn_id
  );
END;
$$;

-- Service-role only: these are financial mutations and the app already
-- enforces the capability check before calling them.
REVOKE ALL ON FUNCTION apply_order_refund_update(uuid, uuid, numeric, varchar, date, text, numeric, text, text, text, numeric, numeric, numeric, numeric, numeric, numeric, refund_type) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION apply_order_refund_delete(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION apply_order_refund_update(uuid, uuid, numeric, varchar, date, text, numeric, text, text, text, numeric, numeric, numeric, numeric, numeric, numeric, refund_type) TO service_role;
GRANT EXECUTE ON FUNCTION apply_order_refund_delete(uuid, uuid) TO service_role;


-- =============================================================================
-- 2026-11-06 — RETURN LIFECYCLE, MEASUREMENT EXTENSIONS, BIOMETRIC ATTENDANCE
-- (folded from db/2026-11-06-return-lifecycle-measurement-biometric.sql)
-- =============================================================================
ALTER TABLE return_requests
  ADD COLUMN IF NOT EXISTS request_type text NOT NULL DEFAULT 'Return',
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_by uuid REFERENCES employees(id),
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by uuid REFERENCES employees(id);
ALTER TABLE return_requests DROP CONSTRAINT IF EXISTS return_requests_status_check;
ALTER TABLE return_requests
  ADD CONSTRAINT return_requests_status_check
  CHECK (status IN ('Pending', 'Approved', 'Rejected', 'Cancelled'));
ALTER TABLE return_requests DROP CONSTRAINT IF EXISTS return_requests_request_type_check;
ALTER TABLE return_requests
  ADD CONSTRAINT return_requests_request_type_check
  CHECK (request_type IN ('Return', 'Refund'));
CREATE OR REPLACE FUNCTION set_return_requests_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS return_requests_set_updated_at ON return_requests;
CREATE TRIGGER return_requests_set_updated_at
  BEFORE UPDATE ON return_requests
  FOR EACH ROW EXECUTE FUNCTION set_return_requests_updated_at();
CREATE INDEX IF NOT EXISTS idx_return_requests_mine
  ON return_requests(requested_by, requested_at DESC);

ALTER TABLE company_measurement_settings
  ADD COLUMN IF NOT EXISTS enabled_length_units text[] NOT NULL DEFAULT ARRAY['MM','CM','MTR','INCH','FT'],
  ADD COLUMN IF NOT EXISTS enabled_area_units text[] NOT NULL DEFAULT ARRAY['SQ_MM','SQ_CM','SQ_MTR','SQ_INCH','SQ_FT'],
  ADD COLUMN IF NOT EXISTS enabled_weight_units text[] NOT NULL DEFAULT ARRAY['G','KG','TON'],
  ADD COLUMN IF NOT EXISTS enabled_quantity_units text[] NOT NULL DEFAULT ARRAY['PCS','SET','BOX','UNIT'],
  ADD COLUMN IF NOT EXISTS default_weight_unit text NOT NULL DEFAULT 'KG',
  ADD COLUMN IF NOT EXISTS default_quantity_unit text NOT NULL DEFAULT 'PCS',
  ADD COLUMN IF NOT EXISTS rounding_mode text NOT NULL DEFAULT 'HALF_UP'
    CHECK (rounding_mode IN ('HALF_UP', 'UP', 'DOWN')),
  ADD COLUMN IF NOT EXISTS module_defaults jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE washing_entries
  ADD COLUMN IF NOT EXISTS length_value numeric(14,4),
  ADD COLUMN IF NOT EXISTS length_unit text,
  ADD COLUMN IF NOT EXISTS width_value numeric(14,4),
  ADD COLUMN IF NOT EXISTS width_unit text,
  ADD COLUMN IF NOT EXISTS area_value numeric(18,6),
  ADD COLUMN IF NOT EXISTS area_display_unit text,
  ADD COLUMN IF NOT EXISTS rate_input_value numeric(14,2),
  ADD COLUMN IF NOT EXISTS rate_unit text,
  ADD COLUMN IF NOT EXISTS measurement_precision integer,
  ADD COLUMN IF NOT EXISTS measurement_rounding text;

ALTER TABLE internal_expenses
  ADD COLUMN IF NOT EXISTS qty numeric(14,3),
  ADD COLUMN IF NOT EXISTS qty_unit text,
  ADD COLUMN IF NOT EXISTS unit_rate numeric(14,2),
  ADD COLUMN IF NOT EXISTS measurement_mode text
    CHECK (measurement_mode IS NULL OR measurement_mode IN ('COUNT', 'WEIGHT', 'AREA', 'LENGTH'));

ALTER TABLE attendance
  ADD COLUMN IF NOT EXISTS attendance_verification text,
  ADD COLUMN IF NOT EXISTS biometric_device_id uuid,
  ADD COLUMN IF NOT EXISTS biometric_in_at timestamptz,
  ADD COLUMN IF NOT EXISTS biometric_out_at timestamptz,
  ADD COLUMN IF NOT EXISTS oms_punch_in timestamptz,
  ADD COLUMN IF NOT EXISTS oms_punch_out timestamptz,
  ADD COLUMN IF NOT EXISTS late_minutes integer,
  ADD COLUMN IF NOT EXISTS early_departure_minutes integer,
  ADD COLUMN IF NOT EXISTS overtime_minutes integer,
  ADD COLUMN IF NOT EXISTS missing_punch text
    CHECK (missing_punch IS NULL OR missing_punch IN ('IN', 'OUT')),
  ADD COLUMN IF NOT EXISTS biometric_synced_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_attendance_verification
  ON attendance(attendance_date, attendance_verification);

CREATE TABLE IF NOT EXISTS biometric_devices (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  device_key        text NOT NULL UNIQUE,
  name              text NOT NULL,
  vendor            text,
  model             text,
  mode              text NOT NULL DEFAULT 'PUSH' CHECK (mode IN ('PUSH', 'PULL')),
  endpoint_url      text,
  api_key_hash      text NOT NULL,
  api_key_last4     text NOT NULL,
  active            boolean NOT NULL DEFAULT true,
  last_event_at     timestamptz,
  last_sync_at      timestamptz,
  created_by        uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
CREATE TABLE IF NOT EXISTS attendance_shifts (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id             uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name                   text NOT NULL,
  start_time             time NOT NULL DEFAULT '09:30',
  end_time               time NOT NULL DEFAULT '18:30',
  grace_minutes          integer NOT NULL DEFAULT 15 CHECK (grace_minutes >= 0 AND grace_minutes <= 240),
  half_day_minutes       integer NOT NULL DEFAULT 240 CHECK (half_day_minutes > 0),
  overtime_after_minutes integer NOT NULL DEFAULT 0 CHECK (overtime_after_minutes >= 0),
  active                 boolean NOT NULL DEFAULT true,
  created_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
CREATE TABLE IF NOT EXISTS biometric_employee_map (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  device_id         uuid NOT NULL REFERENCES biometric_devices(id) ON DELETE CASCADE,
  employee_id       uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  device_employee_id text NOT NULL,
  shift_id          uuid REFERENCES attendance_shifts(id) ON DELETE SET NULL,
  active            boolean NOT NULL DEFAULT true,
  created_by        uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (device_id, device_employee_id),
  UNIQUE (device_id, employee_id)
);
CREATE TABLE IF NOT EXISTS biometric_punch_events (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  device_id          uuid NOT NULL REFERENCES biometric_devices(id) ON DELETE CASCADE,
  device_employee_id text NOT NULL,
  employee_id        uuid REFERENCES employees(id) ON DELETE SET NULL,
  mapping_id         uuid REFERENCES biometric_employee_map(id) ON DELETE SET NULL,
  punch_at           timestamptz NOT NULL,
  direction          text NOT NULL DEFAULT 'AUTO' CHECK (direction IN ('IN', 'OUT', 'AUTO')),
  source_event_id    text,
  raw_payload        jsonb,
  status             text NOT NULL DEFAULT 'Processed'
                       CHECK (status IN ('Processed', 'Duplicate', 'Failed', 'Unmapped')),
  error              text,
  attendance_id      uuid REFERENCES attendance(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_biometric_events_punch_unique
  ON biometric_punch_events(device_id, device_employee_id, punch_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_biometric_events_source_unique
  ON biometric_punch_events(device_id, source_event_id)
  WHERE source_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_biometric_events_date
  ON biometric_punch_events(company_id, punch_at DESC);
CREATE INDEX IF NOT EXISTS idx_biometric_events_status
  ON biometric_punch_events(status, created_at DESC);

-- Server-only biometric tables (service role bypasses RLS).
ALTER TABLE biometric_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE biometric_devices FORCE ROW LEVEL SECURITY;
ALTER TABLE attendance_shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_shifts FORCE ROW LEVEL SECURITY;
ALTER TABLE biometric_employee_map ENABLE ROW LEVEL SECURITY;
ALTER TABLE biometric_employee_map FORCE ROW LEVEL SECURITY;
ALTER TABLE biometric_punch_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE biometric_punch_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON biometric_devices FROM anon, authenticated;
REVOKE ALL ON attendance_shifts FROM anon, authenticated;
REVOKE ALL ON biometric_employee_map FROM anon, authenticated;
REVOKE ALL ON biometric_punch_events FROM anon, authenticated;

-- =============================================================================
-- SECTION 17k — 2026-11-14: INDIAN CUSTOMS EXCHANGE RATE MODULE
-- (folded from db/2026-11-14-customs-exchange-rate-module.sql — the dated file
--  also renames the pre-existing snapshot table, which a fresh database never
--  has; here `customs_rate_snapshot` is already created above.)
--
-- Permanent, effective-dated customs rate register with separate import/export
-- rates, source document reference + checksum, verification workflow, an
-- append-only audit trail and a sync log. The module reads it through
-- get_customs_exchange_rate_as_of() and src/lib/customs/.
-- =============================================================================
CREATE TABLE customs_exchange_rates (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  currency_code          varchar(3) NOT NULL REFERENCES currencies(code),
  currency_name          text,
  currency_unit          integer NOT NULL DEFAULT 1 CHECK (currency_unit IN (1, 10, 100, 1000)),
  import_rate            numeric(18,8) CHECK (import_rate IS NULL OR import_rate > 0),
  export_rate            numeric(18,8) NOT NULL CHECK (export_rate > 0),
  effective_start_date   date NOT NULL,
  effective_end_date     date,
  notification_no        text,
  notification_date      date,
  verification_status    text NOT NULL DEFAULT 'pending'
                           CHECK (verification_status IN
                             ('pending', 'verified', 'rejected', 'source_unavailable',
                              'extraction_failed', 'superseded')),
  source                 text NOT NULL DEFAULT 'manual'
                           CHECK (source IN ('icegate', 'cbic', 'admin_csv',
                                             'admin_document', 'manual', 'mirror')),
  source_url             text,
  source_document_ref    text,
  source_checksum        text,
  extraction_confidence  numeric(5,2) CHECK (extraction_confidence IS NULL
                             OR (extraction_confidence >= 0 AND extraction_confidence <= 100)),
  validation_notes       text,
  raw_payload            jsonb,
  fetched_at             timestamptz NOT NULL DEFAULT now(),
  verified_by            uuid REFERENCES employees(id),
  verified_by_name       text,
  verified_at            timestamptz,
  created_by             uuid REFERENCES employees(id),
  supersedes_id          uuid REFERENCES customs_exchange_rates(id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customs_rates_date_range
    CHECK (effective_end_date IS NULL OR effective_end_date >= effective_start_date)
);
COMMENT ON TABLE customs_exchange_rates IS
  'Permanent Indian Customs exchange-rate register: one effective-dated row per currency per notification, import and export rates stored separately and never rounded, with source document reference + checksum and verification status. Verified rows are immutable (see customs_exchange_rates_guard).';

CREATE UNIQUE INDEX idx_customs_rates_verified_unique
  ON customs_exchange_rates (currency_code, effective_start_date)
  WHERE verification_status = 'verified';
CREATE UNIQUE INDEX idx_customs_rates_checksum_unique
  ON customs_exchange_rates (source_checksum, currency_code)
  WHERE source_checksum IS NOT NULL;
CREATE INDEX idx_customs_rates_lookup
  ON customs_exchange_rates (currency_code, effective_start_date DESC, effective_end_date);
CREATE INDEX idx_customs_rates_status
  ON customs_exchange_rates (verification_status, effective_start_date DESC);
CREATE INDEX idx_customs_rates_notification
  ON customs_exchange_rates (notification_no);

CREATE TABLE customs_exchange_rate_audit (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rate_id            uuid REFERENCES customs_exchange_rates(id) ON DELETE CASCADE,
  action             text NOT NULL CHECK (action IN
                       ('insert', 'update', 'approve', 'reject', 'supersede',
                        'delete', 'sync', 'upload')),
  actor_employee_id  uuid REFERENCES employees(id),
  actor_name         text,
  changes            jsonb,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_customs_rate_audit_rate
  ON customs_exchange_rate_audit (rate_id, created_at DESC);
CREATE INDEX idx_customs_rate_audit_created
  ON customs_exchange_rate_audit (created_at DESC);

CREATE OR REPLACE FUNCTION customs_exchange_rates_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.verification_status IN ('verified', 'superseded') THEN
      RAISE EXCEPTION
        'Customs rate % (%) is % and cannot be deleted — insert a corrected row instead.',
        OLD.id, OLD.currency_code, OLD.verification_status;
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.verification_status = 'verified' THEN
    IF NEW.currency_code        IS DISTINCT FROM OLD.currency_code
       OR NEW.currency_unit     IS DISTINCT FROM OLD.currency_unit
       OR NEW.import_rate       IS DISTINCT FROM OLD.import_rate
       OR NEW.export_rate       IS DISTINCT FROM OLD.export_rate
       OR NEW.effective_start_date IS DISTINCT FROM OLD.effective_start_date
       OR NEW.notification_no   IS DISTINCT FROM OLD.notification_no
       OR NEW.source_checksum   IS DISTINCT FROM OLD.source_checksum THEN
      RAISE EXCEPTION
        'A verified customs rate is immutable. Insert a corrected row that supersedes %, do not edit it.',
        OLD.id;
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER trg_customs_exchange_rates_guard
  BEFORE UPDATE OR DELETE ON customs_exchange_rates
  FOR EACH ROW EXECUTE FUNCTION customs_exchange_rates_guard();

CREATE OR REPLACE FUNCTION customs_exchange_rates_touch() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TRIGGER trg_customs_exchange_rates_touch
  BEFORE UPDATE ON customs_exchange_rates
  FOR EACH ROW EXECUTE FUNCTION customs_exchange_rates_touch();

CREATE TABLE customs_rate_sync_log (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  trigger_source text NOT NULL DEFAULT 'manual'
                   CHECK (trigger_source IN ('cron', 'manual', 'upload')),
  status         text NOT NULL DEFAULT 'running'
                   CHECK (status IN ('running', 'success', 'partial', 'failed',
                                     'source_unavailable')),
  provider       text,
  source_url     text,
  rows_extracted integer NOT NULL DEFAULT 0,
  rows_verified  integer NOT NULL DEFAULT 0,
  rows_pending   integer NOT NULL DEFAULT 0,
  message        text,
  details        jsonb,
  actor_employee_id uuid REFERENCES employees(id),
  actor_name     text
);
CREATE INDEX idx_customs_sync_started ON customs_rate_sync_log (started_at DESC);
CREATE INDEX idx_customs_sync_status  ON customs_rate_sync_log (status, started_at DESC);

CREATE OR REPLACE FUNCTION get_customs_exchange_rate_as_of(
  p_currency_code varchar(3),
  p_as_of date
)
RETURNS TABLE (
  id                  uuid,
  currency_code       varchar(3),
  currency_name       text,
  currency_unit       integer,
  import_rate         numeric(18,8),
  export_rate         numeric(18,8),
  effective_start_date date,
  effective_end_date  date,
  notification_no     text,
  notification_date   date,
  source              text,
  source_url          text,
  source_document_ref text,
  verification_status text,
  verified_at         timestamptz
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT r.id, r.currency_code, r.currency_name, r.currency_unit,
         r.import_rate, r.export_rate, r.effective_start_date,
         r.effective_end_date, r.notification_no, r.notification_date,
         r.source, r.source_url, r.source_document_ref,
         r.verification_status, r.verified_at
  FROM customs_exchange_rates r
  WHERE r.currency_code = upper(p_currency_code)
    AND r.verification_status = 'verified'
    AND r.effective_start_date <= p_as_of
    AND (r.effective_end_date IS NULL OR r.effective_end_date >= p_as_of)
  ORDER BY r.effective_start_date DESC, r.verified_at DESC NULLS LAST
  LIMIT 1;
$$;
REVOKE ALL ON FUNCTION get_customs_exchange_rate_as_of(varchar, date) FROM PUBLIC;

ALTER TABLE customs_exchange_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE customs_exchange_rates FORCE ROW LEVEL SECURITY;
ALTER TABLE customs_exchange_rate_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE customs_exchange_rate_audit FORCE ROW LEVEL SECURITY;
ALTER TABLE customs_rate_sync_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE customs_rate_sync_log FORCE ROW LEVEL SECURITY;
ALTER TABLE customs_rate_snapshot ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON customs_exchange_rates, customs_exchange_rate_audit, customs_rate_sync_log FROM anon, authenticated;

INSERT INTO capabilities (code, description) VALUES
  ('customs_rate_view',  'View Indian Customs exchange rates (current + historical) and use the customs conversion calculator'),
  ('customs_rate_admin', 'Sync, upload and approve/reject Indian Customs exchange rate data — Admin/MD only')
ON CONFLICT (code) DO UPDATE SET description = EXCLUDED.description;

INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, x.cap
FROM roles r
JOIN (VALUES
  ('Admin',     'customs_rate_view'),
  ('MD',        'customs_rate_view'),
  ('Finance',   'customs_rate_view'),
  ('Logistics', 'customs_rate_view'),
  ('Admin',     'customs_rate_admin'),
  ('MD',        'customs_rate_admin')
) AS x(role_name, cap) ON x.role_name = r.name
ON CONFLICT DO NOTHING;


-- =============================================================================
-- SECTION 32 — INVENTORY MANAGEMENT MODULE (finished goods)
-- Folded in from db/2026-11-14c-inventory-management-module.sql on 2026-11-14.
-- Staged balances, reservations, immutable ledger, processing/manufacturing,
-- and challan issue as the only customer-stock deduction. See that file at the
-- top of the db/ folder for the full rationale and invariants.
-- (citext is created by the base schema; the RLS block below needs the
-- authenticated role, which Supabase provides.)
-- =============================================================================

-- =============================================================================
-- 2026-11-14c — INVENTORY MANAGEMENT MODULE (finished goods)
-- =============================================================================
-- WHY A NEW MODULE, NOT A REWRITE
--   The app already had two stock systems, both kept exactly as they are:
--     * stock_in / stock_out + stock_current_view — RAW MATERIAL received
--       from / sent to vendors, PCS only, party-based (Section 10 of
--       db/schema.sql, /dashboard/stock).
--     * finished_stock / finished_stock_movements — a tiny auto-restocked
--       counter for cancelled+refunded orders (/dashboard/inventory).
--   Neither models what this module needs: per-SKU staged balances (raw,
--   printing, washing, QC, ready, rejected), area in SQ FT, reservations
--   against customer orders, and the rule that a challan ISSUE is what
--   physically deducts finished stock. Those are new tables, prefixed
--   `inventory_`, and nothing existing was dropped or restructured.
--
-- CORE INVARIANTS (enforced in the database, not just the UI)
--   1. Stock only changes through inventory_apply_movement(), which locks the
--      balance row, writes an immutable ledger row, and refuses negative
--      quantities.
--   2. A quantity can only be in ONE stage at a time: inventory_transfer_stage
--      debits and credits in the same transaction.
--   3. PCS and SQ FT move together; SQ FT is derived per variant
--      (length_ft × width_ft) and may be overridden only through the audited
--      adjustment path.
--   4. inventory_issue_challan() is the ONLY writer of stage 'DISPATCHED' and
--      the only thing that reduces READY for a customer dispatch. It is
--      idempotent by status: a second call on an ISSUED challan returns
--      already_issued without deducting again.
--   5. Cancelling an ISSUED challan reverses it in one transaction, but only
--      before dispatch. After dispatch the goods come back through the QC /
--      customer-return path, never by a silent stock restore.
--
-- Run once in the Supabase SQL editor. Re-runnable: every object is
-- CREATE ... IF NOT EXISTS / CREATE OR REPLACE, policies are dropped first,
-- and the capability seed uses ON CONFLICT DO NOTHING.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. CATEGORY WORKFLOW SETTINGS
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_category_settings (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  item_category_id      uuid NOT NULL REFERENCES item_categories(id),
  is_order_based        boolean NOT NULL DEFAULT false, -- cotton rugs: purchase after order
  requires_printing     boolean NOT NULL DEFAULT false,
  requires_washing      boolean NOT NULL DEFAULT false,
  manufacturing_enabled boolean NOT NULL DEFAULT false,
  sqft_tracked          boolean NOT NULL DEFAULT true,
  active                boolean NOT NULL DEFAULT true,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, item_category_id)
);

-- ---------------------------------------------------------------------------
-- 2. PRODUCT MASTER + VARIANTS (each size/colour gets its own balance)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_products (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  item_category_id      uuid NOT NULL REFERENCES item_categories(id),
  name                  text NOT NULL,
  product_code          citext NOT NULL,
  image_url             text,
  stock_unit            text NOT NULL DEFAULT 'PCS' CHECK (stock_unit IN ('PCS', 'SQFT')),
  purchase_type         text NOT NULL DEFAULT 'DIRECT' CHECK (purchase_type IN ('DIRECT', 'ORDER_BASED')),
  manufacturing_enabled boolean NOT NULL DEFAULT false,
  processing_required   boolean NOT NULL DEFAULT false,
  min_stock_pcs         numeric(14,3) NOT NULL DEFAULT 0 CHECK (min_stock_pcs >= 0),
  active                boolean NOT NULL DEFAULT true,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, product_code)
);

CREATE TABLE IF NOT EXISTS inventory_product_variants (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id      uuid NOT NULL REFERENCES inventory_products(id) ON DELETE CASCADE,
  sku             citext NOT NULL UNIQUE,
  size_label      text NOT NULL DEFAULT '',
  colour          text NOT NULL DEFAULT '',
  length_ft       numeric(8,3) CHECK (length_ft IS NULL OR length_ft > 0),
  width_ft        numeric(8,3) CHECK (width_ft IS NULL OR width_ft > 0),
  -- Area per piece, derived so two people can never disagree about it.
  -- 4 × 6 ft → 24.0000 sq ft. Null when the product has no meaningful area.
  sqft_per_piece  numeric(14,4) GENERATED ALWAYS AS (
    CASE WHEN length_ft IS NOT NULL AND width_ft IS NOT NULL
         THEN round(length_ft * width_ft, 4) ELSE NULL END
  ) STORED,
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, size_label, colour)
);
CREATE INDEX IF NOT EXISTS idx_inventory_variants_product ON inventory_product_variants(product_id);

-- ---------------------------------------------------------------------------
-- 3. WAREHOUSES
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_warehouses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  name        text NOT NULL,
  code        citext NOT NULL,
  address     text,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

-- ---------------------------------------------------------------------------
-- 4. BALANCES (one row per variant + warehouse + stage)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_balances (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  variant_id    uuid NOT NULL REFERENCES inventory_product_variants(id),
  warehouse_id  uuid NOT NULL REFERENCES inventory_warehouses(id),
  stage         text NOT NULL CHECK (stage IN
                  ('RAW', 'PRINTING', 'WASHING', 'MANUFACTURING', 'QC', 'READY', 'REJECTED', 'DISPATCHED')),
  pcs           numeric(14,3) NOT NULL DEFAULT 0,
  sqft          numeric(16,3) NOT NULL DEFAULT 0,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (variant_id, warehouse_id, stage),
  CHECK (pcs >= 0),
  CHECK (sqft >= 0)
);
CREATE INDEX IF NOT EXISTS idx_inventory_balances_company ON inventory_balances(company_id, stage);

-- ---------------------------------------------------------------------------
-- 5. IMMUTABLE LEDGER — the single source of truth for stock history
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_ledger (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id),
  variant_id         uuid NOT NULL REFERENCES inventory_product_variants(id),
  warehouse_id       uuid NOT NULL REFERENCES inventory_warehouses(id),
  stage              text NOT NULL,
  tx_type            text NOT NULL,
  pcs_delta          numeric(14,3) NOT NULL DEFAULT 0,
  sqft_delta         numeric(16,3) NOT NULL DEFAULT 0,
  prev_pcs           numeric(14,3) NOT NULL,
  new_pcs            numeric(14,3) NOT NULL,
  prev_sqft          numeric(16,3) NOT NULL,
  new_sqft           numeric(16,3) NOT NULL,
  ref_type           text,
  ref_id             uuid,
  ref_no             text,
  remarks            text,
  actor_employee_id  uuid REFERENCES employees(id),
  idempotency_key    text,
  reversal_of        uuid REFERENCES inventory_ledger(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (new_pcs >= 0),
  CHECK (new_sqft >= 0)
);
CREATE INDEX IF NOT EXISTS idx_inventory_ledger_variant ON inventory_ledger(variant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inventory_ledger_company ON inventory_ledger(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inventory_ledger_ref ON inventory_ledger(ref_type, ref_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_ledger_idem
  ON inventory_ledger(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Ledger rows are append-only. Corrections are reversal entries, never edits.
CREATE OR REPLACE FUNCTION inventory_ledger_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'inventory_ledger is immutable: % is not allowed. Write a reversal entry instead.', TG_OP;
END;
$$;
DROP TRIGGER IF EXISTS trg_inventory_ledger_immutable ON inventory_ledger;
CREATE TRIGGER trg_inventory_ledger_immutable
  BEFORE UPDATE OR DELETE ON inventory_ledger
  FOR EACH ROW EXECUTE FUNCTION inventory_ledger_immutable();

-- ---------------------------------------------------------------------------
-- 6. RESERVATIONS (order-wise, never double-reserved)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_reservations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id),
  order_id           uuid NOT NULL REFERENCES orders(id),
  variant_id         uuid NOT NULL REFERENCES inventory_product_variants(id),
  warehouse_id       uuid NOT NULL REFERENCES inventory_warehouses(id),
  pcs                numeric(14,3) NOT NULL CHECK (pcs > 0),
  sqft               numeric(16,3) NOT NULL DEFAULT 0 CHECK (sqft >= 0),
  fulfilled_pcs      numeric(14,3) NOT NULL DEFAULT 0 CHECK (fulfilled_pcs >= 0),
  fulfilled_sqft     numeric(16,3) NOT NULL DEFAULT 0 CHECK (fulfilled_sqft >= 0),
  status             text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'FULFILLED', 'RELEASED', 'CANCELLED')),
  created_by         uuid REFERENCES employees(id),
  release_reason     text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (fulfilled_pcs <= pcs)
);
-- One live reservation per order + variant + warehouse, so the same stock can
-- never be promised twice by a double-clicked confirm.
CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_reservations_active
  ON inventory_reservations(order_id, variant_id, warehouse_id)
  WHERE status = 'ACTIVE';

-- ---------------------------------------------------------------------------
-- 7. PRINTING / WASHING JOBS
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_processing_jobs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  job_no              text UNIQUE,
  order_id            uuid REFERENCES orders(id),
  variant_id          uuid NOT NULL REFERENCES inventory_product_variants(id),
  warehouse_id        uuid NOT NULL REFERENCES inventory_warehouses(id),
  process             text NOT NULL CHECK (process IN ('PRINTING', 'WASHING')),
  vendor_party_id     uuid REFERENCES parties(id),
  pcs_sent            numeric(14,3) NOT NULL CHECK (pcs_sent > 0),
  sqft_sent           numeric(16,3) NOT NULL DEFAULT 0,
  pcs_accepted        numeric(14,3) NOT NULL DEFAULT 0,
  sqft_accepted       numeric(16,3) NOT NULL DEFAULT 0,
  pcs_rejected        numeric(14,3) NOT NULL DEFAULT 0,
  sqft_rejected       numeric(16,3) NOT NULL DEFAULT 0,
  status              text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PARTIAL', 'COMPLETED', 'CANCELLED')),
  sent_date           date NOT NULL DEFAULT CURRENT_DATE,
  expected_date       date,
  completed_at        timestamptz,
  remarks             text,
  created_by          uuid REFERENCES employees(id),
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_processing_company ON inventory_processing_jobs(company_id, status);

CREATE TABLE IF NOT EXISTS inventory_processing_movements (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id          uuid NOT NULL REFERENCES inventory_processing_jobs(id) ON DELETE CASCADE,
  movement        text NOT NULL CHECK (movement IN ('SENT', 'COMPLETED')),
  pcs             numeric(14,3) NOT NULL DEFAULT 0,
  sqft            numeric(16,3) NOT NULL DEFAULT 0,
  accepted_pcs    numeric(14,3) NOT NULL DEFAULT 0,
  accepted_sqft   numeric(16,3) NOT NULL DEFAULT 0,
  rejected_pcs    numeric(14,3) NOT NULL DEFAULT 0,
  rejected_sqft   numeric(16,3) NOT NULL DEFAULT 0,
  created_by      uuid REFERENCES employees(id),
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 8. MANUFACTURING JOBS (kurtis, table cloth, table runner)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_manufacturing_jobs (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  job_no                text UNIQUE,
  variant_id            uuid NOT NULL REFERENCES inventory_product_variants(id),
  warehouse_id          uuid NOT NULL REFERENCES inventory_warehouses(id),
  planned_pcs           numeric(14,3) NOT NULL CHECK (planned_pcs > 0),
  planned_sqft          numeric(16,3) NOT NULL DEFAULT 0,
  produced_pcs          numeric(14,3) NOT NULL DEFAULT 0,
  produced_sqft         numeric(16,3) NOT NULL DEFAULT 0,
  accepted_pcs          numeric(14,3) NOT NULL DEFAULT 0,
  accepted_sqft         numeric(16,3) NOT NULL DEFAULT 0,
  rejected_pcs          numeric(14,3) NOT NULL DEFAULT 0,
  rejected_sqft         numeric(16,3) NOT NULL DEFAULT 0,
  material_consumption  jsonb NOT NULL DEFAULT '{}'::jsonb,
  wastage_note          text,
  responsible_employee_id uuid REFERENCES employees(id),
  start_date            date,
  completed_at          timestamptz,
  status                text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PARTIAL', 'COMPLETED', 'CANCELLED')),
  remarks               text,
  created_by            uuid REFERENCES employees(id),
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_manufacturing_company ON inventory_manufacturing_jobs(company_id, status);

-- ---------------------------------------------------------------------------
-- 9. CHALLANS — issue is what deducts stock
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_challans (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  chalan_no      text UNIQUE,
  chalan_date    date NOT NULL DEFAULT CURRENT_DATE,
  party_id       uuid REFERENCES parties(id),
  status         text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ISSUED', 'CANCELLED')),
  issue_date     date,
  issued_by      uuid REFERENCES employees(id),
  dispatched_at  timestamptz,
  cancelled_at   timestamptz,
  cancelled_by   uuid REFERENCES employees(id),
  cancel_reason  text,
  remarks        text,
  created_by     uuid REFERENCES employees(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_challans_company ON inventory_challans(company_id, status, chalan_date DESC);

CREATE TABLE IF NOT EXISTS inventory_challan_lines (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chalan_id    uuid NOT NULL REFERENCES inventory_challans(id) ON DELETE CASCADE,
  order_id     uuid REFERENCES orders(id),
  variant_id   uuid NOT NULL REFERENCES inventory_product_variants(id),
  warehouse_id uuid NOT NULL REFERENCES inventory_warehouses(id),
  pcs          numeric(14,3) NOT NULL CHECK (pcs > 0),
  sqft         numeric(16,3) NOT NULL DEFAULT 0 CHECK (sqft >= 0),
  remarks      text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_challan_lines_chalan ON inventory_challan_lines(chalan_id);

-- Per-company document numbers, same reserve_next_number()/format_document_no()
-- machinery as every other document in this app.
CREATE OR REPLACE FUNCTION trg_inventory_challan_no() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_short text;
  v_num   integer;
BEGIN
  IF NEW.chalan_no IS NULL THEN
    SELECT short_code INTO v_short FROM companies WHERE id = NEW.company_id;
    v_num := reserve_next_number(NEW.company_id, 'DOC_IC', true, COALESCE(NEW.chalan_date, CURRENT_DATE));
    NEW.chalan_no := format_document_no(v_short, 'IC', fy_label(COALESCE(NEW.chalan_date, CURRENT_DATE)), v_num);
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_inventory_challans_no ON inventory_challans;
CREATE TRIGGER trg_inventory_challans_no
  BEFORE INSERT ON inventory_challans
  FOR EACH ROW EXECUTE FUNCTION trg_inventory_challan_no();

CREATE OR REPLACE FUNCTION trg_inventory_processing_no() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_short text;
  v_num   integer;
  v_code  text := CASE WHEN NEW.process = 'PRINTING' THEN 'PR' ELSE 'WS' END;
BEGIN
  IF NEW.job_no IS NULL THEN
    SELECT short_code INTO v_short FROM companies WHERE id = NEW.company_id;
    v_num := reserve_next_number(NEW.company_id, 'DOC_' || v_code, true, COALESCE(NEW.sent_date, CURRENT_DATE));
    NEW.job_no := format_document_no(v_short, v_code, fy_label(COALESCE(NEW.sent_date, CURRENT_DATE)), v_num);
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_inventory_processing_jobs_no ON inventory_processing_jobs;
CREATE TRIGGER trg_inventory_processing_jobs_no
  BEFORE INSERT ON inventory_processing_jobs
  FOR EACH ROW EXECUTE FUNCTION trg_inventory_processing_no();

-- ---------------------------------------------------------------------------
-- 10. ADJUSTMENTS, AUDIT, IDEMPOTENCY
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_adjustments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  variant_id  uuid NOT NULL REFERENCES inventory_product_variants(id),
  warehouse_id uuid NOT NULL REFERENCES inventory_warehouses(id),
  stage       text NOT NULL,
  pcs_delta   numeric(14,3) NOT NULL,
  sqft_delta  numeric(16,3) NOT NULL,
  reason      text NOT NULL,
  remarks     text NOT NULL,
  ledger_id   uuid REFERENCES inventory_ledger(id),
  created_by  uuid REFERENCES employees(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS inventory_audit_logs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  entity      text NOT NULL,
  entity_id   uuid,
  action      text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_employee_id uuid REFERENCES employees(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_audit_entity ON inventory_audit_logs(entity, entity_id);

CREATE TABLE IF NOT EXISTS inventory_idempotency (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  idempotency_key text NOT NULL,
  operation       text NOT NULL,
  result          jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, idempotency_key)
);

-- ---------------------------------------------------------------------------
-- 11. ATOMIC STOCK ENGINE
-- ---------------------------------------------------------------------------
-- The ONLY function that changes a balance. Locks the balance row, validates
-- the resulting quantity, updates the balance and appends a ledger row, all in
-- the caller's transaction.
CREATE OR REPLACE FUNCTION inventory_apply_movement(
  p_company_id    uuid,
  p_variant_id    uuid,
  p_warehouse_id  uuid,
  p_stage         text,
  p_pcs_delta     numeric,
  p_sqft_delta    numeric,
  p_tx_type       text,
  p_ref_type      text DEFAULT NULL,
  p_ref_id        uuid DEFAULT NULL,
  p_ref_no        text DEFAULT NULL,
  p_remarks       text DEFAULT NULL,
  p_actor         uuid DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL
) RETURNS TABLE (new_pcs numeric, new_sqft numeric, ledger_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_before_pcs  numeric(14,3);
  v_before_sqft numeric(16,3);
  v_pcs         numeric(14,3);
  v_sqft        numeric(16,3);
  v_ledger      uuid;
  v_seen        integer;
BEGIN
  IF p_stage NOT IN ('RAW', 'PRINTING', 'WASHING', 'MANUFACTURING', 'QC', 'READY', 'REJECTED', 'DISPATCHED') THEN
    RAISE EXCEPTION 'Unknown stock stage %', p_stage;
  END IF;
  IF COALESCE(p_pcs_delta, 0) = 0 AND COALESCE(p_sqft_delta, 0) = 0 THEN
    RAISE EXCEPTION 'A stock movement needs a non-zero PCS or SQ FT quantity.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM inventory_product_variants v
    JOIN inventory_products pr ON pr.id = v.product_id
    WHERE v.id = p_variant_id AND pr.company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'Variant % does not belong to this company.', p_variant_id;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM inventory_warehouses w WHERE w.id = p_warehouse_id AND w.company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'Warehouse % does not belong to this company.', p_warehouse_id;
  END IF;

  -- Idempotency: a retried request returns the balance the first call produced
  -- instead of applying the movement twice.
  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO inventory_idempotency (company_id, idempotency_key, operation)
    VALUES (p_company_id, p_idempotency_key, p_tx_type)
    ON CONFLICT (company_id, idempotency_key) DO NOTHING;
    GET DIAGNOSTICS v_seen = ROW_COUNT;
    IF v_seen = 0 THEN
      SELECT pcs, sqft INTO v_pcs, v_sqft FROM inventory_balances
       WHERE variant_id = p_variant_id AND warehouse_id = p_warehouse_id AND stage = p_stage;
      RETURN QUERY SELECT COALESCE(v_pcs, 0), COALESCE(v_sqft, 0), NULL::uuid;
      RETURN;
    END IF;
  END IF;

  -- Create the balance row if this is the first movement, then lock it so two
  -- concurrent movements cannot both read the same "before" quantity.
  INSERT INTO inventory_balances (company_id, variant_id, warehouse_id, stage, pcs, sqft)
  VALUES (p_company_id, p_variant_id, p_warehouse_id, p_stage, 0, 0)
  ON CONFLICT (variant_id, warehouse_id, stage) DO NOTHING;

  SELECT pcs, sqft INTO v_before_pcs, v_before_sqft
  FROM inventory_balances
  WHERE variant_id = p_variant_id AND warehouse_id = p_warehouse_id AND stage = p_stage
  FOR UPDATE;

  v_pcs  := round(v_before_pcs + COALESCE(p_pcs_delta, 0), 3);
  v_sqft := round(v_before_sqft + COALESCE(p_sqft_delta, 0), 3);

  IF v_pcs < 0 OR v_sqft < -0.0005 THEN
    RAISE EXCEPTION 'INSUFFICIENT_STOCK: % at stage % has % PCS / % SQ FT, movement needs % PCS / % SQ FT.',
      p_variant_id, p_stage, v_before_pcs, v_before_sqft, p_pcs_delta, p_sqft_delta;
  END IF;
  -- Absorb sub-millimetre float noise rather than storing -0.000.
  IF v_pcs < 0 THEN v_pcs := 0; END IF;
  IF v_sqft < 0 THEN v_sqft := 0; END IF;

  UPDATE inventory_balances
  SET pcs = v_pcs, sqft = v_sqft, updated_at = now()
  WHERE variant_id = p_variant_id AND warehouse_id = p_warehouse_id AND stage = p_stage;

  INSERT INTO inventory_ledger (
    company_id, variant_id, warehouse_id, stage, tx_type,
    pcs_delta, sqft_delta, prev_pcs, new_pcs, prev_sqft, new_sqft,
    ref_type, ref_id, ref_no, remarks, actor_employee_id, idempotency_key
  ) VALUES (
    p_company_id, p_variant_id, p_warehouse_id, p_stage, p_tx_type,
    COALESCE(p_pcs_delta, 0), COALESCE(p_sqft_delta, 0), v_before_pcs, v_pcs, v_before_sqft, v_sqft,
    p_ref_type, p_ref_id, p_ref_no, p_remarks, p_actor, p_idempotency_key
  ) RETURNING id INTO v_ledger;

  RETURN QUERY SELECT v_pcs, v_sqft, v_ledger;
END;
$$;

-- Move PCS/SQ FT from one stage to another in exactly one transaction, so the
-- same goods are never counted in two stages.
CREATE OR REPLACE FUNCTION inventory_transfer_stage(
  p_company_id   uuid,
  p_variant_id   uuid,
  p_warehouse_id uuid,
  p_from_stage   text,
  p_to_stage     text,
  p_pcs          numeric,
  p_sqft         numeric,
  p_tx_type      text,
  p_ref_type     text DEFAULT NULL,
  p_ref_id       uuid DEFAULT NULL,
  p_ref_no       text DEFAULT NULL,
  p_remarks      text DEFAULT NULL,
  p_actor        uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_to_pcs  numeric;
  v_to_sqft numeric;
BEGIN
  IF p_pcs IS NULL OR p_pcs <= 0 THEN
    RAISE EXCEPTION 'Transfer quantity must be greater than zero.';
  END IF;
  PERFORM inventory_apply_movement(
    p_company_id, p_variant_id, p_warehouse_id, p_from_stage,
    -p_pcs, -COALESCE(p_sqft, 0), p_tx_type, p_ref_type, p_ref_id, p_ref_no, p_remarks, p_actor, NULL
  );
  SELECT new_pcs, new_sqft INTO v_to_pcs, v_to_sqft
  FROM inventory_apply_movement(
    p_company_id, p_variant_id, p_warehouse_id, p_to_stage,
    p_pcs, COALESCE(p_sqft, 0), p_tx_type, p_ref_type, p_ref_id, p_ref_no, p_remarks, p_actor, NULL
  );
  RETURN jsonb_build_object('stage', p_to_stage, 'pcs', v_to_pcs, 'sqft', v_to_sqft);
END;
$$;

-- ---------------------------------------------------------------------------
-- 12. RESERVATIONS
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION inventory_reserve(
  p_order_id     uuid,
  p_variant_id   uuid,
  p_warehouse_id uuid,
  p_pcs          numeric,
  p_sqft         numeric,
  p_actor        uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_company      uuid;
  v_balance_pcs  numeric(14,3);
  v_balance_sqft numeric(16,3);
  v_reserved     numeric(14,3);
  v_reserved_sqft numeric(16,3);
  v_id           uuid;
BEGIN
  IF p_pcs IS NULL OR p_pcs <= 0 THEN
    RAISE EXCEPTION 'Reservation quantity must be greater than zero.';
  END IF;

  SELECT company_id INTO v_company FROM orders WHERE id = p_order_id;
  IF v_company IS NULL THEN
    RAISE EXCEPTION 'Order % not found.', p_order_id;
  END IF;

  INSERT INTO inventory_balances (company_id, variant_id, warehouse_id, stage, pcs, sqft)
  VALUES (v_company, p_variant_id, p_warehouse_id, 'READY', 0, 0)
  ON CONFLICT (variant_id, warehouse_id, stage) DO NOTHING;

  SELECT pcs, sqft INTO v_balance_pcs, v_balance_sqft
  FROM inventory_balances
  WHERE variant_id = p_variant_id AND warehouse_id = p_warehouse_id AND stage = 'READY'
  FOR UPDATE;

  SELECT COALESCE(SUM(pcs - fulfilled_pcs), 0), COALESCE(SUM(sqft - fulfilled_sqft), 0)
  INTO v_reserved, v_reserved_sqft
  FROM inventory_reservations
  WHERE variant_id = p_variant_id AND warehouse_id = p_warehouse_id AND status = 'ACTIVE';

  IF p_pcs > v_balance_pcs - v_reserved THEN
    RAISE EXCEPTION 'INSUFFICIENT_READY: only % PCS available (% in READY minus % reserved).',
      greatest(v_balance_pcs - v_reserved, 0), v_balance_pcs, v_reserved;
  END IF;
  IF COALESCE(p_sqft, 0) > v_balance_sqft - v_reserved_sqft THEN
    RAISE EXCEPTION 'INSUFFICIENT_READY: only % SQ FT available.', greatest(v_balance_sqft - v_reserved_sqft, 0);
  END IF;

  INSERT INTO inventory_reservations (company_id, order_id, variant_id, warehouse_id, pcs, sqft, created_by)
  VALUES (v_company, p_order_id, p_variant_id, p_warehouse_id, p_pcs, COALESCE(p_sqft, 0), p_actor)
  ON CONFLICT (order_id, variant_id, warehouse_id) WHERE status = 'ACTIVE'
  DO UPDATE SET pcs = inventory_reservations.pcs + EXCLUDED.pcs,
                sqft = inventory_reservations.sqft + EXCLUDED.sqft,
                updated_at = now()
  RETURNING id INTO v_id;

  RETURN jsonb_build_object(
    'reservation_id', v_id,
    'pcs', p_pcs,
    'available_after', v_balance_pcs - v_reserved - p_pcs
  );
END;
$$;

CREATE OR REPLACE FUNCTION inventory_release_reservation(
  p_reservation_id uuid,
  p_actor          uuid DEFAULT NULL,
  p_reason         text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row inventory_reservations;
BEGIN
  SELECT * INTO v_row FROM inventory_reservations WHERE id = p_reservation_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'Reservation % not found.', p_reservation_id;
  END IF;
  IF v_row.status <> 'ACTIVE' THEN
    RETURN jsonb_build_object('status', v_row.status, 'already_closed', true);
  END IF;
  UPDATE inventory_reservations
  SET status = 'RELEASED', release_reason = p_reason, updated_at = now()
  WHERE id = p_reservation_id;
  RETURN jsonb_build_object('status', 'RELEASED', 'already_closed', false);
END;
$$;

-- ---------------------------------------------------------------------------
-- 13. CHALLAN ISSUE — the atomic deduction
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION inventory_issue_challan(
  p_challan_id uuid,
  p_actor      uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_challan   inventory_challans;
  v_line      inventory_challan_lines;
  v_res       RECORD;
  v_remaining numeric;
  v_take      numeric;
  v_sqft_take numeric;
  v_lines     integer := 0;
BEGIN
  SELECT * INTO v_challan FROM inventory_challans WHERE id = p_challan_id FOR UPDATE;
  IF v_challan.id IS NULL THEN
    RAISE EXCEPTION 'Challan % not found.', p_challan_id;
  END IF;

  -- Idempotent on status: double-click / retried request must never deduct twice.
  IF v_challan.status = 'ISSUED' THEN
    RETURN jsonb_build_object('already_issued', true, 'chalan_no', v_challan.chalan_no, 'lines', 0);
  END IF;
  IF v_challan.status = 'CANCELLED' THEN
    RAISE EXCEPTION 'Challan % is cancelled and cannot be issued.', v_challan.chalan_no;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM inventory_challan_lines WHERE chalan_id = p_challan_id) THEN
    RAISE EXCEPTION 'Challan % has no lines.', v_challan.chalan_no;
  END IF;

  FOR v_line IN
    SELECT * FROM inventory_challan_lines WHERE chalan_id = p_challan_id ORDER BY created_at, id
  LOOP
    -- Refuses with INSUFFICIENT_STOCK if READY cannot cover the line; the
    -- exception rolls the whole function (and every earlier line) back.
    PERFORM inventory_apply_movement(
      v_challan.company_id, v_line.variant_id, v_line.warehouse_id, 'READY',
      -v_line.pcs, -v_line.sqft, 'CHALLAN_ISSUE', 'INVENTORY_CHALLAN', v_challan.id,
      v_challan.chalan_no, 'Issued to customer', p_actor, NULL
    );

    -- Fulfil the order's reservations FIFO, never beyond what the line ships.
    IF v_line.order_id IS NOT NULL THEN
      v_remaining := v_line.pcs;
      FOR v_res IN
        SELECT id, pcs, fulfilled_pcs, sqft, fulfilled_sqft
        FROM inventory_reservations
        WHERE order_id = v_line.order_id
          AND variant_id = v_line.variant_id
          AND warehouse_id = v_line.warehouse_id
          AND status = 'ACTIVE'
        ORDER BY created_at
        FOR UPDATE
      LOOP
        EXIT WHEN v_remaining <= 0;
        v_take := least(v_remaining, v_res.pcs - v_res.fulfilled_pcs);
        IF v_take <= 0 THEN CONTINUE; END IF;
        v_sqft_take := CASE WHEN v_line.pcs > 0
          THEN round(v_line.sqft * v_take / v_line.pcs, 3) ELSE 0 END;
        UPDATE inventory_reservations
        SET fulfilled_pcs = round(fulfilled_pcs + v_take, 3),
            fulfilled_sqft = least(sqft, round(fulfilled_sqft + v_sqft_take, 3)),
            status = CASE WHEN fulfilled_pcs + v_take >= pcs THEN 'FULFILLED' ELSE status END,
            updated_at = now()
        WHERE id = v_res.id;
        v_remaining := v_remaining - v_take;
      END LOOP;
    END IF;

    v_lines := v_lines + 1;
  END LOOP;

  UPDATE inventory_challans
  SET status = 'ISSUED',
      issue_date = COALESCE(issue_date, CURRENT_DATE),
      issued_by = COALESCE(p_actor, issued_by)
  WHERE id = p_challan_id;

  INSERT INTO inventory_audit_logs (company_id, entity, entity_id, action, detail, actor_employee_id)
  VALUES (v_challan.company_id, 'inventory_challan', p_challan_id, 'ISSUED',
          jsonb_build_object('chalan_no', v_challan.chalan_no, 'lines', v_lines), p_actor);

  RETURN jsonb_build_object('already_issued', false, 'chalan_no', v_challan.chalan_no, 'lines', v_lines);
END;
$$;

CREATE OR REPLACE FUNCTION inventory_cancel_challan(
  p_challan_id uuid,
  p_actor      uuid DEFAULT NULL,
  p_reason     text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_challan inventory_challans;
  v_line    inventory_challan_lines;
  v_res     RECORD;
  v_back    numeric;
BEGIN
  SELECT * INTO v_challan FROM inventory_challans WHERE id = p_challan_id FOR UPDATE;
  IF v_challan.id IS NULL THEN
    RAISE EXCEPTION 'Challan % not found.', p_challan_id;
  END IF;

  IF v_challan.status = 'CANCELLED' THEN
    RETURN jsonb_build_object('already_cancelled', true, 'chalan_no', v_challan.chalan_no);
  END IF;

  IF v_challan.status = 'ISSUED' THEN
    IF v_challan.dispatched_at IS NOT NULL THEN
      RAISE EXCEPTION 'Challan % has already been dispatched. Receive the goods back through QC instead of cancelling it.',
        v_challan.chalan_no;
    END IF;

    FOR v_line IN
      SELECT * FROM inventory_challan_lines WHERE chalan_id = p_challan_id ORDER BY created_at, id
    LOOP
      PERFORM inventory_apply_movement(
        v_challan.company_id, v_line.variant_id, v_line.warehouse_id, 'READY',
        v_line.pcs, v_line.sqft, 'CHALLAN_CANCEL', 'INVENTORY_CHALLAN', v_challan.id,
        v_challan.chalan_no, 'Issued challan cancelled before dispatch', p_actor, NULL
      );

      -- Give the order its reservation capacity back.
      IF v_line.order_id IS NOT NULL THEN
        v_back := v_line.pcs;
        FOR v_res IN
          SELECT id, pcs, fulfilled_pcs, sqft, fulfilled_sqft
          FROM inventory_reservations
          WHERE order_id = v_line.order_id
            AND variant_id = v_line.variant_id
            AND warehouse_id = v_line.warehouse_id
            AND fulfilled_pcs > 0
          ORDER BY created_at DESC
          FOR UPDATE
        LOOP
          EXIT WHEN v_back <= 0;
          v_back := v_back - least(v_back, v_res.fulfilled_pcs);
          UPDATE inventory_reservations
          SET fulfilled_pcs = greatest(fulfilled_pcs - v_line.pcs, 0),
              fulfilled_sqft = greatest(fulfilled_sqft - v_line.sqft, 0),
              status = 'ACTIVE',
              updated_at = now()
          WHERE id = v_res.id;
          v_back := 0;
        END LOOP;
      END IF;
    END LOOP;
  END IF;

  UPDATE inventory_challans
  SET status = 'CANCELLED',
      cancelled_at = now(),
      cancelled_by = COALESCE(p_actor, cancelled_by),
      cancel_reason = p_reason
  WHERE id = p_challan_id;

  INSERT INTO inventory_audit_logs (company_id, entity, entity_id, action, detail, actor_employee_id)
  VALUES (v_challan.company_id, 'inventory_challan', p_challan_id, 'CANCELLED',
          jsonb_build_object('chalan_no', v_challan.chalan_no, 'reason', p_reason,
                             'reversed_stock', v_challan.status = 'ISSUED'), p_actor);

  RETURN jsonb_build_object('already_cancelled', false, 'chalan_no', v_challan.chalan_no,
                            'reversed_stock', v_challan.status = 'ISSUED');
END;
$$;

-- ---------------------------------------------------------------------------
-- 14. RECONCILIATION — balances must always equal the ledger sum
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION inventory_reconcile()
RETURNS TABLE (
  variant_id uuid, warehouse_id uuid, stage text,
  balance_pcs numeric, ledger_pcs numeric, balance_sqft numeric, ledger_sqft numeric
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT b.variant_id, b.warehouse_id, b.stage, b.pcs, COALESCE(l.pcs, 0), b.sqft, COALESCE(l.sqft, 0)
  FROM inventory_balances b
  LEFT JOIN (
    SELECT variant_id, warehouse_id, stage, SUM(pcs_delta) AS pcs, SUM(sqft_delta) AS sqft
    FROM inventory_ledger
    GROUP BY variant_id, warehouse_id, stage
  ) l ON l.variant_id = b.variant_id AND l.warehouse_id = b.warehouse_id AND l.stage = b.stage
  WHERE round(b.pcs, 3) <> round(COALESCE(l.pcs, 0), 3)
     OR round(b.sqft, 3) <> round(COALESCE(l.sqft, 0), 3)
     OR l.variant_id IS NULL;
$$;

-- ---------------------------------------------------------------------------
-- 14b. PROCESSING / MANUFACTURING / QC WORKFLOWS
-- ---------------------------------------------------------------------------
-- Each of these moves stock between stages AND updates its job row in one
-- transaction, so a half-finished transfer can never be left behind.
CREATE OR REPLACE FUNCTION inventory_start_processing(
  p_company_id    uuid,
  p_variant_id    uuid,
  p_warehouse_id  uuid,
  p_process       text,
  p_pcs           numeric,
  p_sqft          numeric,
  p_order_id      uuid DEFAULT NULL,
  p_vendor_party_id uuid DEFAULT NULL,
  p_expected_date date DEFAULT NULL,
  p_remarks       text DEFAULT NULL,
  p_actor         uuid DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_from text;
  v_job  uuid;
BEGIN
  IF p_process NOT IN ('PRINTING', 'WASHING') THEN
    RAISE EXCEPTION 'Unknown processing stage %', p_process;
  END IF;
  v_from := CASE WHEN p_process = 'PRINTING' THEN 'RAW' ELSE 'PRINTING' END;

  PERFORM inventory_transfer_stage(
    p_company_id, p_variant_id, p_warehouse_id, v_from, p_process,
    p_pcs, COALESCE(p_sqft, 0), 'PROCESSING_SEND', 'PROCESSING_JOB', NULL,
    NULL, p_remarks, p_actor
  );

  INSERT INTO inventory_processing_jobs (
    company_id, order_id, variant_id, warehouse_id, process, vendor_party_id,
    pcs_sent, sqft_sent, expected_date, remarks, created_by
  ) VALUES (
    p_company_id, p_order_id, p_variant_id, p_warehouse_id, p_process, p_vendor_party_id,
    p_pcs, COALESCE(p_sqft, 0), p_expected_date, p_remarks, p_actor
  ) RETURNING id INTO v_job;

  INSERT INTO inventory_processing_movements (job_id, movement, pcs, sqft, created_by)
  VALUES (v_job, 'SENT', p_pcs, COALESCE(p_sqft, 0), p_actor);

  INSERT INTO inventory_audit_logs (company_id, entity, entity_id, action, detail, actor_employee_id)
  VALUES (p_company_id, 'processing_job', v_job, 'SENT',
          jsonb_build_object('process', p_process, 'pcs', p_pcs, 'from', v_from), p_actor);

  RETURN v_job;
END;
$$;

CREATE OR REPLACE FUNCTION inventory_complete_processing(
  p_job_id        uuid,
  p_accepted_pcs  numeric,
  p_accepted_sqft numeric,
  p_rejected_pcs  numeric,
  p_rejected_sqft numeric,
  p_actor         uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_job       inventory_processing_jobs;
  v_from      text;
  v_remaining numeric;
  v_acc_pcs   numeric := COALESCE(p_accepted_pcs, 0);
  v_acc_sqft  numeric := COALESCE(p_accepted_sqft, 0);
  v_rej_pcs   numeric := COALESCE(p_rejected_pcs, 0);
  v_rej_sqft  numeric := COALESCE(p_rejected_sqft, 0);
BEGIN
  SELECT * INTO v_job FROM inventory_processing_jobs WHERE id = p_job_id FOR UPDATE;
  IF v_job.id IS NULL THEN
    RAISE EXCEPTION 'Processing job % not found.', p_job_id;
  END IF;
  IF v_job.status NOT IN ('OPEN', 'PARTIAL') THEN
    RAISE EXCEPTION 'Processing job % is already %.', v_job.job_no, v_job.status;
  END IF;

  v_remaining := v_job.pcs_sent - v_job.pcs_accepted - v_job.pcs_rejected;
  IF v_acc_pcs < 0 OR v_rej_pcs < 0 THEN
    RAISE EXCEPTION 'Accepted/rejected quantities cannot be negative.';
  END IF;
  IF v_acc_pcs + v_rej_pcs <= 0 THEN
    RAISE EXCEPTION 'Enter how many pieces were accepted and/or rejected.';
  END IF;
  IF v_acc_pcs + v_rej_pcs > v_remaining + 0.0005 THEN
    RAISE EXCEPTION 'Only % PCS are still pending at this job.', v_remaining;
  END IF;

  v_from := CASE WHEN v_job.process = 'PRINTING' THEN 'PRINTING' ELSE 'WASHING' END;

  IF v_acc_pcs > 0 THEN
    -- Accepted goods still pass through QC before they become dispatchable.
    PERFORM inventory_transfer_stage(
      v_job.company_id, v_job.variant_id, v_job.warehouse_id, v_from, 'QC',
      v_acc_pcs, v_acc_sqft, 'PROCESSING_COMPLETE', 'PROCESSING_JOB', v_job.id, v_job.job_no, NULL, p_actor
    );
    PERFORM inventory_transfer_stage(
      v_job.company_id, v_job.variant_id, v_job.warehouse_id, 'QC', 'READY',
      v_acc_pcs, v_acc_sqft, 'QC_ACCEPT', 'PROCESSING_JOB', v_job.id, v_job.job_no, NULL, p_actor
    );
  END IF;

  IF v_rej_pcs > 0 THEN
    PERFORM inventory_transfer_stage(
      v_job.company_id, v_job.variant_id, v_job.warehouse_id, v_from, 'REJECTED',
      v_rej_pcs, v_rej_sqft, 'QC_REJECT', 'PROCESSING_JOB', v_job.id, v_job.job_no, NULL, p_actor
    );
  END IF;

  UPDATE inventory_processing_jobs
  SET pcs_accepted = pcs_accepted + v_acc_pcs,
      sqft_accepted = sqft_accepted + v_acc_sqft,
      pcs_rejected = pcs_rejected + v_rej_pcs,
      sqft_rejected = sqft_rejected + v_rej_sqft,
      status = CASE WHEN pcs_accepted + v_acc_pcs + pcs_rejected + v_rej_pcs >= pcs_sent
                    THEN 'COMPLETED' ELSE 'PARTIAL' END,
      completed_at = CASE WHEN pcs_accepted + v_acc_pcs + pcs_rejected + v_rej_pcs >= pcs_sent
                          THEN now() ELSE completed_at END
  WHERE id = p_job_id;

  INSERT INTO inventory_processing_movements (job_id, movement, pcs, sqft, accepted_pcs, accepted_sqft, rejected_pcs, rejected_sqft, created_by)
  VALUES (p_job_id, 'COMPLETED', v_acc_pcs + v_rej_pcs, v_acc_sqft + v_rej_sqft, v_acc_pcs, v_acc_sqft, v_rej_pcs, v_rej_sqft, p_actor);

  INSERT INTO inventory_audit_logs (company_id, entity, entity_id, action, detail, actor_employee_id)
  VALUES (v_job.company_id, 'processing_job', p_job_id, 'COMPLETED',
          jsonb_build_object('accepted_pcs', v_acc_pcs, 'rejected_pcs', v_rej_pcs), p_actor);

  RETURN jsonb_build_object('accepted_pcs', v_acc_pcs, 'rejected_pcs', v_rej_pcs, 'pending_pcs', v_remaining - v_acc_pcs - v_rej_pcs);
END;
$$;

CREATE OR REPLACE FUNCTION inventory_start_manufacturing(
  p_company_id   uuid,
  p_variant_id   uuid,
  p_warehouse_id uuid,
  p_planned_pcs  numeric,
  p_planned_sqft numeric,
  p_responsible  uuid DEFAULT NULL,
  p_start_date   date DEFAULT NULL,
  p_remarks      text DEFAULT NULL,
  p_actor        uuid DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_job uuid;
BEGIN
  IF p_planned_pcs IS NULL OR p_planned_pcs <= 0 THEN
    RAISE EXCEPTION 'Planned quantity must be greater than zero.';
  END IF;
  INSERT INTO inventory_manufacturing_jobs (
    company_id, variant_id, warehouse_id, planned_pcs, planned_sqft,
    responsible_employee_id, start_date, remarks, created_by
  ) VALUES (
    p_company_id, p_variant_id, p_warehouse_id, p_planned_pcs, COALESCE(p_planned_sqft, 0),
    p_responsible, COALESCE(p_start_date, CURRENT_DATE), p_remarks, p_actor
  ) RETURNING id INTO v_job;

  INSERT INTO inventory_audit_logs (company_id, entity, entity_id, action, detail, actor_employee_id)
  VALUES (p_company_id, 'manufacturing_job', v_job, 'STARTED',
          jsonb_build_object('planned_pcs', p_planned_pcs), p_actor);
  RETURN v_job;
END;
$$;

CREATE OR REPLACE FUNCTION inventory_complete_manufacturing(
  p_job_id         uuid,
  p_accepted_pcs   numeric,
  p_accepted_sqft  numeric,
  p_rejected_pcs   numeric,
  p_rejected_sqft  numeric,
  p_consumption    jsonb DEFAULT '{}'::jsonb,
  p_wastage_note   text DEFAULT NULL,
  p_actor          uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_job       inventory_manufacturing_jobs;
  v_remaining numeric;
  v_acc_pcs   numeric := COALESCE(p_accepted_pcs, 0);
  v_acc_sqft  numeric := COALESCE(p_accepted_sqft, 0);
  v_rej_pcs   numeric := COALESCE(p_rejected_pcs, 0);
  v_rej_sqft  numeric := COALESCE(p_rejected_sqft, 0);
BEGIN
  SELECT * INTO v_job FROM inventory_manufacturing_jobs WHERE id = p_job_id FOR UPDATE;
  IF v_job.id IS NULL THEN
    RAISE EXCEPTION 'Manufacturing job % not found.', p_job_id;
  END IF;
  IF v_job.status NOT IN ('OPEN', 'PARTIAL') THEN
    RAISE EXCEPTION 'Manufacturing job % is already %.', v_job.job_no, v_job.status;
  END IF;

  v_remaining := v_job.planned_pcs - v_job.accepted_pcs - v_job.rejected_pcs;
  IF v_acc_pcs + v_rej_pcs <= 0 THEN
    RAISE EXCEPTION 'Enter the finished quantity.';
  END IF;
  IF v_acc_pcs + v_rej_pcs > v_remaining + 0.0005 THEN
    RAISE EXCEPTION 'Only % PCS are still planned on this job.', v_remaining;
  END IF;

  -- Manufacturing has no stage balance to transfer FROM: raw material lives
  -- in the separate stock_in module (by design — raw material and finished
  -- goods are never the same stock). Production output therefore enters at
  -- QC, and only the accepted part is promoted to READY.
  IF v_acc_pcs > 0 THEN
    PERFORM inventory_apply_movement(
      v_job.company_id, v_job.variant_id, v_job.warehouse_id, 'QC',
      v_acc_pcs, v_acc_sqft, 'MANUFACTURING_COMPLETE', 'MANUFACTURING_JOB', v_job.id, v_job.job_no, NULL, p_actor, NULL
    );
    PERFORM inventory_transfer_stage(
      v_job.company_id, v_job.variant_id, v_job.warehouse_id, 'QC', 'READY',
      v_acc_pcs, v_acc_sqft, 'QC_ACCEPT', 'MANUFACTURING_JOB', v_job.id, v_job.job_no, NULL, p_actor
    );
  END IF;
  IF v_rej_pcs > 0 THEN
    PERFORM inventory_apply_movement(
      v_job.company_id, v_job.variant_id, v_job.warehouse_id, 'REJECTED',
      v_rej_pcs, v_rej_sqft, 'QC_REJECT', 'MANUFACTURING_JOB', v_job.id, v_job.job_no, NULL, p_actor, NULL
    );
  END IF;

  UPDATE inventory_manufacturing_jobs
  SET accepted_pcs = accepted_pcs + v_acc_pcs,
      accepted_sqft = accepted_sqft + v_acc_sqft,
      rejected_pcs = rejected_pcs + v_rej_pcs,
      rejected_sqft = rejected_sqft + v_rej_sqft,
      produced_pcs = produced_pcs + v_acc_pcs + v_rej_pcs,
      material_consumption = COALESCE(p_consumption, '{}'::jsonb),
      wastage_note = COALESCE(p_wastage_note, wastage_note),
      status = CASE WHEN accepted_pcs + v_acc_pcs + rejected_pcs + v_rej_pcs >= planned_pcs
                    THEN 'COMPLETED' ELSE 'PARTIAL' END,
      completed_at = CASE WHEN accepted_pcs + v_acc_pcs + rejected_pcs + v_rej_pcs >= planned_pcs
                          THEN now() ELSE completed_at END
  WHERE id = p_job_id;

  INSERT INTO inventory_audit_logs (company_id, entity, entity_id, action, detail, actor_employee_id)
  VALUES (v_job.company_id, 'manufacturing_job', p_job_id, 'COMPLETED',
          jsonb_build_object('accepted_pcs', v_acc_pcs, 'rejected_pcs', v_rej_pcs), p_actor);

  RETURN jsonb_build_object('accepted_pcs', v_acc_pcs, 'rejected_pcs', v_rej_pcs, 'pending_pcs', v_remaining - v_acc_pcs - v_rej_pcs);
END;
$$;

-- Manual QC decision for stock sitting in QC (customer returns, manual holds).
CREATE OR REPLACE FUNCTION inventory_move_qc(
  p_company_id   uuid,
  p_variant_id   uuid,
  p_warehouse_id uuid,
  p_pcs          numeric,
  p_sqft         numeric,
  p_accept       boolean,
  p_ref_no       text DEFAULT NULL,
  p_remarks      text DEFAULT NULL,
  p_actor        uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RETURN inventory_transfer_stage(
    p_company_id, p_variant_id, p_warehouse_id, 'QC',
    CASE WHEN p_accept THEN 'READY' ELSE 'REJECTED' END,
    p_pcs, COALESCE(p_sqft, 0),
    CASE WHEN p_accept THEN 'QC_ACCEPT' ELSE 'QC_REJECT' END,
    'QC', NULL, p_ref_no, p_remarks, p_actor
  );
END;
$$;

-- Marks the physical handover. After this a challan can no longer be
-- cancelled (goods are with the courier/customer).
CREATE OR REPLACE FUNCTION inventory_mark_dispatched(p_challan_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_challan inventory_challans;
BEGIN
  SELECT * INTO v_challan FROM inventory_challans WHERE id = p_challan_id FOR UPDATE;
  IF v_challan.id IS NULL THEN
    RAISE EXCEPTION 'Challan % not found.', p_challan_id;
  END IF;
  IF v_challan.status <> 'ISSUED' THEN
    RAISE EXCEPTION 'Only an ISSUED challan can be marked dispatched.';
  END IF;
  UPDATE inventory_challans SET dispatched_at = COALESCE(dispatched_at, now()) WHERE id = p_challan_id;
  RETURN jsonb_build_object('dispatched_at', now());
END;
$$;

-- ---------------------------------------------------------------------------
-- 15. RLS — authenticated can read, only the service role writes
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'inventory_category_settings', 'inventory_products', 'inventory_product_variants',
    'inventory_warehouses', 'inventory_balances', 'inventory_ledger', 'inventory_reservations',
    'inventory_processing_jobs', 'inventory_processing_movements', 'inventory_manufacturing_jobs',
    'inventory_challans', 'inventory_challan_lines', 'inventory_adjustments',
    'inventory_audit_logs', 'inventory_idempotency'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS inventory_read ON %I', t);
    EXECUTE format('CREATE POLICY inventory_read ON %I FOR SELECT TO authenticated USING (true)', t);
  END LOOP;
END $$;

GRANT SELECT ON inventory_category_settings, inventory_products, inventory_product_variants,
  inventory_warehouses, inventory_balances, inventory_ledger, inventory_reservations,
  inventory_processing_jobs, inventory_processing_movements, inventory_manufacturing_jobs,
  inventory_challans, inventory_challan_lines, inventory_adjustments, inventory_audit_logs
  TO authenticated;

-- ---------------------------------------------------------------------------
-- 16. CAPABILITIES
-- ---------------------------------------------------------------------------
INSERT INTO capabilities (code, description) VALUES
  ('inventory_view',     'View the Inventory module — dashboard, stock, ledger and reports'),
  ('inventory_manage',   'Stock inward, adjustments, transfers, reservations, processing and manufacturing updates'),
  ('inventory_dispatch', 'Create, issue and cancel inventory challans (dispatch)'),
  ('inventory_settings', 'Maintain inventory products, variants, warehouses and category workflows')
ON CONFLICT (code) DO NOTHING;

-- Everyone can see stock; only the operational roles can change it.
INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, 'inventory_view' FROM roles r
ON CONFLICT DO NOTHING;

INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, c.code
FROM roles r
CROSS JOIN (VALUES ('inventory_manage'), ('inventory_dispatch'), ('inventory_settings')) AS c(code)
WHERE r.name IN ('Admin', 'MD', 'Inventory')
ON CONFLICT DO NOTHING;

INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, 'inventory_dispatch' FROM roles r WHERE r.name = 'Logistics'
ON CONFLICT DO NOTHING;


-- =============================================================================
-- SECTION 33 — PHASE 4: ORDER STOCK LINK (confirm reservation + purchase requirements)
-- Folded in from db/2026-11-16-phase4-order-stock.sql on 2026-11-16.
-- =============================================================================

-- =============================================================================
-- Phase 4 — ORDER ↔ STOCK LINK (2026-11-16)
--
-- Order entry records SKU + size as free text, not as an inventory variant id,
-- so phase 4 links the two by SKU (inventory_product_variants.sku is already
-- globally unique) inside the application. This file adds the two database
-- pieces that link needs:
--
--   1. inventory_purchase_requirements — a shortage raised when a confirmed
--      order cannot be covered by READY stock. This app has no purchase-order
--      table; requirements are the "what to buy" list, not a PO.
--   2. inventory_reserve_order() — reserves what is actually available and
--      writes the remainder into a requirement, atomically. inventory_reserve()
--      stays unchanged and still refuses to over-reserve: it is used by the
--      manual reservation screen where a hard failure is correct.
--   3. inventory_release_order() — releases every live reservation for an
--      order and cancels its open requirements (hold / cancel / return).
--
-- Additive and re-runnable. No existing table, function or data is altered.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. PURCHASE REQUIREMENTS
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_purchase_requirements (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  order_id      uuid REFERENCES orders(id) ON DELETE CASCADE,
  variant_id    uuid NOT NULL REFERENCES inventory_product_variants(id),
  required_pcs  numeric(14,3) NOT NULL CHECK (required_pcs > 0),
  purchased_pcs numeric(14,3) NOT NULL DEFAULT 0 CHECK (purchased_pcs >= 0),
  status        text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'FULFILLED', 'CANCELLED')),
  needed_by     date,
  remarks       text,
  created_by    uuid REFERENCES employees(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_requirements_company
  ON inventory_purchase_requirements(company_id, status);
CREATE INDEX IF NOT EXISTS idx_inventory_requirements_variant
  ON inventory_purchase_requirements(variant_id, status);
-- One open requirement per order + variant: re-confirming the same order tops
-- up the existing requirement instead of stacking duplicates.
CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_requirements_open
  ON inventory_purchase_requirements(order_id, variant_id)
  WHERE status = 'OPEN' AND order_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. RESERVE WHAT IS AVAILABLE, RECORD THE SHORTFALL
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION inventory_reserve_order(
  p_order_id     uuid,
  p_variant_id   uuid,
  p_warehouse_id uuid,
  p_pcs          numeric,
  p_sqft         numeric DEFAULT 0,
  p_actor        uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_company       uuid;
  v_balance_pcs   numeric(14,3);
  v_balance_sqft  numeric(16,3);
  v_reserved      numeric(14,3);
  v_reserved_sqft numeric(16,3);
  v_take          numeric(14,3);
  v_take_sqft     numeric(16,3);
  v_shortfall     numeric(14,3);
  v_reservation   uuid;
  v_requirement   uuid;
BEGIN
  IF p_pcs IS NULL OR p_pcs <= 0 THEN
    RAISE EXCEPTION 'Order quantity must be greater than zero.';
  END IF;

  SELECT company_id INTO v_company FROM orders WHERE id = p_order_id;
  IF v_company IS NULL THEN
    RAISE EXCEPTION 'Order % not found.', p_order_id;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM inventory_product_variants v
    JOIN inventory_products p ON p.id = v.product_id
    WHERE v.id = p_variant_id AND p.company_id = v_company
  ) THEN
    RAISE EXCEPTION 'That SKU does not belong to this company.';
  END IF;

  INSERT INTO inventory_balances (company_id, variant_id, warehouse_id, stage, pcs, sqft)
  VALUES (v_company, p_variant_id, p_warehouse_id, 'READY', 0, 0)
  ON CONFLICT (variant_id, warehouse_id, stage) DO NOTHING;

  SELECT pcs, sqft INTO v_balance_pcs, v_balance_sqft
  FROM inventory_balances
  WHERE variant_id = p_variant_id AND warehouse_id = p_warehouse_id AND stage = 'READY'
  FOR UPDATE;

  SELECT COALESCE(SUM(pcs - fulfilled_pcs), 0), COALESCE(SUM(sqft - fulfilled_sqft), 0)
  INTO v_reserved, v_reserved_sqft
  FROM inventory_reservations
  WHERE variant_id = p_variant_id AND warehouse_id = p_warehouse_id AND status = 'ACTIVE';

  v_take      := LEAST(p_pcs, GREATEST(v_balance_pcs - v_reserved, 0));
  v_take_sqft := LEAST(COALESCE(p_sqft, 0), GREATEST(v_balance_sqft - v_reserved_sqft, 0));
  v_shortfall := p_pcs - v_take;

  IF v_take > 0 THEN
    INSERT INTO inventory_reservations (company_id, order_id, variant_id, warehouse_id, pcs, sqft, created_by)
    VALUES (v_company, p_order_id, p_variant_id, p_warehouse_id, v_take, v_take_sqft, p_actor)
    ON CONFLICT (order_id, variant_id, warehouse_id) WHERE status = 'ACTIVE'
    DO UPDATE SET pcs  = inventory_reservations.pcs + EXCLUDED.pcs,
                  sqft = inventory_reservations.sqft + EXCLUDED.sqft,
                  updated_at = now()
    RETURNING id INTO v_reservation;
  ELSE
    SELECT id INTO v_reservation
    FROM inventory_reservations
    WHERE order_id = p_order_id AND variant_id = p_variant_id
      AND warehouse_id = p_warehouse_id AND status = 'ACTIVE';
  END IF;

  IF v_shortfall > 0 THEN
    INSERT INTO inventory_purchase_requirements (company_id, order_id, variant_id, required_pcs, created_by, remarks)
    VALUES (v_company, p_order_id, p_variant_id, v_shortfall, p_actor,
            'Raised when the order was confirmed without enough READY stock.')
    ON CONFLICT (order_id, variant_id) WHERE status = 'OPEN' AND order_id IS NOT NULL
    DO UPDATE SET required_pcs = inventory_purchase_requirements.required_pcs + EXCLUDED.required_pcs,
                  updated_at = now()
    RETURNING id INTO v_requirement;
  ELSE
    -- Stock now covers the whole order (e.g. a later inward), so an earlier
    -- shortage for this order + SKU is no longer a buying need.
    UPDATE inventory_purchase_requirements
    SET status = 'FULFILLED', updated_at = now()
    WHERE order_id = p_order_id AND variant_id = p_variant_id AND status = 'OPEN';
  END IF;

  INSERT INTO inventory_audit_logs (company_id, entity, entity_id, action, detail, actor_employee_id)
  VALUES (v_company, 'order', p_order_id, 'ORDER_STOCK_RESERVED',
          jsonb_build_object(
            'variant_id', p_variant_id,
            'warehouse_id', p_warehouse_id,
            'requested_pcs', p_pcs,
            'reserved_pcs', v_take,
            'shortfall_pcs', v_shortfall
          ), p_actor);

  RETURN jsonb_build_object(
    'reserved_pcs', v_take,
    'shortfall_pcs', v_shortfall,
    'reservation_id', v_reservation,
    'requirement_id', v_requirement,
    'available_before', GREATEST(v_balance_pcs - v_reserved, 0)
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. RELEASE AN ORDER'S STOCK (HOLD / CANCEL / RETURN)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION inventory_release_order(
  p_order_id uuid,
  p_actor    uuid DEFAULT NULL,
  p_reason   text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_company   uuid;
  v_released  integer := 0;
  v_cancelled integer := 0;
BEGIN
  SELECT company_id INTO v_company FROM orders WHERE id = p_order_id;
  IF v_company IS NULL THEN
    RAISE EXCEPTION 'Order % not found.', p_order_id;
  END IF;

  WITH upd AS (
    UPDATE inventory_reservations
    SET status = 'RELEASED',
        release_reason = COALESCE(p_reason, 'Order is no longer confirmed'),
        updated_at = now()
    WHERE order_id = p_order_id AND status = 'ACTIVE'
    RETURNING 1
  )
  SELECT count(*) INTO v_released FROM upd;

  WITH upd AS (
    UPDATE inventory_purchase_requirements
    SET status = 'CANCELLED', updated_at = now()
    WHERE order_id = p_order_id AND status = 'OPEN'
    RETURNING 1
  )
  SELECT count(*) INTO v_cancelled FROM upd;

  IF v_released > 0 OR v_cancelled > 0 THEN
    INSERT INTO inventory_audit_logs (company_id, entity, entity_id, action, detail, actor_employee_id)
    VALUES (v_company, 'order', p_order_id, 'ORDER_STOCK_RELEASED',
            jsonb_build_object('released_reservations', v_released, 'cancelled_requirements', v_cancelled),
            p_actor);
  END IF;

  RETURN jsonb_build_object('released_reservations', v_released, 'cancelled_requirements', v_cancelled);
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. RLS + GRANTS (same convention as the inventory module migration)
-- ---------------------------------------------------------------------------
ALTER TABLE inventory_purchase_requirements ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS inventory_read ON inventory_purchase_requirements;
CREATE POLICY inventory_read ON inventory_purchase_requirements
  FOR SELECT TO authenticated USING (true);

GRANT SELECT ON inventory_purchase_requirements TO authenticated;


-- =============================================================================
-- SECTION 18z - PURCHASE & ACCOUNTS (2026-11-18b, folded from
-- db/2026-11-18b-purchase-accounts-phase1.sql). Phase 1 expense vouchers +
-- double-entry ledger, and the Phase 2 setup prerequisites (financial years,
-- chart/payment accounts, opening balances).
-- =============================================================================

-- 2026-11-18b — PURCHASE & ACCOUNTS (PHASE 1: OFFICE / CASH EXPENSES)
-- + the setup prerequisites Phase 2 needs before purchase bills are posted to
-- this ledger (financial years, cash/bank accounts, opening balances).
--
-- Request: "PURCHASE, ACCOUNTS & EXPENSE MANAGEMENT ERP" master prompt —
-- full accounting, admin approval, one common entry, all units, UPI mapped to
-- its real bank account. Phase 1 is office/cash expenses; this file is the
-- database half of it.
--
-- WHY NEW TABLES INSTEAD OF MORE COLUMNS ON internal_expenses
-- `internal_expenses` is a P&L overhead feed (one flat row per expense line,
-- no ledger, no approval state, no GST breakup, no journal). It stays exactly
-- as it is — every existing report that reads it keeps working. The accounting
-- module keeps its own voucher + double-entry tables so a posted voucher can
-- never be affected by a P&L-side edit.
--
-- REUSED, NOT DUPLICATED
--   • companies / employees / parties / departments / roles — all existing.
--   • sequence_counters + reserve_next_number() + format_document_no() +
--     fy_label() — the same FY-resetting numbering every document uses.
--   • bank_recon_accounts — a fin_accounts row may LINK to one, so a UPI /
--     bank payment in the Cash Book and the bank reconciliation screen refer
--     to the same real account instead of two parallel lists.
--   • audit_log (via logAudit) for the coarse log; expense_voucher_events adds
--     the workflow trail (old status → new status, actor, reason).
--
-- ACCOUNTING RULES ENCODED HERE (not hardcoded in the UI)
--   • A voucher can only be posted from `approved` and only ONCE — the
--     post function checks both inside the same transaction.
--   • Debits must equal credits exactly (paise) or the post fails.
--   • A posted voucher's journal is immutable; corrections are reversal
--     entries (fin_reverse_expense_voucher), never an in-place edit.
--   • UPI is a payment MODE; the money always leaves a real bank account
--     (payment_account_id must be a bank account — enforced in the app's
--     validator, and re-checked by the post function's account-company guard).
--
-- Idempotent: every statement uses IF NOT EXISTS / CREATE OR REPLACE, seeds
-- use ON CONFLICT DO NOTHING. Safe to run twice.
--
-- MUST run BEFORE the new /dashboard/accounts screens are used. The screens
-- detect the missing tables and show "run this SQL" instead of failing.

-- ============================================================================
-- 1. FINANCIAL YEARS  (Phase 2 setup prerequisite)
-- ============================================================================
-- One row per company per FY. `is_current` decides which FY a new voucher
-- picks when its date falls outside every configured year; `is_locked` is the
-- hard stop on back-dating into a closed year (enforced by the post function).
CREATE TABLE IF NOT EXISTS fin_financial_years (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  label       text NOT NULL,                 -- '2026-27'
  start_date  date NOT NULL,                 -- Indian FY: 1 April
  end_date    date NOT NULL,                 -- 31 March
  is_current  boolean NOT NULL DEFAULT false,
  is_locked   boolean NOT NULL DEFAULT false,
  notes       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fin_financial_years_range CHECK (end_date > start_date),
  CONSTRAINT fin_financial_years_unique UNIQUE (company_id, label)
);
CREATE INDEX IF NOT EXISTS idx_fin_financial_years_company ON fin_financial_years(company_id, start_date DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fin_financial_years_current
  ON fin_financial_years(company_id) WHERE is_current;

-- ============================================================================
-- 2. CHART OF ACCOUNTS + PAYMENT ACCOUNTS
-- ============================================================================
-- ONE table for the whole chart. Cash / bank / petty-cash / credit-card
-- accounts are the same rows flagged with a boolean instead of a second table,
-- because every ledger report, the Cash Book and the Bank Book all need to
-- read the same list. A bank/card row may point at the existing
-- bank_recon_accounts record so the two modules can never name the same
-- account differently.
CREATE TABLE IF NOT EXISTS fin_accounts (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id             uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code                   text NOT NULL,
  name                   text NOT NULL,
  account_type           text NOT NULL CHECK (account_type IN ('asset', 'liability', 'equity', 'income', 'expense')),
  account_group          text,
  is_cash                boolean NOT NULL DEFAULT false,
  is_bank                boolean NOT NULL DEFAULT false,
  is_petty_cash          boolean NOT NULL DEFAULT false,
  is_credit_card         boolean NOT NULL DEFAULT false,
  bank_recon_account_id  uuid REFERENCES bank_recon_accounts(id) ON DELETE SET NULL,
  upi_handle             text,
  active                 boolean NOT NULL DEFAULT true,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz,
  CONSTRAINT fin_accounts_unique_code UNIQUE (company_id, code)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fin_accounts_name ON fin_accounts(company_id, lower(name));
CREATE INDEX IF NOT EXISTS idx_fin_accounts_company ON fin_accounts(company_id) WHERE active;
CREATE INDEX IF NOT EXISTS idx_fin_accounts_payment
  ON fin_accounts(company_id) WHERE active AND (is_cash OR is_bank OR is_petty_cash OR is_credit_card);

-- ============================================================================
-- 3. OPENING BALANCES  (Phase 2 setup prerequisite)
-- ============================================================================
-- Before the accounting module goes live, every real cash/bank account and
-- every opening payable/receivable needs its balance carried in, otherwise the
-- Cash Book and the Trial Balance start at zero and the first real payment
-- looks like an unexplained negative. Stored per account per FY (never as a
-- journal entry until posted, so setup can be corrected freely), then posted
-- ONCE with fin_post_opening_balances().
CREATE TABLE IF NOT EXISTS fin_opening_balances (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  financial_year_id       uuid NOT NULL REFERENCES fin_financial_years(id) ON DELETE CASCADE,
  account_id              uuid NOT NULL REFERENCES fin_accounts(id) ON DELETE CASCADE,
  debit                   numeric(14,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit                  numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  narration               text,
  created_by_employee_id  uuid REFERENCES employees(id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz,
  CONSTRAINT fin_opening_balances_one_side CHECK (NOT (debit > 0 AND credit > 0)),
  CONSTRAINT fin_opening_balances_unique UNIQUE (financial_year_id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_fin_opening_balances_fy ON fin_opening_balances(financial_year_id);

-- ============================================================================
-- 4. EXPENSE CATEGORIES / SUBCATEGORIES
-- ============================================================================
-- company_id NULL = shared seed row available to every company (the master
-- prompt's list); a company row with the same name wins for that company.
-- parent_id gives the subcategory tree. ledger_account_id is what the posting
-- uses for that category's debit; NULL falls back to the default "Office &
-- Administrative Expenses" account, so a brand-new category never blocks a
-- voucher.
CREATE TABLE IF NOT EXISTS expense_categories (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid REFERENCES companies(id) ON DELETE CASCADE,
  name               text NOT NULL,
  group_name         text NOT NULL DEFAULT 'Other',
  parent_id          uuid REFERENCES expense_categories(id) ON DELETE RESTRICT,
  ledger_account_id  uuid REFERENCES fin_accounts(id) ON DELETE SET NULL,
  default_gst_rate   numeric(5,2) NOT NULL DEFAULT 0 CHECK (default_gst_rate >= 0 AND default_gst_rate <= 28),
  gst_applicable     boolean NOT NULL DEFAULT true,
  itc_eligible       boolean NOT NULL DEFAULT true,
  sort_order         integer NOT NULL DEFAULT 100,
  active             boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_expense_categories_name
  ON expense_categories (
    COALESCE(company_id, '00000000-0000-0000-0000-000000000000'::uuid),
    lower(name),
    COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );
CREATE INDEX IF NOT EXISTS idx_expense_categories_company ON expense_categories(company_id);
CREATE INDEX IF NOT EXISTS idx_expense_categories_parent ON expense_categories(parent_id);

-- ============================================================================
-- 5. EXPENSE VOUCHERS  (header)
-- ============================================================================
-- One voucher = one entry, whatever it pays for. Expense TYPE (accounting
-- nature) and PAYMENT MODE (how the money left) are deliberately separate
-- columns — "Office Expense paid by UPI from PNB" is one voucher, not two.
CREATE TABLE IF NOT EXISTS expense_vouchers (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                uuid NOT NULL REFERENCES companies(id),
  voucher_no                text UNIQUE,           -- trigger below
  voucher_date              date NOT NULL DEFAULT CURRENT_DATE,
  expense_type              text NOT NULL DEFAULT 'Office Expense'
                              CHECK (expense_type IN ('Office Expense', 'Cash Expense', 'Petty Cash Expense',
                                                      'Employee Reimbursement', 'Advance Settlement',
                                                      'Recurring Expense', 'Emergency Expense')),
  financial_year_id         uuid REFERENCES fin_financial_years(id) ON DELETE SET NULL,
  department_id             uuid REFERENCES departments(id) ON DELETE SET NULL,
  branch                    text,
  cost_centre               text,
  paid_to                   text,
  party_id                  uuid REFERENCES parties(id) ON DELETE SET NULL,
  employee_id               uuid REFERENCES employees(id) ON DELETE SET NULL,
  invoice_no                text,
  invoice_date              date,
  gstin                     text,
  vendor_state              text,
  place_of_supply           text,
  is_interstate             boolean NOT NULL DEFAULT false,
  description               text,
  remarks                   text,
  -- Payment: mode is HOW, account is WHERE THE MONEY CAME FROM. For UPI this
  -- is the real bank account — the app refuses to save a UPI voucher without
  -- one, so a UPI payment can never invent a second cash transaction.
  payment_mode              text NOT NULL DEFAULT 'Cash'
                              CHECK (payment_mode IN ('Cash', 'Bank Transfer', 'UPI', 'NEFT', 'RTGS', 'IMPS',
                                                      'Cheque', 'Credit Card', 'Other')),
  payment_account_id        uuid REFERENCES fin_accounts(id) ON DELETE RESTRICT,
  payment_reference         text,
  upi_reference             text,
  payment_status            text NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'pending', 'paid')),
  attachment_url            text,
  -- Money, all numeric(14,2). Computed in the app from the lines in PAISE
  -- (integer arithmetic — see src/lib/accounts/money.ts) and stored here so
  -- reports never have to re-derive a total.
  gross_total               numeric(14,2) NOT NULL DEFAULT 0,
  discount_total            numeric(14,2) NOT NULL DEFAULT 0,
  taxable_total             numeric(14,2) NOT NULL DEFAULT 0,
  cgst_total                numeric(14,2) NOT NULL DEFAULT 0,
  sgst_total                numeric(14,2) NOT NULL DEFAULT 0,
  igst_total                numeric(14,2) NOT NULL DEFAULT 0,
  cess_total                numeric(14,2) NOT NULL DEFAULT 0,
  charges_total             numeric(14,2) NOT NULL DEFAULT 0,
  non_gst_total             numeric(14,2) NOT NULL DEFAULT 0,
  itc_total                 numeric(14,2) NOT NULL DEFAULT 0,
  round_off                 numeric(8,2) NOT NULL DEFAULT 0
                              CHECK (round_off >= -1000 AND round_off <= 1000),
  grand_total               numeric(14,2) NOT NULL DEFAULT 0,
  -- Draft -> Submitted -> Admin Review (approved/rejected) -> Posted -> Paid.
  status                    text NOT NULL DEFAULT 'draft'
                              CHECK (status IN ('draft', 'submitted', 'approved', 'rejected', 'posted', 'paid', 'cancelled')),
  submitted_at              timestamptz,
  submitted_by_employee_id  uuid REFERENCES employees(id),
  approved_at               timestamptz,
  approved_by_employee_id   uuid REFERENCES employees(id),
  rejection_reason          text,
  posted_at                 timestamptz,
  posted_by_employee_id     uuid REFERENCES employees(id),
  paid_at                   timestamptz,
  reversal_of               uuid REFERENCES expense_vouchers(id) ON DELETE SET NULL,
  created_by_employee_id    uuid NOT NULL REFERENCES employees(id),
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz
);
CREATE INDEX IF NOT EXISTS idx_expense_vouchers_company_date ON expense_vouchers(company_id, voucher_date DESC);
CREATE INDEX IF NOT EXISTS idx_expense_vouchers_status ON expense_vouchers(company_id, status);
CREATE INDEX IF NOT EXISTS idx_expense_vouchers_payment_account ON expense_vouchers(payment_account_id);
CREATE INDEX IF NOT EXISTS idx_expense_vouchers_party ON expense_vouchers(party_id) WHERE party_id IS NOT NULL;
-- Duplicate-bill guard (Test 9 in the master prompt): the same vendor invoice
-- can never be entered twice for the same company + vendor. Partial, because
-- most cash expenses have no invoice number at all.
CREATE UNIQUE INDEX IF NOT EXISTS uq_expense_vouchers_vendor_invoice
  ON expense_vouchers(company_id, party_id, lower(invoice_no))
  WHERE party_id IS NOT NULL AND invoice_no IS NOT NULL AND invoice_no <> '';
CREATE INDEX IF NOT EXISTS idx_expense_vouchers_fy ON expense_vouchers(financial_year_id);

-- ============================================================================
-- 6. EXPENSE VOUCHER LINES
-- ============================================================================
CREATE TABLE IF NOT EXISTS expense_voucher_items (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_id         uuid NOT NULL REFERENCES expense_vouchers(id) ON DELETE CASCADE,
  company_id         uuid NOT NULL REFERENCES companies(id),
  line_no            integer NOT NULL DEFAULT 1,
  description        text NOT NULL,
  category_id        uuid REFERENCES expense_categories(id) ON DELETE SET NULL,
  qty                numeric(14,3),
  unit               text,
  -- 2026-11-18d — the same quantity in its family's base unit (KG for weight,
  -- FT for length, SQ FT for area, PCS for count), so 10 MTR and 32.808 FT are
  -- comparable. `unit`/`rate` stay exactly as the vendor billed.
  base_qty           numeric(18,3),
  base_unit          text,
  rate               numeric(14,4),
  gross_amount       numeric(14,2) NOT NULL DEFAULT 0,
  discount           numeric(14,2) NOT NULL DEFAULT 0,
  taxable_value      numeric(14,2) NOT NULL DEFAULT 0,
  gst_rate           numeric(5,2) NOT NULL DEFAULT 0,
  cgst               numeric(14,2) NOT NULL DEFAULT 0,
  sgst               numeric(14,2) NOT NULL DEFAULT 0,
  igst               numeric(14,2) NOT NULL DEFAULT 0,
  cess               numeric(14,2) NOT NULL DEFAULT 0,
  gst_inclusive      boolean NOT NULL DEFAULT false,
  is_gst_applicable  boolean NOT NULL DEFAULT true,
  non_gst_amount     numeric(14,2) NOT NULL DEFAULT 0,
  total_amount       numeric(14,2) NOT NULL DEFAULT 0,
  ledger_account_id  uuid REFERENCES fin_accounts(id) ON DELETE SET NULL,
  itc_eligible       boolean NOT NULL DEFAULT true,
  cost_centre        text,
  remarks            text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_expense_voucher_items_voucher ON expense_voucher_items(voucher_id);

-- Additional charges (freight, loading, kanta, labour, packing, insurance…).
-- Each keeps its OWN GST so a taxable charge can never be taxed twice by
-- being folded into the item taxable value as well.
CREATE TABLE IF NOT EXISTS expense_voucher_charges (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_id         uuid NOT NULL REFERENCES expense_vouchers(id) ON DELETE CASCADE,
  company_id         uuid NOT NULL REFERENCES companies(id),
  charge_name        text NOT NULL,
  amount             numeric(14,2) NOT NULL DEFAULT 0,
  gst_rate           numeric(5,2) NOT NULL DEFAULT 0,
  cgst               numeric(14,2) NOT NULL DEFAULT 0,
  sgst               numeric(14,2) NOT NULL DEFAULT 0,
  igst               numeric(14,2) NOT NULL DEFAULT 0,
  is_taxable         boolean NOT NULL DEFAULT false,
  itc_eligible       boolean NOT NULL DEFAULT true,
  ledger_account_id  uuid REFERENCES fin_accounts(id) ON DELETE SET NULL,
  allocation_method  text NOT NULL DEFAULT 'value'
                       CHECK (allocation_method IN ('equal', 'quantity', 'weight', 'value', 'manual')),
  total_amount       numeric(14,2) NOT NULL DEFAULT 0,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_expense_voucher_charges_voucher ON expense_voucher_charges(voucher_id);

-- ============================================================================
-- 7. DOUBLE-ENTRY JOURNAL
-- ============================================================================
-- Every posted accounting effect lives here. `source_type` says what created
-- the pair so the General Ledger can always explain itself; `voucher_id` links
-- back to the expense voucher for drill-down. Rows are written ONLY by the
-- post/reverse functions below (one transaction each).
CREATE TABLE IF NOT EXISTS fin_journal_entries (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  financial_year_id       uuid REFERENCES fin_financial_years(id) ON DELETE SET NULL,
  entry_date              date NOT NULL,
  source_type             text NOT NULL CHECK (source_type IN ('expense_voucher', 'opening_balance',
                                                              'petty_cash', 'reimbursement', 'reversal', 'manual', 'depreciation')),
  source_id               uuid,
  voucher_id              uuid REFERENCES expense_vouchers(id) ON DELETE CASCADE,
  account_id              uuid NOT NULL REFERENCES fin_accounts(id),
  debit                   numeric(14,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit                  numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  narration               text,
  posted_at               timestamptz NOT NULL DEFAULT now(),
  created_by_employee_id  uuid REFERENCES employees(id),
  reversal_of_entry_id    uuid,
  CONSTRAINT fin_journal_one_side CHECK (NOT (debit > 0 AND credit > 0))
);
CREATE INDEX IF NOT EXISTS idx_fin_journal_company_date ON fin_journal_entries(company_id, entry_date DESC);
CREATE INDEX IF NOT EXISTS idx_fin_journal_account ON fin_journal_entries(account_id, entry_date DESC);
CREATE INDEX IF NOT EXISTS idx_fin_journal_voucher ON fin_journal_entries(voucher_id);
CREATE INDEX IF NOT EXISTS idx_fin_journal_source ON fin_journal_entries(source_type, source_id);
-- Opening balances can be posted exactly once per company per FY.
CREATE UNIQUE INDEX IF NOT EXISTS uq_fin_journal_opening
  ON fin_journal_entries(company_id, financial_year_id, account_id, entry_date)
  WHERE source_type = 'opening_balance';

-- ============================================================================
-- 8. PETTY CASH
-- ============================================================================
CREATE TABLE IF NOT EXISTS petty_cash_accounts (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name                    text NOT NULL,
  custodian_employee_id   uuid REFERENCES employees(id) ON DELETE SET NULL,
  ledger_account_id       uuid NOT NULL REFERENCES fin_accounts(id),
  opening_balance         numeric(14,2) NOT NULL DEFAULT 0 CHECK (opening_balance >= 0),
  float_limit             numeric(14,2),
  active                  boolean NOT NULL DEFAULT true,
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_petty_cash_accounts_name ON petty_cash_accounts(company_id, lower(name));

-- Closing balance = opening + allocations + replenishments − expenses − returns.
-- Stored as signed rows (never a mutated balance column) so the arithmetic can
-- be re-derived and audited at any time; src/lib/accounts/petty-cash.ts owns
-- the formula.
CREATE TABLE IF NOT EXISTS petty_cash_transactions (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  petty_cash_account_id   uuid NOT NULL REFERENCES petty_cash_accounts(id) ON DELETE CASCADE,
  txn_date                date NOT NULL DEFAULT CURRENT_DATE,
  txn_type                text NOT NULL CHECK (txn_type IN ('allocation', 'replenishment', 'expense', 'return', 'verification')),
  amount                  numeric(14,2) NOT NULL CHECK (amount > 0),
  voucher_id              uuid REFERENCES expense_vouchers(id) ON DELETE SET NULL,
  narration               text,
  created_by_employee_id  uuid REFERENCES employees(id),
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_petty_cash_txn_account ON petty_cash_transactions(petty_cash_account_id, txn_date DESC);

-- ============================================================================
-- 9. EMPLOYEE REIMBURSEMENT CLAIMS
-- ============================================================================
-- Claim -> review -> payable -> payment. `claim_fingerprint` is the
-- duplicate-claim guard: same employee + same date + same amount + same
-- description can only be submitted once.
CREATE TABLE IF NOT EXISTS employee_expense_claims (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  employee_id             uuid NOT NULL REFERENCES employees(id),
  claim_date              date NOT NULL DEFAULT CURRENT_DATE,
  category_id             uuid REFERENCES expense_categories(id) ON DELETE SET NULL,
  description             text NOT NULL,
  amount                  numeric(14,2) NOT NULL CHECK (amount > 0),
  receipt_url             text,
  status                  text NOT NULL DEFAULT 'submitted'
                            CHECK (status IN ('submitted', 'approved', 'rejected', 'paid')),
  reviewer_employee_id    uuid REFERENCES employees(id),
  reviewed_at             timestamptz,
  rejection_reason        text,
  approved_amount         numeric(14,2),
  voucher_id              uuid REFERENCES expense_vouchers(id) ON DELETE SET NULL,
  claim_fingerprint       text,
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_employee_expense_claims_company ON employee_expense_claims(company_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_employee_expense_claims_fingerprint
  ON employee_expense_claims(company_id, employee_id, claim_fingerprint)
  WHERE claim_fingerprint IS NOT NULL;

-- ============================================================================
-- 10. APPROVAL LIMITS + WORKFLOW TRAIL
-- ============================================================================
-- Configurable per role: up to what amount a role may approve, and whether it
-- may approve its own entry. The app checks this AND the "no self-approval"
-- rule; the post function independently re-checks the status.
CREATE TABLE IF NOT EXISTS fin_approval_limits (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  role_id            uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  max_amount         numeric(14,2) NOT NULL DEFAULT 0 CHECK (max_amount >= 0),
  can_self_approve   boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fin_approval_limits_unique UNIQUE (company_id, role_id)
);

CREATE TABLE IF NOT EXISTS expense_voucher_events (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_id         uuid NOT NULL REFERENCES expense_vouchers(id) ON DELETE CASCADE,
  company_id         uuid NOT NULL REFERENCES companies(id),
  action             text NOT NULL,
  from_status        text,
  to_status          text,
  actor_employee_id  uuid REFERENCES employees(id),
  actor_name         text,
  reason             text,
  changes            jsonb,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_expense_voucher_events_voucher ON expense_voucher_events(voucher_id, created_at DESC);

-- ============================================================================
-- 11. VOUCHER NUMBERING + FINANCIAL-YEAR STAMP
-- ============================================================================
-- Same numbering machinery as every other document: NM/EV/26-27/0001.
CREATE OR REPLACE FUNCTION trg_expense_vouchers_doc_no() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_code text;
  v_num  integer;
  v_fy   uuid;
BEGIN
  SELECT short_code INTO v_code FROM companies WHERE id = NEW.company_id;
  v_num := reserve_next_number(NEW.company_id, 'EXP_VOUCHER', true, NEW.voucher_date);
  NEW.voucher_no := format_document_no(v_code, 'EV', fy_label(NEW.voucher_date), v_num);
  IF NEW.financial_year_id IS NULL THEN
    SELECT id INTO v_fy FROM fin_financial_years
     WHERE company_id = NEW.company_id
       AND NEW.voucher_date BETWEEN start_date AND end_date
     ORDER BY start_date DESC LIMIT 1;
    NEW.financial_year_id := v_fy;
  END IF;
  RETURN NEW;
END; $$;

DROP TRIGGER IF EXISTS expense_vouchers_before_insert ON expense_vouchers;
CREATE TRIGGER expense_vouchers_before_insert BEFORE INSERT ON expense_vouchers
  FOR EACH ROW WHEN (NEW.voucher_no IS NULL) EXECUTE FUNCTION trg_expense_vouchers_doc_no();

-- ============================================================================
-- 12. DEFAULT CHART OF ACCOUNTS
-- ============================================================================
-- Every posting needs a real account row. These defaults make Phase 1 work on
-- day one (Office Expenses, GST input, cash/bank, vendor payable) without
-- anybody hand-building a chart first. Adding real bank accounts is the setup
-- screen's job — this only guarantees the non-payment side exists.
CREATE OR REPLACE FUNCTION fin_seed_default_accounts(p_company_id uuid) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE v_count integer := 0;
BEGIN
  INSERT INTO fin_accounts (company_id, code, name, account_type, account_group, is_cash, is_bank, is_petty_cash)
  VALUES
    (p_company_id, '1010', 'Main Cash',                        'asset',     'Cash & Bank',           true,  false, false),
    (p_company_id, '1020', 'Petty Cash',                       'asset',     'Cash & Bank',           false, false, true),
    (p_company_id, '1301', 'Input CGST',                       'asset',     'Duties & Taxes',        false, false, false),
    (p_company_id, '1302', 'Input SGST',                       'asset',     'Duties & Taxes',        false, false, false),
    (p_company_id, '1303', 'Input IGST',                       'asset',     'Duties & Taxes',        false, false, false),
    (p_company_id, '1304', 'Input Cess',                       'asset',     'Duties & Taxes',        false, false, false),
    (p_company_id, '2100', 'Sundry Creditors - Office Expenses', 'liability', 'Current Liabilities',  false, false, false),
    (p_company_id, '2110', 'Employee Reimbursement Payable',   'liability', 'Current Liabilities',   false, false, false),
    (p_company_id, '5100', 'Office & Administrative Expenses', 'expense',   'Indirect Expenses',     false, false, false),
    (p_company_id, '5110', 'Freight & Transport Charges',      'expense',   'Direct Expenses',       false, false, false),
    (p_company_id, '5120', 'Repair & Maintenance',             'expense',   'Indirect Expenses',     false, false, false),
    (p_company_id, '5200', 'Depreciation',                     'expense',   'Indirect Expenses',     false, false, false)
  ON CONFLICT (company_id, code) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END; $$;

-- ============================================================================
-- 13. POSTING (atomic, balanced, once)
-- ============================================================================
-- The debit/credit DERIVATION lives in TypeScript (src/lib/accounts/journal.ts)
-- so it is unit-tested without a database. This function is the transaction
-- boundary: it re-validates the lines it is handed (balance, company
-- ownership, approved status, not already posted) inside one statement, writes
-- the journal and flips the voucher. p_lines shape:
--   [{ "account_id": "<uuid>", "debit": 1234.56, "credit": 0, "narration": "..." }]
CREATE OR REPLACE FUNCTION fin_post_expense_voucher(
  p_voucher_id uuid,
  p_employee_id uuid,
  p_lines jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v            expense_vouchers%ROWTYPE;
  v_line       jsonb;
  v_account    uuid;
  v_debit      numeric(14,2);
  v_credit     numeric(14,2);
  v_count      integer := 0;
  v_fy_locked  boolean;
BEGIN
  SELECT * INTO v FROM expense_vouchers WHERE id = p_voucher_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense voucher not found.';
  END IF;

  IF v.status = 'posted' OR v.status = 'paid' THEN
    RAISE EXCEPTION 'This voucher is already posted. Use a reversal voucher to correct it.';
  END IF;
  IF v.status <> 'approved' THEN
    RAISE EXCEPTION 'Only an approved voucher can be posted (current status: %).', v.status;
  END IF;
  IF EXISTS (SELECT 1 FROM fin_journal_entries WHERE voucher_id = p_voucher_id) THEN
    RAISE EXCEPTION 'This voucher already has journal entries.';
  END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'No accounting lines were supplied.';
  END IF;

  SELECT COALESCE(fy.is_locked, false) INTO v_fy_locked
    FROM fin_financial_years fy WHERE fy.id = v.financial_year_id;
  IF v_fy_locked THEN
    RAISE EXCEPTION 'The financial year for this voucher is locked.';
  END IF;

  SELECT COALESCE(SUM((l->>'debit')::numeric), 0), COALESCE(SUM((l->>'credit')::numeric), 0)
    INTO v_debit, v_credit
    FROM jsonb_array_elements(p_lines) AS l;

  IF ROUND(v_debit, 2) <> ROUND(v_credit, 2) THEN
    RAISE EXCEPTION 'Journal does not balance: debit % vs credit %.', v_debit, v_credit;
  END IF;
  IF ROUND(v_debit, 2) <= 0 THEN
    RAISE EXCEPTION 'Journal total must be greater than zero.';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_account := (v_line->>'account_id')::uuid;
    IF NOT EXISTS (SELECT 1 FROM fin_accounts WHERE id = v_account AND company_id = v.company_id) THEN
      RAISE EXCEPTION 'Account % does not belong to this company.', v_account;
    END IF;
    IF ROUND(COALESCE((v_line->>'debit')::numeric, 0), 2) = 0
       AND ROUND(COALESCE((v_line->>'credit')::numeric, 0), 2) = 0 THEN
      RAISE EXCEPTION 'A journal line has no debit and no credit.';
    END IF;
    INSERT INTO fin_journal_entries (
      company_id, financial_year_id, entry_date, source_type, source_id, voucher_id,
      account_id, debit, credit, narration, created_by_employee_id
    ) VALUES (
      v.company_id, v.financial_year_id, v.voucher_date, 'expense_voucher', v.id, v.id,
      v_account,
      ROUND(COALESCE((v_line->>'debit')::numeric, 0), 2),
      ROUND(COALESCE((v_line->>'credit')::numeric, 0), 2),
      NULLIF(v_line->>'narration', ''), p_employee_id
    );
    v_count := v_count + 1;
  END LOOP;

  UPDATE expense_vouchers
     SET status = 'posted',
         posted_at = now(),
         posted_by_employee_id = p_employee_id,
         updated_at = now()
   WHERE id = p_voucher_id;

  INSERT INTO expense_voucher_events (voucher_id, company_id, action, from_status, to_status, actor_employee_id, reason)
  VALUES (p_voucher_id, v.company_id, 'posted', v.status, 'posted', p_employee_id, NULL);

  RETURN jsonb_build_object('ok', true, 'entries', v_count, 'total', ROUND(v_debit, 2));
END; $$;
REVOKE ALL ON FUNCTION fin_post_expense_voucher(uuid, uuid, jsonb) FROM PUBLIC;

-- Reversal: posts the exact opposite of every entry in one transaction and
-- marks the voucher cancelled. The original entries stay untouched (Test 10:
-- a cancelled bill must have proper reversal entries, not a deleted journal).
CREATE OR REPLACE FUNCTION fin_reverse_expense_voucher(
  p_voucher_id uuid,
  p_employee_id uuid,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v         expense_vouchers%ROWTYPE;
  v_entry   fin_journal_entries%ROWTYPE;
  v_count   integer := 0;
  v_fy      uuid;
  v_fy_locked boolean;
BEGIN
  SELECT * INTO v FROM expense_vouchers WHERE id = p_voucher_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense voucher not found.';
  END IF;
  IF v.status NOT IN ('posted', 'paid') THEN
    RAISE EXCEPTION 'Only a posted voucher can be reversed (current status: %).', v.status;
  END IF;
  IF EXISTS (SELECT 1 FROM fin_journal_entries e WHERE e.source_type = 'reversal' AND e.source_id = p_voucher_id) THEN
    RAISE EXCEPTION 'This voucher has already been reversed.';
  END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN
    RAISE EXCEPTION 'A reversal reason is required.';
  END IF;

  -- A reversal is a NEW entry dated today, so it belongs to the financial year
  -- that contains TODAY — never the original voucher's year. Copying the old
  -- year would file a live correction under a closed (locked) year and break
  -- every per-FY report. Refuse only if TODAY's year is itself locked.
  SELECT fy.id, fy.is_locked INTO v_fy, v_fy_locked
    FROM fin_financial_years fy
   WHERE fy.company_id = v.company_id
     AND CURRENT_DATE BETWEEN fy.start_date AND fy.end_date
   ORDER BY fy.start_date DESC LIMIT 1;
  IF v_fy_locked THEN
    RAISE EXCEPTION 'The financial year containing today is locked; reopen it before reversing.';
  END IF;

  FOR v_entry IN SELECT * FROM fin_journal_entries WHERE voucher_id = p_voucher_id LOOP
    INSERT INTO fin_journal_entries (
      company_id, financial_year_id, entry_date, source_type, source_id, voucher_id,
      account_id, debit, credit, narration, created_by_employee_id, reversal_of_entry_id
    ) VALUES (
      v_entry.company_id, v_fy, CURRENT_DATE, 'reversal', p_voucher_id, p_voucher_id,
      v_entry.account_id, v_entry.credit, v_entry.debit,
      'Reversal: ' || COALESCE(p_reason, ''), p_employee_id, v_entry.id
    );
    v_count := v_count + 1;
  END LOOP;

  UPDATE expense_vouchers
     SET status = 'cancelled', updated_at = now()
   WHERE id = p_voucher_id;

  INSERT INTO expense_voucher_events (voucher_id, company_id, action, from_status, to_status, actor_employee_id, reason)
  VALUES (p_voucher_id, v.company_id, 'reversed', v.status, 'cancelled', p_employee_id, p_reason);

  RETURN jsonb_build_object('ok', true, 'reversal_entries', v_count);
END; $$;
REVOKE ALL ON FUNCTION fin_reverse_expense_voucher(uuid, uuid, text) FROM PUBLIC;

-- Opening balances -> journal, once per company/FY. Debit total must equal
-- credit total or nothing is written.
CREATE OR REPLACE FUNCTION fin_post_opening_balances(
  p_company_id uuid,
  p_financial_year_id uuid,
  p_employee_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_debit  numeric(14,2);
  v_credit numeric(14,2);
  v_count  integer := 0;
  v_fy     fin_financial_years%ROWTYPE;
  r        RECORD;
BEGIN
  SELECT * INTO v_fy FROM fin_financial_years WHERE id = p_financial_year_id AND company_id = p_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Financial year not found for this company.';
  END IF;
  IF v_fy.is_locked THEN
    RAISE EXCEPTION 'This financial year is locked.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM fin_journal_entries
     WHERE company_id = p_company_id AND financial_year_id = p_financial_year_id AND source_type = 'opening_balance'
  ) THEN
    RAISE EXCEPTION 'Opening balances for this financial year are already posted.';
  END IF;

  SELECT COALESCE(SUM(debit), 0), COALESCE(SUM(credit), 0) INTO v_debit, v_credit
    FROM fin_opening_balances
   WHERE company_id = p_company_id AND financial_year_id = p_financial_year_id;
  IF v_debit = 0 AND v_credit = 0 THEN
    RAISE EXCEPTION 'There are no opening balances to post.';
  END IF;
  IF ROUND(v_debit, 2) <> ROUND(v_credit, 2) THEN
    RAISE EXCEPTION 'Opening balances do not balance: debit % vs credit %.', v_debit, v_credit;
  END IF;

  FOR r IN SELECT * FROM fin_opening_balances
            WHERE company_id = p_company_id AND financial_year_id = p_financial_year_id
            ORDER BY account_id LOOP
    INSERT INTO fin_journal_entries (
      company_id, financial_year_id, entry_date, source_type, source_id,
      account_id, debit, credit, narration, created_by_employee_id
    ) VALUES (
      p_company_id, p_financial_year_id, v_fy.start_date, 'opening_balance', p_financial_year_id,
      r.account_id, r.debit, r.credit, COALESCE(r.narration, 'Opening balance ' || v_fy.label), p_employee_id
    );
    v_count := v_count + 1;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'entries', v_count, 'debit', v_debit, 'credit', v_credit);
END; $$;
REVOKE ALL ON FUNCTION fin_post_opening_balances(uuid, uuid, uuid) FROM PUBLIC;

-- ============================================================================
-- 14. SEED: financial years, accounts, categories
-- ============================================================================
-- Current Indian FY for every existing company (back-dated vouchers outside
-- this range can still be entered — they simply carry no FY stamp until setup
-- adds the year).
INSERT INTO fin_financial_years (company_id, label, start_date, end_date, is_current)
SELECT c.id,
       to_char(d.s, 'YY') || '-' || to_char(d.s + interval '1 year', 'YY'),
       d.s::date,
       (d.s + interval '1 year - 1 day')::date,
       true
FROM companies c
CROSS JOIN LATERAL (
  SELECT make_date(
           CASE WHEN EXTRACT(MONTH FROM CURRENT_DATE) < 4 THEN EXTRACT(YEAR FROM CURRENT_DATE)::int - 1
                ELSE EXTRACT(YEAR FROM CURRENT_DATE)::int END, 4, 1) AS s
) d
ON CONFLICT (company_id, label) DO NOTHING;

SELECT fin_seed_default_accounts(id) FROM companies;

-- Master prompt §5B — the full category list as SHARED rows (company_id NULL).
INSERT INTO expense_categories (company_id, name, group_name, default_gst_rate, gst_applicable, itc_eligible, sort_order)
VALUES
  (NULL, 'Office Rent',                'Office & Administration', 0,  false, false, 10),
  (NULL, 'Electricity',                'Office & Administration', 0,  false, false, 11),
  (NULL, 'Water',                      'Office & Administration', 0,  false, false, 12),
  (NULL, 'Internet',                   'Office & Administration', 18, true,  true,  13),
  (NULL, 'Telephone',                  'Office & Administration', 18, true,  true,  14),
  (NULL, 'Mobile Recharge',            'Office & Administration', 18, true,  true,  15),
  (NULL, 'Stationery',                 'Office & Administration', 18, true,  true,  16),
  (NULL, 'Printing',                   'Office & Administration', 18, true,  true,  17),
  (NULL, 'Photocopy',                  'Office & Administration', 18, true,  true,  18),
  (NULL, 'Courier',                    'Office & Administration', 18, true,  true,  19),
  (NULL, 'Postage',                    'Office & Administration', 18, true,  true,  20),
  (NULL, 'Office Supplies',            'Office & Administration', 18, true,  true,  21),
  (NULL, 'Housekeeping',               'Office & Administration', 18, true,  true,  22),
  (NULL, 'Cleaning',                   'Office & Administration', 18, true,  true,  23),
  (NULL, 'Security',                   'Office & Administration', 18, true,  true,  24),
  (NULL, 'Office Maintenance',         'Office & Administration', 18, true,  true,  25),
  (NULL, 'Staff Welfare',              'Staff & Employee',        0,  false, false, 30),
  (NULL, 'Tea & Refreshments',         'Staff & Employee',        5,  false, false, 31),
  (NULL, 'Food Expenses',              'Staff & Employee',        5,  false, false, 32),
  (NULL, 'Employee Reimbursement',     'Staff & Employee',        0,  false, false, 33),
  (NULL, 'Staff Transportation',       'Staff & Employee',        5,  true,  true,  34),
  (NULL, 'Training',                   'Staff & Employee',        18, true,  true,  35),
  (NULL, 'Uniform',                    'Staff & Employee',        5,  true,  true,  36),
  (NULL, 'Petrol',                     'Travel & Transportation', 0,  false, false, 40),
  (NULL, 'Diesel',                     'Travel & Transportation', 0,  false, false, 41),
  (NULL, 'Taxi',                       'Travel & Transportation', 5,  true,  true,  42),
  (NULL, 'Auto',                       'Travel & Transportation', 5,  true,  true,  43),
  (NULL, 'Bus',                        'Travel & Transportation', 5,  true,  true,  44),
  (NULL, 'Train',                      'Travel & Transportation', 5,  true,  true,  45),
  (NULL, 'Air Ticket',                 'Travel & Transportation', 5,  true,  true,  46),
  (NULL, 'Hotel',                      'Travel & Transportation', 12, true,  true,  47),
  (NULL, 'Travel Allowance',           'Travel & Transportation', 0,  false, false, 48),
  (NULL, 'Local Conveyance',           'Travel & Transportation', 5,  true,  true,  49),
  (NULL, 'Transportation',             'Travel & Transportation', 5,  true,  true,  50),
  (NULL, 'Loading',                    'Travel & Transportation', 18, true,  true,  51),
  (NULL, 'Unloading',                  'Travel & Transportation', 18, true,  true,  52),
  (NULL, 'Warehouse Rent',             'Warehouse & Production',  0,  false, false, 60),
  (NULL, 'Factory Electricity',        'Warehouse & Production',  0,  false, false, 61),
  (NULL, 'Labour Charges',             'Warehouse & Production',  0,  false, false, 62),
  (NULL, 'Machine Repair',             'Warehouse & Production',  18, true,  true,  63),
  (NULL, 'Machine Maintenance',        'Warehouse & Production',  18, true,  true,  64),
  (NULL, 'Packing Expenses',           'Warehouse & Production',  18, true,  true,  65),
  (NULL, 'Material Handling',          'Warehouse & Production',  18, true,  true,  66),
  (NULL, 'Kanta / Weighbridge',        'Warehouse & Production',  18, true,  true,  67),
  (NULL, 'Loading Charges',            'Warehouse & Production',  18, true,  true,  68),
  (NULL, 'Unloading Charges',          'Warehouse & Production',  18, true,  true,  69),
  (NULL, 'Software Subscription',      'IT & Software',           18, true,  true,  70),
  (NULL, 'Hosting',                    'IT & Software',           18, true,  true,  71),
  (NULL, 'Domain Renewal',             'IT & Software',           18, true,  true,  72),
  (NULL, 'Computer Repair',            'IT & Software',           18, true,  true,  73),
  (NULL, 'Hardware Maintenance',       'IT & Software',           18, true,  true,  74),
  (NULL, 'Cloud Services',             'IT & Software',           18, true,  true,  75),
  (NULL, 'CA Fees',                    'Professional & Legal',    18, true,  true,  80),
  (NULL, 'Accounting Fees',            'Professional & Legal',    18, true,  true,  81),
  (NULL, 'Legal Fees',                 'Professional & Legal',    18, true,  true,  82),
  (NULL, 'Consultancy',                'Professional & Legal',    18, true,  true,  83),
  (NULL, 'Audit Fees',                 'Professional & Legal',    18, true,  true,  84),
  (NULL, 'Government Fees',            'Professional & Legal',    0,  false, false, 85),
  (NULL, 'Bank Charges',               'Professional & Legal',    0,  false, false, 86),
  (NULL, 'Advertising',                'Marketing & Sales',       18, true,  true,  90),
  (NULL, 'Photography',                'Marketing & Sales',       18, true,  true,  91),
  (NULL, 'Product Samples',            'Marketing & Sales',       18, true,  true,  92),
  (NULL, 'Marketing',                  'Marketing & Sales',       18, true,  true,  93),
  (NULL, 'Social Media',               'Marketing & Sales',       18, true,  true,  94),
  (NULL, 'Website Maintenance',        'Marketing & Sales',       18, true,  true,  95),
  (NULL, 'Miscellaneous',              'Other',                   0,  false, false, 900),
  (NULL, 'Emergency',                  'Other',                   0,  false, false, 901),
  (NULL, 'Other Business Expenses',    'Other',                   0,  false, false, 902),
  (NULL, 'Office Asset',               'Other',                   18, true,  true,  903)
ON CONFLICT DO NOTHING;

-- ============================================================================
-- 15. RLS + CAPABILITIES
-- ============================================================================
-- Same posture as the customs-rate module: RLS on, forced, and no
-- anon/authenticated grant — every read/write goes through a Server Action
-- using the service-role client after a capability check.
ALTER TABLE fin_financial_years ENABLE ROW LEVEL SECURITY;
ALTER TABLE fin_financial_years FORCE ROW LEVEL SECURITY;
ALTER TABLE fin_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE fin_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE fin_opening_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE fin_opening_balances FORCE ROW LEVEL SECURITY;
ALTER TABLE expense_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_categories FORCE ROW LEVEL SECURITY;
ALTER TABLE expense_vouchers ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_vouchers FORCE ROW LEVEL SECURITY;
ALTER TABLE expense_voucher_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_voucher_items FORCE ROW LEVEL SECURITY;
ALTER TABLE expense_voucher_charges ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_voucher_charges FORCE ROW LEVEL SECURITY;
ALTER TABLE fin_journal_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE fin_journal_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE petty_cash_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE petty_cash_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE petty_cash_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE petty_cash_transactions FORCE ROW LEVEL SECURITY;
ALTER TABLE employee_expense_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_expense_claims FORCE ROW LEVEL SECURITY;
ALTER TABLE fin_approval_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE fin_approval_limits FORCE ROW LEVEL SECURITY;
ALTER TABLE expense_voucher_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_voucher_events FORCE ROW LEVEL SECURITY;

REVOKE ALL ON fin_financial_years, fin_accounts, fin_opening_balances, expense_categories,
              expense_vouchers, expense_voucher_items, expense_voucher_charges, fin_journal_entries,
              petty_cash_accounts, petty_cash_transactions, employee_expense_claims,
              fin_approval_limits, expense_voucher_events
  FROM anon, authenticated;

INSERT INTO capabilities (code, description) VALUES
  ('accounts_view',           'Purchase & Accounts: view the accounts dashboard, expense register, cash book, bank book and trial balance'),
  ('accounts_expense_entry',  'Purchase & Accounts: create, submit and edit expense vouchers, petty cash, categories and reimbursement claims'),
  ('accounts_expense_approve','Purchase & Accounts: approve/reject submitted expense vouchers, reimbursement claims and post approved vouchers'),
  ('accounts_setup',          'Purchase & Accounts: financial years, cash/bank accounts, opening balances and approval limits')
ON CONFLICT (code) DO UPDATE SET description = EXCLUDED.description;

INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, x.cap
FROM roles r
JOIN (VALUES
  ('Admin',            'accounts_view'),
  ('Admin',            'accounts_expense_entry'),
  ('Admin',            'accounts_expense_approve'),
  ('Admin',            'accounts_setup'),
  ('MD',               'accounts_view'),
  ('MD',               'accounts_expense_entry'),
  ('MD',               'accounts_expense_approve'),
  ('MD',               'accounts_setup'),
  ('Higher Authority', 'accounts_view'),
  ('Higher Authority', 'accounts_expense_approve'),
  ('Finance',          'accounts_view'),
  ('Finance',          'accounts_expense_entry'),
  ('Finance',          'accounts_expense_approve'),
  ('Order Entry',      'accounts_expense_entry')
) AS x(role_name, cap) ON x.role_name = r.name
ON CONFLICT DO NOTHING;

COMMENT ON TABLE expense_vouchers IS
  'Phase 1 of Purchase & Accounts: one posted-atomically expense voucher. expense_type = accounting nature, payment_mode = how the money left; UPI always names its real bank account in payment_account_id so it can never double-count in Cash Book and Bank Book.';
COMMENT ON TABLE fin_journal_entries IS
  'Double-entry journal. Written only by fin_post_expense_voucher / fin_reverse_expense_voucher / fin_post_opening_balances — never edited in place; a correction is a reversal pair.';
COMMENT ON COLUMN expense_vouchers.payment_account_id IS
  'fin_accounts row the money actually left. For UPI this is the linked bank account (not a cash account), which is what keeps UPI out of the Cash Book.';

-- ============================================================================

CREATE TABLE IF NOT EXISTS fin_settings (
  company_id     uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  legal_name     text,
  gstin          text,
  home_state     text,
  round_to_rupee boolean NOT NULL DEFAULT false,
  updated_at     timestamptz
);
ALTER TABLE fin_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE fin_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON fin_settings FROM anon, authenticated;

-- The posting functions are SECURITY DEFINER and revoked from PUBLIC; the app
-- calls them with the service-role client, so that role needs EXECUTE.
GRANT EXECUTE ON FUNCTION fin_post_expense_voucher(uuid, uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION fin_reverse_expense_voucher(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION fin_post_opening_balances(uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION fin_seed_default_accounts(uuid) TO service_role;


-- ============================================================================
-- SECTION 34 — INVENTORY CENTRALIZATION FOUNDATION (2026-11-20b)
-- Folded from db/2026-11-20b-inventory-master-sku-foundation.sql. Additive only:
-- Master SKU layer, store SKU mappings, stock entries + photos, reviews, return
-- settlements. Existing inventory tables, functions and data are not modified.
-- ============================================================================

-- =============================================================================
-- 2026-11-20b — INVENTORY CENTRALIZATION FOUNDATION (Phase A)
-- =============================================================================
-- Adds a cross-company MASTER SKU layer, per-store SKU mappings, physical stock
-- entries with mandatory photo evidence, photo history, corrections, order
-- matching / review records, and return settlements.
--
-- WHY ADDITIVE ONLY
--   The existing inventory engine (db/2026-11-14c + 2026-11-16-phase4) already
--   has the correct, tested core: staged balances, an immutable ledger, atomic
--   movements, reservations and challans. This migration does NOT touch those
--   tables' data or the functions that move stock. It adds a master layer and
--   links existing variant rows to it with a nullable column + backfill.
--
-- WHAT IS PRESERVED EXACTLY
--   * Every existing inventory_product_variants row, SKU, balance, ledger row,
--     reservation and challan stays as-is.
--   * Order size/unit values are never read, converted or rewritten here.
--     Size is copied as an opaque label for identity/matching only.
--   * No company_measurement_settings interaction of any kind.
--
-- BACKFILL (deterministic, re-runnable)
--   1. One inventory_master_products row per existing inventory_products row.
--      A shared product_code is NOT proof of the same physical product; sharing a
--      Master SKU is a deliberate admin merge, never an automatic backfill guess.
--   2. One inventory_master_variants row per distinct (master product, size,
--      colour); every existing variant is linked to it.
--   3. Store SKU mappings are created only where history proves the mapping:
--      an order in that store used a SKU that resolves to a variant of the same
--      company + category. Ambiguous SKUs are deliberately left unmapped for an
--      admin to map in the UI — never guessed.
--
-- Re-runnable: every object is IF NOT EXISTS / ADD COLUMN IF NOT EXISTS, the
-- backfill skips already-linked rows, and inserts are conflict-guarded.
-- Rollback: drop the new tables/function and the two added nullable columns;
-- no existing row was modified in a way that cannot be regenerated.
-- =============================================================================


-- ---------------------------------------------------------------------------
-- 0. CAPABILITIES
-- ---------------------------------------------------------------------------
INSERT INTO capabilities (code, description) VALUES
  ('inventory_master_admin',    'Create, edit and merge Master SKUs and company/store SKU mappings'),
  ('inventory_photo_upload',    'Upload, replace and add stock photos (photo history is always kept)'),
  ('inventory_review',          'Review marketplace order photos against actual physical stock photos'),
  ('inventory_stock_approve',   'Approve new stock entries, stock corrections and locally received returns'),
  ('inventory_central_allocate','Allocate central physical stock across companies'),
  ('inventory_return_settle',   'Update return settlements (received / settled / liquidated / destroyed)')
ON CONFLICT (code) DO NOTHING;

-- Admin/MD own the master and approval scopes; Inventory owns daily operations;
-- Logistics can review and settle; nobody's existing grants are removed.
INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, c.code
FROM roles r
CROSS JOIN (VALUES
  ('inventory_master_admin'),
  ('inventory_stock_approve'),
  ('inventory_central_allocate')
) AS c(code)
WHERE r.name IN ('MD', 'Admin')
ON CONFLICT DO NOTHING;

INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, 'inventory_photo_upload'
FROM roles r
WHERE r.name IN ('MD', 'Admin', 'Inventory', 'Logistics', 'Order Entry')
ON CONFLICT DO NOTHING;

INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, 'inventory_review'
FROM roles r
WHERE r.name IN ('MD', 'Admin', 'Inventory', 'Logistics')
ON CONFLICT DO NOTHING;

INSERT INTO role_capabilities (role_id, capability_code)
SELECT r.id, 'inventory_return_settle'
FROM roles r
WHERE r.name IN ('MD', 'Admin', 'Inventory', 'Logistics')
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- 1. MASTER PRODUCTS — cross-company design identity
-- ---------------------------------------------------------------------------
-- A master product is the physical DESIGN (e.g. "Hand Braided Jute Rug").
-- Material/construction live here because a different material is a different
-- physical product, never a variant of the same one.
CREATE TABLE IF NOT EXISTS inventory_master_products (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_code       citext NOT NULL UNIQUE,
  name              text NOT NULL,
  design_code       text,
  item_category_id  uuid REFERENCES item_categories(id),
  material          text,
  construction      text,
  notes             text,
  active            boolean NOT NULL DEFAULT true,
  created_by_employee_id uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE inventory_master_products IS
  '2026-11-20: cross-company physical product design. A different material or '
  'construction is a different master product. Existing product rows are linked '
  'to it through inventory_master_variants; no existing product is rewritten.';

CREATE INDEX IF NOT EXISTS idx_inventory_master_products_category
  ON inventory_master_products(item_category_id);

-- ---------------------------------------------------------------------------
-- 2. MASTER VARIANTS — the permanent physical identity (Master SKU)
-- ---------------------------------------------------------------------------
-- size_label / size_unit hold the ORIGINAL saved values exactly as entered
-- (e.g. "4x6 FT" or "120x180 CM"). They are never converted. Two values are the
-- same variant only when the stored text matches exactly (case/space-normalised
-- by the app, not by measurement settings).
CREATE TABLE IF NOT EXISTS inventory_master_variants (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_product_id uuid NOT NULL REFERENCES inventory_master_products(id) ON DELETE RESTRICT,
  master_sku        citext NOT NULL UNIQUE,
  size_label        text NOT NULL DEFAULT '',
  size_unit         text,
  length_value      numeric(12,4) CHECK (length_value IS NULL OR length_value > 0),
  width_value       numeric(12,4) CHECK (width_value IS NULL OR width_value > 0),
  colour            text NOT NULL DEFAULT '',
  variant_attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  active            boolean NOT NULL DEFAULT true,
  created_by_employee_id uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (master_product_id, size_label, colour)
);

COMMENT ON TABLE inventory_master_variants IS
  '2026-11-20: one row per interchangeable physical variant. master_sku is '
  'permanent even when a marketplace SKU changes. size_label/size_unit are the '
  'original values, never converted by measurement settings.';
COMMENT ON COLUMN inventory_master_variants.master_sku IS
  'Permanent Master SKU (e.g. NYK-JUTE-0001). Assigned once; merging two master '
  'variants migrates mappings and records history — the SKU is never reused.';

CREATE INDEX IF NOT EXISTS idx_inventory_master_variants_product
  ON inventory_master_variants(master_product_id);
CREATE INDEX IF NOT EXISTS idx_inventory_master_variants_size
  ON inventory_master_variants(size_label, colour);

-- ---------------------------------------------------------------------------
-- 3. STORE SKU MAPPINGS — many marketplace SKUs -> one master variant
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_store_sku_map (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  store_id                uuid NOT NULL REFERENCES stores(id),
  master_variant_id       uuid NOT NULL REFERENCES inventory_master_variants(id) ON DELETE RESTRICT,
  store_sku               citext NOT NULL,
  marketplace_listing_id  text,
  is_active               boolean NOT NULL DEFAULT true,
  created_by_employee_id  uuid REFERENCES employees(id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  -- A marketplace SKU identifies exactly ONE product in ONE store. This is the
  -- duplicate/conflict guard: the same store SKU can never point at two masters.
  UNIQUE (store_id, store_sku)
);

COMMENT ON TABLE inventory_store_sku_map IS
  '2026-11-20: marketplace/store SKU -> permanent Master SKU. Four store SKUs '
  'may map to one master variant; one store SKU may never map to two. Company '
  'is denormalised for scoping and must match the store''s company (checked in '
  'the app before every write).';
COMMENT ON COLUMN inventory_store_sku_map.is_active IS
  'Inactive mappings are kept for history; a SKU can be re-pointed by inserting '
  'a new mapping only after the old one is deactivated, and every change writes '
  'inventory_store_sku_map_history.';

CREATE INDEX IF NOT EXISTS idx_inventory_store_sku_map_master
  ON inventory_store_sku_map(master_variant_id, is_active);
CREATE INDEX IF NOT EXISTS idx_inventory_store_sku_map_company
  ON inventory_store_sku_map(company_id, store_id);

CREATE TABLE IF NOT EXISTS inventory_store_sku_map_history (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  map_id                 uuid REFERENCES inventory_store_sku_map(id) ON DELETE SET NULL,
  company_id             uuid NOT NULL REFERENCES companies(id),
  store_id               uuid NOT NULL REFERENCES stores(id),
  store_sku              citext NOT NULL,
  old_master_variant_id  uuid REFERENCES inventory_master_variants(id),
  new_master_variant_id  uuid REFERENCES inventory_master_variants(id),
  action                 text NOT NULL CHECK (action IN ('CREATED', 'REPOINTED', 'DEACTIVATED', 'MERGED')),
  reason                 text,
  changed_by_employee_id uuid REFERENCES employees(id),
  changed_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_store_sku_map_history_sku
  ON inventory_store_sku_map_history(store_id, store_sku, changed_at DESC);

-- ---------------------------------------------------------------------------
-- 4. LINK EXISTING VARIANTS TO A MASTER VARIANT (nullable, backfilled)
-- ---------------------------------------------------------------------------
ALTER TABLE inventory_product_variants
  ADD COLUMN IF NOT EXISTS master_variant_id uuid REFERENCES inventory_master_variants(id);
CREATE INDEX IF NOT EXISTS idx_inventory_variants_master
  ON inventory_product_variants(master_variant_id);

-- Same link on reservations, so central/master-level reservation and stock
-- checks can be added without changing the existing reservation guarantees.
ALTER TABLE inventory_reservations
  ADD COLUMN IF NOT EXISTS master_variant_id uuid REFERENCES inventory_master_variants(id);
ALTER TABLE inventory_reservations
  ADD COLUMN IF NOT EXISTS entry_id uuid;
CREATE INDEX IF NOT EXISTS idx_inventory_reservations_master
  ON inventory_reservations(master_variant_id) WHERE master_variant_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 5. PHYSICAL STOCK ENTRIES — the evidence layer (balances stay authoritative)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_stock_entries (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  owner_company_id  uuid NOT NULL REFERENCES companies(id),
  store_id          uuid REFERENCES stores(id),
  warehouse_id      uuid NOT NULL REFERENCES inventory_warehouses(id),
  master_variant_id uuid NOT NULL REFERENCES inventory_master_variants(id),
  -- Optional link to the operating company's own variant row. Cross-company
  -- stock may have no variant in the receiving company; master_variant_id is
  -- then the only identity.
  variant_id        uuid REFERENCES inventory_product_variants(id),
  entry_type        text NOT NULL DEFAULT 'NEW_STOCK'
                      CHECK (entry_type IN ('NEW_STOCK', 'RETURN_RECEIVED', 'OPENING')),
  quantity          numeric(14,3) NOT NULL CHECK (quantity > 0),
  sqft              numeric(16,3) NOT NULL DEFAULT 0 CHECK (sqft >= 0),
  storage_location  text,
  status            text NOT NULL DEFAULT 'PENDING_APPROVAL'
                      CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  remarks           text,
  approved_by_employee_id uuid REFERENCES employees(id),
  approved_at       timestamptz,
  created_by_employee_id  uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE inventory_stock_entries IS
  '2026-11-20: one physical stock receipt / verified batch. The live quantity '
  'still lives in inventory_balances; an entry is the evidence + approval record '
  'that a photo and a person are attached to. Only APPROVED entries may be '
  'posted to stock (the app posts through inventory_apply_movement).';

CREATE INDEX IF NOT EXISTS idx_inventory_stock_entries_master
  ON inventory_stock_entries(master_variant_id, status);
CREATE INDEX IF NOT EXISTS idx_inventory_stock_entries_company
  ON inventory_stock_entries(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inventory_stock_entries_store
  ON inventory_stock_entries(store_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 6. PHOTOS + PHOTO AUDIT
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_entry_photos (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id          uuid NOT NULL REFERENCES inventory_stock_entries(id) ON DELETE CASCADE,
  master_variant_id uuid NOT NULL REFERENCES inventory_master_variants(id),
  image_path        text,
  image_url         text NOT NULL,
  image_type        text NOT NULL CHECK (image_type IN (
                      'PRODUCT_MAIN', 'FULL_STOCK', 'CLOSE_UP', 'DESIGN_DETAIL',
                      'COLOUR_REFERENCE', 'SIZE_MEASUREMENT', 'QUALITY_CHECK',
                      'PACKAGING', 'ORDER_REFERENCE', 'RETURNED_PRODUCT')),
  file_name         text,
  mime_type         text CHECK (mime_type IS NULL OR mime_type IN ('image/jpeg', 'image/jpg', 'image/png', 'image/webp')),
  size_bytes        bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  is_active         boolean NOT NULL DEFAULT true,
  replaced_photo_id uuid REFERENCES inventory_entry_photos(id),
  update_reason     text,
  uploaded_by_employee_id uuid REFERENCES employees(id),
  uploaded_at       timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE inventory_entry_photos IS
  '2026-11-20: actual stock photos. Photos are evidence of product identity, '
  'not proof that the goods physically exist — physical verification is a '
  'separate check on inventory_stock_entries. Old photos are never overwritten: '
  'a replacement deactivates the old row and links it through replaced_photo_id.';

CREATE INDEX IF NOT EXISTS idx_inventory_entry_photos_entry
  ON inventory_entry_photos(entry_id, is_active);
CREATE INDEX IF NOT EXISTS idx_inventory_entry_photos_master
  ON inventory_entry_photos(master_variant_id, uploaded_at DESC);

CREATE TABLE IF NOT EXISTS inventory_photo_audit (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  photo_id              uuid REFERENCES inventory_entry_photos(id) ON DELETE SET NULL,
  entry_id              uuid REFERENCES inventory_stock_entries(id) ON DELETE CASCADE,
  action_type           text NOT NULL CHECK (action_type IN ('UPLOADED', 'REPLACED', 'DEACTIVATED')),
  old_image_reference   text,
  new_image_reference   text,
  reason                text,
  employee_id           uuid REFERENCES employees(id),
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_photo_audit_entry
  ON inventory_photo_audit(entry_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 7. STOCK CORRECTIONS — never a silent overwrite
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_stock_corrections (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  entry_id            uuid REFERENCES inventory_stock_entries(id),
  master_variant_id   uuid NOT NULL REFERENCES inventory_master_variants(id),
  warehouse_id        uuid NOT NULL REFERENCES inventory_warehouses(id),
  previous_quantity   numeric(14,3) NOT NULL,
  corrected_quantity  numeric(14,3) NOT NULL,
  quantity_difference numeric(14,3) GENERATED ALWAYS AS (corrected_quantity - previous_quantity) STORED,
  reason              text NOT NULL CHECK (reason IN (
                        'PHYSICAL_COUNT_MISMATCH', 'DUPLICATE_ENTRY', 'DATA_ENTRY_MISTAKE',
                        'DAMAGED_STOCK', 'MISSING_STOCK', 'OTHER')),
  remarks             text,
  supporting_photo_ids uuid[] NOT NULL DEFAULT '{}',
  status              text NOT NULL DEFAULT 'PENDING_APPROVAL'
                        CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  approved_by_employee_id uuid REFERENCES employees(id),
  approved_at         timestamptz,
  created_by_employee_id  uuid REFERENCES employees(id),
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_stock_corrections_master
  ON inventory_stock_corrections(master_variant_id, status);

-- ---------------------------------------------------------------------------
-- 8. ORDER MATCHING + PHOTO REVIEW
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_order_matches (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  order_id          uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  store_id          uuid REFERENCES stores(id),
  store_sku         citext,
  master_variant_id uuid REFERENCES inventory_master_variants(id),
  entry_id          uuid REFERENCES inventory_stock_entries(id),
  requested_qty     numeric(14,3) NOT NULL DEFAULT 0 CHECK (requested_qty >= 0),
  matched_qty       numeric(14,3) NOT NULL DEFAULT 0 CHECK (matched_qty >= 0),
  status            text NOT NULL DEFAULT 'NEW_STOCK_REQUIRED'
                      CHECK (status IN ('AVAILABLE', 'PARTIAL', 'NEW_STOCK_REQUIRED',
                                        'REVIEW_REQUIRED', 'APPROVED', 'REJECTED')),
  notes             text,
  created_by_employee_id uuid REFERENCES employees(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
-- One live match per order row (an order row is one SKU, per the existing
-- batch-order model). Re-running the matcher updates it.
CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_order_matches_order
  ON inventory_order_matches(order_id);
CREATE INDEX IF NOT EXISTS idx_inventory_order_matches_master
  ON inventory_order_matches(master_variant_id, status);

CREATE TABLE IF NOT EXISTS inventory_reviews (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  order_id          uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  match_id          uuid REFERENCES inventory_order_matches(id) ON DELETE SET NULL,
  master_variant_id uuid REFERENCES inventory_master_variants(id),
  entry_id          uuid REFERENCES inventory_stock_entries(id),
  review_status     text NOT NULL CHECK (review_status IN (
                      'MATCHED_APPROVED', 'DESIGN_MISMATCH', 'SIZE_MISMATCH',
                      'COLOUR_MISMATCH', 'MATERIAL_MISMATCH', 'QUALITY_ISSUE',
                      'NEED_MORE_PHOTOS', 'MANUAL_REVIEW')),
  review_notes      text,
  reviewed_by_employee_id uuid REFERENCES employees(id),
  reviewed_at       timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_reviews_order
  ON inventory_reviews(order_id, reviewed_at DESC);

-- ---------------------------------------------------------------------------
-- 9. RETURN SETTLEMENTS — returns NEVER add stock automatically
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS return_settlements (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id),
  order_id           uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  return_request_id  uuid REFERENCES return_requests(id) ON DELETE SET NULL,
  settlement_type    text NOT NULL DEFAULT 'RETURNED_NOT_RECEIVED'
                       CHECK (settlement_type IN (
                         'RETURNED_NOT_RECEIVED', 'SETTLED_WITH_CUSTOMER', 'REFUND_COMPLETED',
                         'LOCAL_DISPOSAL', 'LIQUIDATED', 'DESTROYED',
                         'RETURN_RECEIVED_LOCALLY', 'OTHER')),
  received_locally   boolean NOT NULL DEFAULT false,
  received_quantity  numeric(14,3) NOT NULL DEFAULT 0 CHECK (received_quantity >= 0),
  evidence_photos    uuid[] NOT NULL DEFAULT '{}',
  physical_stock_added boolean NOT NULL DEFAULT false,
  stock_entry_id     uuid REFERENCES inventory_stock_entries(id),
  status             text NOT NULL DEFAULT 'OPEN'
                       CHECK (status IN ('OPEN', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CLOSED')),
  notes              text,
  updated_by_employee_id uuid REFERENCES employees(id),
  approved_by_employee_id uuid REFERENCES employees(id),
  approved_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- Only a locally received return may ever claim a stock impact.
  CHECK (NOT physical_stock_added OR (settlement_type = 'RETURN_RECEIVED_LOCALLY' AND received_locally)),
  CHECK (physical_stock_added = false OR stock_entry_id IS NOT NULL)
);
-- One settlement per order; updates are append-audited by the app.
CREATE UNIQUE INDEX IF NOT EXISTS uq_return_settlements_order
  ON return_settlements(order_id);
CREATE INDEX IF NOT EXISTS idx_return_settlements_company_status
  ON return_settlements(company_id, status, updated_at DESC);

COMMENT ON TABLE return_settlements IS
  '2026-11-20: what physically happened to a returned marketplace order. Seven '
  'of the eight settlement types have ZERO stock impact. Only an approved '
  'RETURN_RECEIVED_LOCALLY (with photo evidence) may create an inventory_stock_'
  'entry and post stock.';

-- ---------------------------------------------------------------------------
-- 10. CENTRAL AVAILABILITY BY MASTER VARIANT
-- ---------------------------------------------------------------------------
-- Aggregates every company's existing balances for the master variant. This is
-- the number an order in ANY company/store sees. It never writes anything and
-- does not replace inventory_reserve(), which remains the oversell guard.
CREATE OR REPLACE FUNCTION inventory_master_availability(p_master_variant_id uuid)
RETURNS TABLE (
  physical_pcs numeric,
  reserved_pcs numeric,
  available_pcs numeric,
  physical_sqft numeric,
  reserved_sqft numeric,
  available_sqft numeric
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH ready AS (
    SELECT COALESCE(SUM(b.pcs), 0)::numeric AS pcs,
           COALESCE(SUM(b.sqft), 0)::numeric AS sqft
    FROM inventory_balances b
    JOIN inventory_product_variants v ON v.id = b.variant_id
    WHERE v.master_variant_id = p_master_variant_id
      AND b.stage = 'READY'
  ), reserved AS (
    SELECT COALESCE(SUM(r.pcs - r.fulfilled_pcs), 0)::numeric AS pcs,
           COALESCE(SUM(r.sqft - r.fulfilled_sqft), 0)::numeric AS sqft
    FROM inventory_reservations r
    JOIN inventory_product_variants v ON v.id = r.variant_id
    WHERE v.master_variant_id = p_master_variant_id
      AND r.status = 'ACTIVE'
  )
  SELECT ready.pcs,
         reserved.pcs,
         GREATEST(ready.pcs - reserved.pcs, 0),
         ready.sqft,
         reserved.sqft,
         GREATEST(ready.sqft - reserved.sqft, 0)
  FROM ready, reserved;
$$;

COMMENT ON FUNCTION inventory_master_availability(uuid) IS
  '2026-11-20: READY minus ACTIVE reservations across every company variant '
  'linked to this master variant. Read-only central availability for order '
  'matching; reservations still go through inventory_reserve()/inventory_'
  'reserve_order() so overselling remains impossible.';

-- ---------------------------------------------------------------------------
-- 11. BACKFILL — existing products/variants become master rows
-- ---------------------------------------------------------------------------
-- 11a. ONE master product per existing inventory_products row — never one per
-- product_code. product_code is only unique inside a company; the same code in
-- another company can be a completely different product (different name,
-- category, material). Sharing a Master SKU is a deliberate, audited admin
-- merge (2026-11-20c), never an automatic backfill guess.
--
-- master_code is namespaced with the company short_code, which is unique, so
-- codes can never collide and no product's variants can attach to another
-- product's master. Blank codes are skipped (nothing safe to key them on); an
-- admin can create those masters manually.
--
-- 11a–11c are one loop so linking always uses that product's OWN master.
DO $$
DECLARE
  p          RECORD;
  grp        RECORD;
  v_code     text;
  v_suffix   text;
  v_sku_base text;
  v_seq      integer;
  v_mp_id    uuid;
  v_mv_id    uuid;
  v_sku      text;
BEGIN
  FOR p IN
    SELECT ip.id, ip.company_id, ip.item_category_id, ip.name, ip.product_code,
           ip.active, c.short_code
    FROM inventory_products ip
    JOIN companies c ON c.id = ip.company_id
    WHERE btrim(ip.product_code) <> ''
    ORDER BY ip.created_at, ip.id
  LOOP
    v_suffix := lower(regexp_replace(coalesce(p.short_code, ''), '[^a-zA-Z0-9]+', '-', 'g'));
    v_suffix := btrim(v_suffix, '-');
    IF v_suffix = '' THEN v_suffix := left(p.company_id::text, 8); END IF;
    v_code := lower(btrim(p.product_code)) || '-' || v_suffix;

    SELECT id INTO v_mp_id FROM inventory_master_products WHERE master_code = v_code;
    IF v_mp_id IS NULL THEN
      INSERT INTO inventory_master_products (master_code, name, item_category_id, active)
      VALUES (v_code, p.name, p.item_category_id, p.active)
      RETURNING id INTO v_mp_id;
    END IF;

    v_sku_base := upper(regexp_replace(v_code, '[^a-zA-Z0-9]+', '-', 'g'));
    v_sku_base := btrim(v_sku_base, '-');
    IF v_sku_base = '' THEN v_sku_base := 'MASTER'; END IF;

    FOR grp IN
      SELECT DISTINCT size_label, colour
      FROM inventory_product_variants
      WHERE product_id = p.id
      ORDER BY size_label, colour
    LOOP
      SELECT id INTO v_mv_id
      FROM inventory_master_variants
      WHERE master_product_id = v_mp_id
        AND size_label = grp.size_label
        AND colour = grp.colour
      LIMIT 1;

      IF v_mv_id IS NULL THEN
        v_seq := (SELECT count(*) FROM inventory_master_variants WHERE master_product_id = v_mp_id) + 1;
        LOOP
          v_sku := v_sku_base || '-' || lpad(v_seq::text, GREATEST(4, length(v_seq::text)), '0');
          EXIT WHEN NOT EXISTS (SELECT 1 FROM inventory_master_variants WHERE master_sku = v_sku);
          v_seq := v_seq + 1;
        END LOOP;

        INSERT INTO inventory_master_variants
          (master_product_id, master_sku, size_label, colour)
        VALUES (v_mp_id, v_sku, grp.size_label, grp.colour)
        RETURNING id INTO v_mv_id;
      END IF;

      -- Exact strings only: no trimming or unit conversion of stored sizes.
      UPDATE inventory_product_variants
      SET master_variant_id = v_mv_id
      WHERE product_id = p.id
        AND size_label = grp.size_label
        AND colour = grp.colour
        AND master_variant_id IS NULL;
    END LOOP;
  END LOOP;
END $$;

-- 11d. Store SKU mappings only where order history proves them. Distinct on
-- (store, sku) keeps exactly one master per marketplace SKU; ambiguity is left
-- for the mapping screen instead of being guessed.
INSERT INTO inventory_store_sku_map (company_id, store_id, master_variant_id, store_sku)
SELECT DISTINCT ON (o.store_id, lower(btrim(o.sku_label)))
       o.company_id,
       o.store_id,
       v.master_variant_id,
       btrim(o.sku_label)
FROM orders o
JOIN inventory_products p
  ON p.company_id = o.company_id
 AND p.item_category_id = o.item_category_id
JOIN inventory_product_variants v
  ON v.product_id = p.id
 AND lower(v.sku::text) = lower(btrim(o.sku_label))
WHERE o.store_id IS NOT NULL
  AND btrim(o.sku_label) <> ''
  AND v.master_variant_id IS NOT NULL
ORDER BY o.store_id, lower(btrim(o.sku_label)), o.entry_timestamp
ON CONFLICT (store_id, store_sku) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 12. RLS — same convention as the existing inventory module
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'inventory_master_products', 'inventory_master_variants',
    'inventory_store_sku_map', 'inventory_store_sku_map_history',
    'inventory_stock_entries', 'inventory_entry_photos', 'inventory_photo_audit',
    'inventory_stock_corrections', 'inventory_order_matches', 'inventory_reviews',
    'return_settlements'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS inventory_read ON %I', t);
    EXECUTE format('CREATE POLICY inventory_read ON %I FOR SELECT TO authenticated USING (true)', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 13. PRIVATE PHOTO BUCKET
-- ---------------------------------------------------------------------------
-- Private on purpose: stock photos are internal evidence. The app uploads with
-- the service role and streams them back through an authenticated proxy route;
-- no public object URL is exposed. Guarded because storage.buckets only exists
-- on Supabase (the plain-Postgres harness has no storage schema).
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public)
    VALUES ('inventory-photos', 'inventory-photos', false)
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;


-- =============================================================================
-- VERIFICATION (read-only)
-- =============================================================================
-- 1) Every existing variant linked to a master (must be 0 unlinked when every
--    product has a non-blank product_code):
--    SELECT count(*) FROM inventory_product_variants WHERE master_variant_id IS NULL;
-- 2) Master SKUs are unique and stable:
--    SELECT master_sku, count(*) FROM inventory_master_variants GROUP BY master_sku HAVING count(*) > 1;
-- 3) Mappings cannot conflict:
--    SELECT store_id, store_sku, count(*) FROM inventory_store_sku_map
--     GROUP BY store_id, store_sku HAVING count(*) > 1;
-- 4) Existing stock/ledger untouched:
--    SELECT (SELECT count(*) FROM inventory_balances) AS balances,
--           (SELECT count(*) FROM inventory_ledger) AS ledger,
--           (SELECT count(*) FROM inventory_reservations) AS reservations;
-- 5) Original order sizes exactly as saved:
--    SELECT ref_no, size_label FROM orders ORDER BY entry_timestamp DESC LIMIT 10;
-- 6) Return settlement safety constraint:
--    SELECT count(*) FROM return_settlements WHERE physical_stock_added AND settlement_type <> 'RETURN_RECEIVED_LOCALLY';
-- 7) No master product covers differently-named product rows (would mean the
--    code-keyed backfill merged different products):

--    SELECT mp.master_code, count(DISTINCT lower(btrim(p.name))) AS names
--      FROM inventory_master_products mp
--      JOIN inventory_master_variants mv ON mv.master_product_id = mp.id
--      JOIN inventory_product_variants v ON v.master_variant_id = mv.id
--      JOIN inventory_products p ON p.id = v.product_id
--     GROUP BY mp.master_code HAVING count(DISTINCT lower(btrim(p.name))) > 1;
-- =============================================================================

-- =============================================================================
-- SECTION 35 — MASTER SKU MERGE (2026-11-20c)
-- =============================================================================
-- Folded from db/2026-11-20c-inventory-master-merge.sql. A merge never deletes
-- a Master SKU: the source becomes inactive with merged_into_id, and its store
-- mappings / variant links / reservations move to the target atomically.

ALTER TABLE inventory_master_variants
  ADD COLUMN IF NOT EXISTS merged_into_id uuid REFERENCES inventory_master_variants(id);
CREATE INDEX IF NOT EXISTS idx_inventory_master_variants_merged_into
  ON inventory_master_variants(merged_into_id) WHERE merged_into_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS inventory_master_merge_log (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_variant_id     uuid NOT NULL REFERENCES inventory_master_variants(id),
  target_variant_id     uuid NOT NULL REFERENCES inventory_master_variants(id),
  source_master_sku     citext NOT NULL,
  target_master_sku     citext NOT NULL,
  mappings_moved        integer NOT NULL DEFAULT 0,
  variants_moved        integer NOT NULL DEFAULT 0,
  reservations_moved    integer NOT NULL DEFAULT 0,
  reason                text,
  merged_by_employee_id uuid REFERENCES employees(id),
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_master_merge_log_target
  ON inventory_master_merge_log(target_variant_id, created_at DESC);

ALTER TABLE inventory_master_merge_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS inventory_read ON inventory_master_merge_log;
CREATE POLICY inventory_read ON inventory_master_merge_log
  FOR SELECT TO authenticated USING (true);

CREATE OR REPLACE FUNCTION inventory_merge_master_variants(
  p_source_variant_id uuid,
  p_target_variant_id uuid,
  p_actor             uuid DEFAULT NULL,
  p_reason            text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_src              inventory_master_variants;
  v_tgt              inventory_master_variants;
  v_src_material     text;
  v_src_construction text;
  v_tgt_material     text;
  v_tgt_construction text;
  v_mappings         integer := 0;
  v_variants         integer := 0;
  v_reservations     integer := 0;
BEGIN
  IF p_source_variant_id IS NULL OR p_target_variant_id IS NULL THEN
    RAISE EXCEPTION 'Choose both a source and a target Master SKU.';
  END IF;
  IF p_source_variant_id = p_target_variant_id THEN
    RAISE EXCEPTION 'Source and target Master SKU must be different.';
  END IF;

  SELECT * INTO v_src FROM inventory_master_variants WHERE id = p_source_variant_id FOR UPDATE;
  IF v_src.id IS NULL THEN RAISE EXCEPTION 'Source Master SKU not found.'; END IF;
  SELECT * INTO v_tgt FROM inventory_master_variants WHERE id = p_target_variant_id FOR UPDATE;
  IF v_tgt.id IS NULL THEN RAISE EXCEPTION 'Target Master SKU not found.'; END IF;

  IF v_src.merged_into_id IS NOT NULL THEN
    RAISE EXCEPTION 'Master SKU % is already merged into another Master SKU.', v_src.master_sku;
  END IF;
  IF v_tgt.merged_into_id IS NOT NULL THEN
    RAISE EXCEPTION 'Target Master SKU % is itself merged; choose the surviving Master SKU.', v_tgt.master_sku;
  END IF;
  IF NOT v_src.active OR NOT v_tgt.active THEN
    RAISE EXCEPTION 'Both Master SKUs must be active to merge.';
  END IF;

  IF lower(btrim(v_src.size_label)) <> lower(btrim(v_tgt.size_label))
     OR lower(btrim(coalesce(v_src.size_unit, ''))) <> lower(btrim(coalesce(v_tgt.size_unit, '')))
     OR lower(btrim(v_src.colour)) <> lower(btrim(v_tgt.colour)) THEN
    RAISE EXCEPTION 'These Master SKUs differ in size or colour. Merging them would mix non-interchangeable physical stock.';
  END IF;

  SELECT material, construction INTO v_src_material, v_src_construction
  FROM inventory_master_products WHERE id = v_src.master_product_id;
  SELECT material, construction INTO v_tgt_material, v_tgt_construction
  FROM inventory_master_products WHERE id = v_tgt.master_product_id;

  IF lower(btrim(coalesce(v_src_material, ''))) <> lower(btrim(coalesce(v_tgt_material, '')))
     OR lower(btrim(coalesce(v_src_construction, ''))) <> lower(btrim(coalesce(v_tgt_construction, ''))) THEN
    RAISE EXCEPTION 'The master products differ in material or construction. These are different physical products and cannot be merged.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM inventory_product_variants s
    JOIN inventory_product_variants t
      ON t.product_id = s.product_id
     AND t.size_label = s.size_label
     AND t.colour = s.colour
    WHERE s.master_variant_id = p_source_variant_id
      AND t.master_variant_id = p_target_variant_id
  ) THEN
    RAISE EXCEPTION 'Both Master SKUs already have a variant in the same product/size/colour. Resolve that duplicate variant first.';
  END IF;

  INSERT INTO inventory_store_sku_map_history
    (map_id, company_id, store_id, store_sku, old_master_variant_id, new_master_variant_id, action, reason, changed_by_employee_id)
  SELECT m.id, m.company_id, m.store_id, m.store_sku, p_source_variant_id, p_target_variant_id,
         'MERGED', p_reason, p_actor
  FROM inventory_store_sku_map m
  WHERE m.master_variant_id = p_source_variant_id;

  WITH moved AS (
    UPDATE inventory_store_sku_map
    SET master_variant_id = p_target_variant_id, updated_at = now()
    WHERE master_variant_id = p_source_variant_id
    RETURNING 1
  )
  SELECT count(*) INTO v_mappings FROM moved;

  WITH moved AS (
    UPDATE inventory_product_variants
    SET master_variant_id = p_target_variant_id
    WHERE master_variant_id = p_source_variant_id
    RETURNING 1
  )
  SELECT count(*) INTO v_variants FROM moved;

  WITH moved AS (
    UPDATE inventory_reservations
    SET master_variant_id = p_target_variant_id
    WHERE master_variant_id = p_source_variant_id
    RETURNING 1
  )
  SELECT count(*) INTO v_reservations FROM moved;

  UPDATE inventory_master_variants
  SET active = false,
      merged_into_id = p_target_variant_id,
      updated_at = now()
  WHERE id = p_source_variant_id;

  INSERT INTO inventory_master_merge_log
    (source_variant_id, target_variant_id, source_master_sku, target_master_sku,
     mappings_moved, variants_moved, reservations_moved, reason, merged_by_employee_id)
  VALUES
    (p_source_variant_id, p_target_variant_id, v_src.master_sku, v_tgt.master_sku,
     v_mappings, v_variants, v_reservations, p_reason, p_actor);

  RETURN jsonb_build_object(
    'source_master_sku', v_src.master_sku,
    'target_master_sku', v_tgt.master_sku,
    'mappings_moved', v_mappings,
    'variants_moved', v_variants,
    'reservations_moved', v_reservations
  );
END;
$$;

COMMENT ON FUNCTION inventory_merge_master_variants(uuid, uuid, uuid, text) IS
  '2026-11-20c: atomically merges a duplicate Master SKU into the surviving one. '
  'Moves store mappings (with history), variant links and reservations, marks the '
  'source inactive with merged_into_id, and writes inventory_master_merge_log. '
  'Refuses size/colour/material/construction mismatches.';

-- =============================================================================
-- SECTION 36 — MASTER SKU PHOTOS (2026-11-20d)
-- =============================================================================
-- Folded from db/2026-11-20d-inventory-master-photos.sql. The Master SKU's own
-- photo album — reference photos of the physical variant, independent of any
-- stock entry. Files live in the private `inventory-photos` bucket and are only
-- served through the app's authenticated proxy; old photos are never
-- overwritten (a replacement deactivates the old row via replaced_photo_id).

CREATE TABLE IF NOT EXISTS inventory_master_variant_photos (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_variant_id       uuid NOT NULL REFERENCES inventory_master_variants(id) ON DELETE CASCADE,
  image_path              text NOT NULL,
  image_type              text NOT NULL DEFAULT 'PRODUCT_MAIN'
                            CHECK (image_type IN (
                              'PRODUCT_MAIN', 'DESIGN_DETAIL', 'COLOUR_REFERENCE',
                              'SIZE_MEASUREMENT', 'QUALITY_CHECK', 'PACKAGING')),
  file_name               text,
  mime_type               text CHECK (mime_type IS NULL OR mime_type IN ('image/jpeg', 'image/jpg', 'image/png', 'image/webp')),
  size_bytes              bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  is_active               boolean NOT NULL DEFAULT true,
  replaced_photo_id       uuid REFERENCES inventory_master_variant_photos(id) ON DELETE SET NULL,
  update_reason           text,
  uploaded_by_employee_id uuid REFERENCES employees(id),
  uploaded_at             timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_inventory_master_variant_photos_variant
  ON inventory_master_variant_photos(master_variant_id, uploaded_at DESC);
CREATE INDEX IF NOT EXISTS idx_inventory_master_variant_photos_active
  ON inventory_master_variant_photos(master_variant_id, is_active);

ALTER TABLE inventory_master_variant_photos ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS inventory_read ON inventory_master_variant_photos;
CREATE POLICY inventory_read ON inventory_master_variant_photos
  FOR SELECT TO authenticated USING (true);

-- =============================================================================
-- SECTION 37 — EMPLOYEE INTELLIGENCE (2026-12-09a)
-- =============================================================================
-- Folded from db/2026-12-09a-employee-intelligence.sql. Report confirmation,
-- verified quality events, KPI policy, task assignment history, scheduler
-- health and the employee leaving date. Additive only; the activity engine
-- (employee_activity_events) remains the single activity store.

ALTER TABLE employees ADD COLUMN IF NOT EXISTS date_of_leaving date;

CREATE TABLE IF NOT EXISTS employee_daily_report_submissions (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id               uuid NOT NULL REFERENCES companies(id),
  employee_id              uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  report_date              date NOT NULL,
  status                   text NOT NULL DEFAULT 'draft'
                             CHECK (status IN ('draft', 'submitted', 'approved', 'returned')),
  employee_remarks         text,
  submitted_at             timestamptz,
  reviewed_by_employee_id  uuid REFERENCES employees(id),
  reviewed_at              timestamptz,
  review_note              text,
  version                  int NOT NULL DEFAULT 1,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (employee_id, report_date)
);
CREATE INDEX IF NOT EXISTS idx_daily_submissions_company_date
  ON employee_daily_report_submissions(company_id, report_date DESC, status);
CREATE INDEX IF NOT EXISTS idx_daily_submissions_employee_date
  ON employee_daily_report_submissions(employee_id, report_date DESC);
ALTER TABLE employee_daily_report_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_daily_report_submissions FORCE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS employee_daily_report_review_events (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id      uuid NOT NULL REFERENCES employee_daily_report_submissions(id) ON DELETE CASCADE,
  action             text NOT NULL CHECK (action IN ('submit', 'approve', 'return', 'resubmit')),
  actor_employee_id  uuid REFERENCES employees(id),
  note               text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_daily_review_submission
  ON employee_daily_report_review_events(submission_id, created_at);
ALTER TABLE employee_daily_report_review_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_daily_report_review_events FORCE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS employee_quality_events (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id               uuid NOT NULL REFERENCES companies(id),
  employee_id              uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  event_date               date NOT NULL,
  kind                     text NOT NULL CHECK (kind IN
                             ('confirmed_error', 'correction', 'duplicate', 'reopened', 'dispatch_error')),
  source_table             text,
  source_id                text,
  note                     text,
  verified_by_employee_id  uuid NOT NULL REFERENCES employees(id),
  verified_at              timestamptz NOT NULL DEFAULT now(),
  created_at               timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_quality_source
  ON employee_quality_events(company_id, source_table, source_id, kind)
  WHERE source_table IS NOT NULL AND source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_quality_employee_date
  ON employee_quality_events(employee_id, event_date DESC);
CREATE INDEX IF NOT EXISTS idx_quality_company_date
  ON employee_quality_events(company_id, event_date DESC, kind);
ALTER TABLE employee_quality_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_quality_events FORCE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS employee_kpi_policies (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  department_id  uuid REFERENCES departments(id),
  weights        jsonb NOT NULL DEFAULT
                   '{"output":25,"quality":30,"timeliness":20,"attendance":15,"compliance":10}'::jsonb,
  min_samples    int NOT NULL DEFAULT 5 CHECK (min_samples >= 1),
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(weights) = 'object')
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_kpi_policy_scope
  ON employee_kpi_policies(company_id, COALESCE(department_id, '00000000-0000-0000-0000-000000000000'::uuid));
ALTER TABLE employee_kpi_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_kpi_policies FORCE ROW LEVEL SECURITY;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS original_assignee_employee_id uuid REFERENCES employees(id);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS completed_by_employee_id uuid REFERENCES employees(id);

CREATE TABLE IF NOT EXISTS task_assignment_history (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id                 uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_employee_id        uuid REFERENCES employees(id),
  to_employee_id          uuid REFERENCES employees(id),
  changed_by_employee_id  uuid REFERENCES employees(id),
  changed_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_task_assignment_history_task
  ON task_assignment_history(task_id, changed_at DESC);
ALTER TABLE task_assignment_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_assignment_history FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION set_task_original_assignee()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.original_assignee_employee_id IS NULL THEN
    NEW.original_assignee_employee_id := NEW.assigned_to_employee_id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_tasks_original_assignee ON tasks;
CREATE TRIGGER trg_tasks_original_assignee
  BEFORE INSERT ON tasks FOR EACH ROW EXECUTE FUNCTION set_task_original_assignee();

CREATE OR REPLACE FUNCTION log_task_assignment_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.assigned_to_employee_id IS DISTINCT FROM OLD.assigned_to_employee_id THEN
    INSERT INTO task_assignment_history (task_id, from_employee_id, to_employee_id, changed_by_employee_id)
    VALUES (NEW.id, OLD.assigned_to_employee_id, NEW.assigned_to_employee_id,
            NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid);
  END IF;
  IF NEW.status = 'Done' AND NEW.completed_by_employee_id IS NULL THEN
    NEW.completed_by_employee_id := NEW.assigned_to_employee_id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_tasks_assignment_history ON tasks;
CREATE TRIGGER trg_tasks_assignment_history
  BEFORE UPDATE OF assigned_to_employee_id, status ON tasks
  FOR EACH ROW EXECUTE FUNCTION log_task_assignment_change();

CREATE TABLE IF NOT EXISTS scheduler_job_runs (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_name       text NOT NULL,
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  status         text NOT NULL DEFAULT 'running'
                   CHECK (status IN ('running', 'success', 'failed', 'partial')),
  processed      int NOT NULL DEFAULT 0,
  failed         int NOT NULL DEFAULT 0,
  detail         jsonb,
  error_message  text
);
CREATE INDEX IF NOT EXISTS idx_scheduler_job_runs_name
  ON scheduler_job_runs(job_name, started_at DESC);
ALTER TABLE scheduler_job_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduler_job_runs FORCE ROW LEVEL SECURITY;


-- =============================================================================
-- 2026-12-11 — META ADS (manual entry) — folded from db/2026-12-11a-meta-ads-manual.sql
-- =============================================================================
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
INSERT INTO capabilities (code, description) VALUES
  ('meta_ads_view',   'See the Meta Ads tabs inside Store Ad Spend: campaigns, spend, attribution, budgets and reports'),
  ('meta_ads_entry',  'Create campaigns/ad sets/ads and enter daily Meta ad spend'),
  ('meta_ads_review', 'Review submitted Meta ad spend entries (manager stage)'),
  ('meta_ads_approve','Verify and finally approve Meta ad spend, and edit budgets/settings')
ON CONFLICT (code) DO NOTHING;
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


-- ===== 2026-12-17 Unified Work Tracer (folded from db/2026-12-17-unified-work-tracer.sql) =====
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


-- ===== 2026-12-17b Employee Notifications (folded from db/2026-12-17b-employee-notifications.sql) =====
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
  company_id                    uuid NOT NULL PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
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
