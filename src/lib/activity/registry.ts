// 2026-12-02 — table → module mapping for the activity engine (Phase 2).
//
// The engine observes service-role writes at the Supabase client boundary
// (src/lib/supabase/server.ts), so the only thing it knows for certain is
// WHICH TABLE changed and HOW. This file turns that into a module + entity
// type, which is what the employee/admin activity screens group by.
//
// An explicit ALLOWLIST on purpose: an unlisted table produces no event.
// That keeps internal/plumbing tables (audit_log, entry_errors, queue rows,
// sync logs, per-day timer breakdowns) out of the log, so "activity" stays
// business work instead of bookkeeping noise. Adding a new table to a module
// is a one-line change here.
//
// Prefix order matters: the longest/most specific prefix must come first
// (order_shipments before order_*, bill_pass_register_payments before
// bill_pass_register, b2b_* before anything shorter).

export type ActivityModule =
  | "orders"
  | "documents"
  | "bill_payment"
  | "inventory"
  | "stock"
  | "shipping"
  | "returns"
  | "parties"
  | "accounting"
  | "accounts"
  | "ad_spend"
  | "invoices"
  | "hr"
  | "hr_documents"
  | "b2b"
  | "marketplace"
  | "admin"
  | "profile";

type TableRule = { prefix: string; module: ActivityModule };

const RULES: TableRule[] = [
  // --- HR core (Phase 3/4/5 depend on these being complete) ---------------
  { prefix: "task_daily_time_log", module: "hr" },
  { prefix: "tasks", module: "hr" },
  { prefix: "daily_work_logs", module: "hr" },
  { prefix: "work_plan_templates", module: "hr" },
  { prefix: "attendance", module: "hr" },
  { prefix: "biometric_", module: "hr" },
  { prefix: "leave_", module: "hr" },
  { prefix: "holidays", module: "hr" },
  { prefix: "employee_salary", module: "hr" },
  { prefix: "employee_advances", module: "hr" },
  { prefix: "salary_payments", module: "hr" },
  { prefix: "employee_settlement", module: "hr" },
  { prefix: "employee_documents", module: "hr" },
  { prefix: "employee_onboarding_progress", module: "hr" },
  { prefix: "onboarding_checklist_items", module: "hr" },

  // --- HR documents -------------------------------------------------------
  { prefix: "hr_letters", module: "hr_documents" },
  { prefix: "agreement_", module: "hr_documents" },

  // --- Orders -------------------------------------------------------------
  { prefix: "order_refunds", module: "returns" },
  { prefix: "order_shipments", module: "shipping" },
  { prefix: "order_packages", module: "shipping" },
  { prefix: "order_vendor_assignments", module: "orders" },
  { prefix: "order_whatsapp_messages", module: "orders" },
  { prefix: "order_", module: "orders" },
  { prefix: "orders", module: "orders" },
  { prefix: "sales_invoices", module: "invoices" },
  { prefix: "dispatch_invoices", module: "invoices" },
  { prefix: "skus", module: "orders" },
  { prefix: "sizes", module: "orders" },
  { prefix: "item_categories", module: "orders" },

  // --- Documents (purchase / freight / duty / notes / vouchers) -----------
  { prefix: "bill_pass_register_payments", module: "bill_payment" },
  { prefix: "bill_pass_register_adjustments", module: "bill_payment" },
  { prefix: "bill_pass_register", module: "bill_payment" },
  { prefix: "purchase_bills", module: "documents" },
  { prefix: "credit_notes", module: "documents" },
  { prefix: "debit_notes", module: "documents" },
  { prefix: "journal_vouchers", module: "documents" },
  { prefix: "internal_invoices", module: "documents" },
  { prefix: "received_chalan", module: "documents" },
  { prefix: "washing_entries", module: "documents" },
  { prefix: "freight_bills", module: "documents" },
  { prefix: "duty_tax_bills", module: "documents" },
  { prefix: "freight_bill_awb_assignments", module: "documents" },
  { prefix: "duty_bill_awb_assignments", module: "documents" },
  { prefix: "shipment_handover_chalan", module: "documents" },

  // --- Inventory / stock --------------------------------------------------
  { prefix: "inventory_", module: "inventory" },
  { prefix: "finished_stock", module: "inventory" },
  { prefix: "stock_in", module: "stock" },
  { prefix: "stock_out", module: "stock" },
  { prefix: "stock_items", module: "stock" },
  { prefix: "material_out_chalans", module: "stock" },

  // --- Shipping / courier -------------------------------------------------
  { prefix: "courier_pickup_request", module: "shipping" },
  { prefix: "courier_rate_cards", module: "shipping" },
  { prefix: "courier_shipments", module: "shipping" },
  { prefix: "courier_shipper_profiles", module: "shipping" },
  { prefix: "courier_credentials", module: "shipping" },
  { prefix: "shipglobal_", module: "shipping" },
  { prefix: "shipping_bills", module: "shipping" },
  { prefix: "freight_cost_estimates", module: "shipping" },
  { prefix: "shipment_charge_lines", module: "shipping" },

  // --- Returns ------------------------------------------------------------
  { prefix: "return_requests", module: "returns" },
  { prefix: "refunds", module: "returns" },

  // --- Parties / payments -------------------------------------------------
  { prefix: "parties", module: "parties" },
  { prefix: "party_wallet_txns", module: "parties" },

  // --- Accounting / expenses ---------------------------------------------
  { prefix: "expense_voucher", module: "accounts" },
  { prefix: "expense_categories", module: "accounts" },
  { prefix: "petty_cash_", module: "accounts" },
  { prefix: "employee_expense_claims", module: "accounts" },
  { prefix: "fin_", module: "accounting" },
  { prefix: "internal_expenses", module: "accounts" },
  { prefix: "recurring_card_debits", module: "accounts" },
  { prefix: "bank_recon_", module: "accounting" },
  { prefix: "bank_statement_", module: "accounting" },
  { prefix: "portal_payment_reconciliation", module: "accounting" },

  // --- Ad spend / marketplace tooling ------------------------------------
  { prefix: "store_ad_", module: "ad_spend" },
  { prefix: "etsy_", module: "marketplace" },
  { prefix: "ebay_", module: "marketplace" },
  { prefix: "amazon_transactions", module: "marketplace" },
  { prefix: "marketplace_", module: "marketplace" },
  { prefix: "csb_filings", module: "marketplace" },
  { prefix: "customs_", module: "marketplace" },

  // --- B2B ----------------------------------------------------------------
  { prefix: "b2b_", module: "b2b" },

  // --- Admin / setup (worth knowing, not "work output") -------------------
  { prefix: "employees", module: "admin" },
  { prefix: "roles", module: "admin" },
  { prefix: "employee_company_access", module: "admin" },
  { prefix: "employee_store_access", module: "admin" },
  { prefix: "departments", module: "admin" },
  { prefix: "companies", module: "admin" },
  { prefix: "company_profiles", module: "admin" },
  { prefix: "company_measurement_settings", module: "admin" },
  { prefix: "stores", module: "admin" },
  { prefix: "currencies", module: "admin" },
  { prefix: "exchange_rates", module: "admin" },
  { prefix: "fx_rate_cache", module: "admin" },
  { prefix: "automation_rules", module: "admin" },
  { prefix: "help_articles", module: "admin" },
  { prefix: "companion_character_image", module: "admin" },
  { prefix: "company_whatsapp_settings", module: "admin" },
];

