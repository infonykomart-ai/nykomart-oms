// 2026-12-03 — the tables that are deliberately NOT in src/types/database.ts.
//
// The inventory module was built to read its own tables through the untyped
// service-role client (`createServiceRoleClientUnchecked()` in
// src/lib/inventory/*), so those tables have no generated Database entry.
//
// Why this list exists: the CI `schema-check` job compares the generated
// types with the committed ones in BOTH directions, and "table exists in the
// schema but not in src/types/database.ts" was therefore a permanent failure
// on main (the same 27 tables every run), which hid a real drift behind a
// known one. It is a declared gap, not drift: any OTHER table, and any
// missing column on a typed table, still fails.
//
// Add a table here only when its module really reads through the unchecked
// client — never to silence a missing generated type.
export const UNTYPED_TABLES = new Set([
  "inventory_category_settings",
  "inventory_products",
  "inventory_product_variants",
  "inventory_warehouses",
  "inventory_balances",
  "inventory_ledger",
  "inventory_reservations",
  "inventory_processing_jobs",
  "inventory_processing_movements",
  "inventory_manufacturing_jobs",
  "inventory_challans",
  "inventory_challan_lines",
  "inventory_adjustments",
  "inventory_audit_logs",
  "inventory_idempotency",
  "inventory_purchase_requirements",
  "inventory_master_products",
  "inventory_store_sku_map",
  "inventory_store_sku_map_history",
  "inventory_stock_entries",
  "inventory_entry_photos",
  "inventory_photo_audit",
  "inventory_stock_corrections",
  "inventory_order_matches",
  "inventory_reviews",
  "return_settlements",
  "inventory_master_merge_log",
]);
