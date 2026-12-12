// 2026-12-12 — per-store ROAS/CPA math: OMS orders joined to APPROVED Meta
// spend by store + effective date (po_date ?? order_date), the Daily Order
// Sheet's rule. Fixture numbers are distinct per store so a wrong join
// cannot hide behind a coincident sum:
//
//   store-mine    PO-M1 $100 (order in period) + PO-M2-1/2 $50 + PO-M2-2/2 $50
//                 → 2 orders, $200 revenue → ₹20,000 @100; approved ₹1,000
//                 → ROAS 20×, CPA ₹500
//   store-theirs  PO-T1 $30 → ₹3,000; approved ₹3,000 → ROAS 1×, CPA ₹3,000
//   company-wide  no store orders; approved ₹7,000 sits in its own row
//
// PO-M9 has an in-period order_date but an out-of-period po_date — the
// effective-date rule must drop it. PO-M2's parts count as ONE order.
import assert from "node:assert/strict";
import test from "node:test";
import { buildStoreRoas, type MetaStoreRoasOrderRow } from "./meta-store-roas";

const FROM = "2026-12-01";
const TO = "2026-12-31";
const STORE_NAME = new Map([
  ["store-mine", "My Store"],
  ["store-theirs", "Other Store"],
]);

function order(partial: Partial<MetaStoreRoasOrderRow> & { id: string }): MetaStoreRoasOrderRow {
  return {
    ref_no: null,
    store_id: "store-mine",
    order_date: "2026-12-05",
    po_date: null,
    order_value_usd: 0,
    ...partial,
  };
}

const ORDERS: MetaStoreRoasOrderRow[] = [
  order({ id: "o1", ref_no: "PO-M1", order_value_usd: 100 }),
  order({ id: "o2", ref_no: "PO-M2-1/2", po_date: "2026-12-06", order_value_usd: 50 }),
  order({ id: "o3", ref_no: "PO-M2-2/2", po_date: "2026-12-06", order_value_usd: 50 }),
  order({ id: "o4", ref_no: "PO-M9", order_date: "2026-12-05", po_date: "2026-11-30", order_value_usd: 999 }),
  order({ id: "o5", ref_no: "PO-T1", store_id: "store-theirs", order_value_usd: 30 }),
];

const SPEND = new Map<string | null, number>([
  ["store-mine", 1000],
  ["store-theirs", 3000],
  [null, 7000],
]);

test("orders join spend per store: multi-part PO counts once, ROAS/CPA per store", () => {
  const rows = buildStoreRoas({
    orders: ORDERS,
    approvedSpendByStore: SPEND,
    storeName: STORE_NAME,
    from: FROM,
    to: TO,
    usdToInr: 100,
  });
  const byStore = new Map(rows.map((r) => [r.storeId, r]));

  const mine = byStore.get("store-mine");
  assert.equal(mine?.orders, 2); // PO-M1 + PO-M2 (parts merged), PO-M9 dropped
  assert.equal(mine?.revenueUsd, 200);
  assert.equal(mine?.revenueInr, 20000);
  assert.equal(mine?.approvedSpendInr, 1000);
  assert.equal(mine?.roas, 20);
  assert.equal(mine?.cpa, 500);

  const theirs = byStore.get("store-theirs");
  assert.equal(theirs?.orders, 1);
  assert.equal(theirs?.revenueInr, 3000);
  assert.equal(theirs?.roas, 1);
  assert.equal(theirs?.cpa, 3000);

  // Company-wide spend keeps its own row, last, with no store revenue.
  const wide = byStore.get(null);
  assert.equal(wide?.storeName, "Company-wide (no store)");
  assert.equal(wide?.orders, 0);
  assert.equal(wide?.revenueInr, 0);
  assert.equal(wide?.approvedSpendInr, 7000);
  assert.equal(wide?.roas, 0);
  assert.equal(wide?.cpa, null);
  assert.equal(rows[rows.length - 1]?.storeId, null);
});

test("without a USD→INR rate, revenue and ROAS stay blank but CPA still computes", () => {
  const rows = buildStoreRoas({
    orders: ORDERS,
    approvedSpendByStore: SPEND,
    storeName: STORE_NAME,
    from: FROM,
    to: TO,
    usdToInr: null,
  });
  const mine = rows.find((r) => r.storeId === "store-mine");
  assert.equal(mine?.revenueInr, null);
  assert.equal(mine?.roas, null);
  assert.equal(mine?.cpa, 500);
});

test("no orders and no spend is an empty table, not fake zeros", () => {
  assert.deepEqual(
    buildStoreRoas({
      orders: [],
      approvedSpendByStore: new Map(),
      storeName: STORE_NAME,
      from: FROM,
      to: TO,
      usdToInr: 100,
    }),
    [],
  );
});
