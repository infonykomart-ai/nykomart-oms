// 2026-12-12 — store-wise ROAS / CPA for Meta Ads: "ORDERS KO SPEND SE JODKAR
// ROAS AUR CPA DIKHAO, HAR STORE KI ASAL KAMAI KHARCH KE AGAINST".
//
// Orders carry no UTM/click marker, so a campaign-click attribution cannot
// be honest here. The join that IS available — and the one this module
// makes — is STORE + EFFECTIVE DATE: an order belongs to the store it sits
// on and to the day of `po_date ?? order_date` (the same rule the Daily
// Order Sheet and the Monthly Roll-up use, so the counts can never
// disagree). Revenue is that store's orders inside the same period the
// Meta spend covers; the spend side is APPROVED entries only, like every
// other official Meta total. Company-wide campaigns (store_id null) have
// no store to join against, so they appear as their own row with no
// orders — never silently spread over stores.
import { basePoKey } from "./daily-sheet-stats";
import { round2 } from "@/lib/meta-ads/spend-rules";

export type MetaStoreRoasOrderRow = {
  id: string;
  ref_no: string | null;
  store_id: string;
  order_date: string | null;
  po_date: string | null;
  order_value_usd: number | null;
};

export type MetaStoreRoasRow = {
  /** null = company-wide (no store) */
  storeId: string | null;
  storeName: string;
  /** Distinct base POs — a multi-part PO (1/2, 2/2) counts once, the
   *  Daily Order Sheet's rule. */
  orders: number;
  revenueUsd: number;
  /** null when no USD→INR rate was supplied — never a fake ₹0. */
  revenueInr: number | null;
  /** APPROVED Meta entries' total cost (spend + tax), same rule as totals. */
  approvedSpendInr: number;
  /** revenueInr ÷ approvedSpendInr; null when either side is missing. */
  roas: number | null;
  /** approvedSpendInr ÷ orders; null with no spend or no orders. */
  cpa: number | null;
};

export function buildStoreRoas(args: {
  orders: MetaStoreRoasOrderRow[];
  /** Approved Meta cost per store (total_expense_inr sums); key null =
   *  company-wide spend. */
  approvedSpendByStore: Map<string | null, number>;
  storeName: Map<string, string>;
  from: string;
  to: string;
  /** Live 1-USD-in-INR rate, or null when unavailable. */
  usdToInr: number | null;
}): MetaStoreRoasRow[] {
  const { orders, approvedSpendByStore, storeName, from, to, usdToInr } = args;

  type Bucket = { poKeys: Set<string>; revenueUsd: number };
  const byStore = new Map<string, Bucket>();
  for (const o of orders) {
    // Effective-date rule, identical to daily-sheet-stats: PO date wins,
    // blank falls back to the order date. The fetch widens to either date
    // in range; this filter keeps exactly the orders whose effective
    // date is inside the period — never double-counted.
    const effDate = o.po_date ?? o.order_date;
    if (!effDate || effDate < from || effDate > to) continue;
    let b = byStore.get(o.store_id);
    if (!b) {
      b = { poKeys: new Set<string>(), revenueUsd: 0 };
      byStore.set(o.store_id, b);
    }
    b.poKeys.add(basePoKey(o.ref_no, o.id));
    b.revenueUsd += Number(o.order_value_usd ?? 0);
  }

  const storeIds = new Set<string | null>([...byStore.keys(), ...approvedSpendByStore.keys()]);
  const rows: MetaStoreRoasRow[] = Array.from(storeIds).map((storeId) => {
    const b = storeId ? byStore.get(storeId) : undefined;
    const orderCount = b?.poKeys.size ?? 0;
    const revenueUsd = round2(b?.revenueUsd ?? 0);
    const revenueInr = usdToInr != null && Number.isFinite(usdToInr) && usdToInr > 0 ? round2(revenueUsd * usdToInr) : null;
    const approvedSpendInr = round2(approvedSpendByStore.get(storeId) ?? 0);
    return {
      storeId,
      storeName: storeId ? storeName.get(storeId) ?? "—" : "Company-wide (no store)",
      orders: orderCount,
      revenueUsd,
      revenueInr,
      approvedSpendInr,
      roas: revenueInr != null && approvedSpendInr > 0 ? round2(revenueInr / approvedSpendInr) : null,
      cpa: approvedSpendInr > 0 && orderCount > 0 ? round2(approvedSpendInr / orderCount) : null,
    };
  });

  // Biggest revenue first; the company-wide row always last — it has no
  // store revenue of its own and must not top the table on spend alone.
  rows.sort((a, b) => {
    if (a.storeId === null) return 1;
    if (b.storeId === null) return -1;
    return b.revenueUsd - a.revenueUsd || a.storeName.localeCompare(b.storeName);
  });
  return rows;
}