/**
 * Tables that must never produce an activity event. They are either logs of
 * other events (double-counting), per-second timers already represented by
 * their parent row, sync bookkeeping, or the activity tables themselves
 * (which would recurse). Checked before RULES so a broad prefix like
 * "employee_" or "attendance" cannot pull them in.
 */
const NEVER_TRACK: string[] = [
  "audit_log",
  "entry_errors",
  "schema_migrations",
  "sequence_counters",
  "employee_activity_events",
  "activity_event_queue",
  "task_daily_time_log",
  "employee_store_access_log",
  "leave_request_events",
  "expense_voucher_events",
  "agreement_sharing_logs",
  "agreement_history",
  "courier_webhook_log",
  "marketplace_sync_log",
  "marketplace_credentials",
  "customs_rate_sync_log",
  "automation_rule_logs",
  "biometric_punch_events",
  "biometric_employee_map",
  "companion_events",
  "direct_messages",
  "conversation_messages",
  "order_shipment_ndr_attempts",
];

/** Module for a physical table, or null when the table is not business work. */
export function moduleForTable(table: string): ActivityModule | null {
  const name = table.trim().toLowerCase();
  if (!name) return null;
  if (NEVER_TRACK.includes(name)) return null;
  for (const rule of RULES) {
    if (name === rule.prefix || name.startsWith(rule.prefix)) return rule.module;
  }
  return null;
}

/**
 * Module for a dashboard URL path — used by the page-view beacon, which only
 * knows the route. First segment under /dashboard wins, so every page of a
 * section lands in the same module bucket as its writes.
 */
export function moduleForPath(pathname: string): ActivityModule {
  const parts = pathname.split("/").filter(Boolean);
  const section = parts[0] === "dashboard" ? parts[1] ?? "" : parts[0] ?? "";
  switch (section) {
    case "orders":
    case "csv-upload":
      return "orders";
    case "documents":
    case "printing-register":
      return "documents";
    case "bill-payment":
    case "approvals":
    case "credit-notes-register":
    case "debit-notes-register":
      return "bill_payment";
    case "inventory":
      return "inventory";
    case "stock":
      return "stock";
    case "courier-booking":
    case "shipglobal":
    case "order-packages":
    case "courier-rates":
    case "freight-estimate":
      return "shipping";
    case "returns":
      return "returns";
    case "parties":
      return "parties";
    case "payments":
    case "statements":
    case "bank-recon":
    case "accounts":
      return "accounting";
    case "expenses":
      return "accounts";
    case "ad-spend":
      return "ad_spend";
    case "invoices":
      return "invoices";
    case "attendance":
    case "tasks":
    case "leave":
    case "salary":
    case "team":
      return "hr";
    case "hr-letters":
    case "agreements":
      return "hr_documents";
    case "b2b":
      return "b2b";
    case "etsy-seo":
    case "etsy-translations":
    case "customs-rates":
    case "exchange-rates":
      return "marketplace";
    case "admin":
    case "settings":
    case "messages":
    case "error-log":
    case "search":
    case "companion-preview":
      return "admin";
    case "profile":
      return "profile";
    default:
      return "admin";
  }
}

/** Readable module names for the activity screens. */
export const MODULE_LABELS: Record<ActivityModule, string> = {
  orders: "Orders",
  documents: "Documents",
  bill_payment: "Bill Payment",
  inventory: "Inventory",
  stock: "Stock",
  shipping: "Shipping",
  returns: "Returns & Refunds",
  parties: "Parties",
  accounting: "Accounting",
  accounts: "Office Expenses",
  ad_spend: "Store Ad Spend",
  invoices: "Sales Invoices",
  hr: "Attendance / Tasks / Leave",
  hr_documents: "HR Letters & Agreements",
  b2b: "B2B",
  marketplace: "Marketplace & Rates",
  admin: "Administration",
  profile: "Profile",
};
