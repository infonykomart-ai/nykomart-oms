import { formatISTShort } from "@/lib/format-ist";
import type { OrderStatusSummary } from "@/lib/orders/order-status-summary";

// 2026-12-24 — shared row shape for the Orders hub export (CSV/Excel/Word/
// share). Built on the server for "export all matching" and in the table for
// the on-screen preview, so both always carry the same columns.
export type OrdersExportRow = {
  ref_no: string;
  order_date: string;
  entered: string;
  status: string;
  buyer_name_address: string | null;
  contact_no: string | null;
  item_category_name: string;
  size_label: string | null;
  qty: number;
  order_value_original: number;
  order_currency: string;
  dispatch_date: string | null;
  estimated_dispatch_date: string | null;
  purchased_from: string;
  pb_entry: string;
  delivered: string;
  tracking_no: string;
  freight: string;
};

export type OrdersExportSource = {
  id: string;
  ref_no: string;
  order_date: string;
  entry_timestamp: string;
  status: string;
  buyer_name_address: string | null;
  contact_no: string | null;
  item_category_id: string | null;
  size_label: string | null;
  qty: number;
  order_value_original: number;
  order_currency: string;
  dispatch_date: string | null;
  estimated_dispatch_date: string | null;
};

export function buildOrdersExportRow(
  o: OrdersExportSource,
  categoryName: Map<string, string>,
  status?: OrderStatusSummary
): OrdersExportRow {
  const purchasedFrom = !status?.purchasedFromName
    ? ""
    : status.purchasedFromIsPlanned
      ? `${status.purchasedFromName} (planned)`
      : status.purchasedFromName;
  return {
    ref_no: o.ref_no,
    order_date: o.order_date,
    entered: formatISTShort(o.entry_timestamp),
    status: o.status,
    buyer_name_address: o.buyer_name_address,
    contact_no: o.contact_no,
    item_category_name: o.item_category_id ? categoryName.get(o.item_category_id) ?? "" : "",
    size_label: o.size_label,
    qty: o.qty,
    order_value_original: o.order_value_original,
    order_currency: o.order_currency,
    dispatch_date: o.dispatch_date,
    estimated_dispatch_date: o.estimated_dispatch_date,
    purchased_from: purchasedFrom,
    pb_entry: status && status.purchaseBillCount > 0 ? status.purchaseBillLabel ?? "Yes" : "No PB yet",
    delivered: status?.deliveredStatus ?? "Unknown",
    tracking_no: status?.trackingNo ? (status.courierName ? `${status.trackingNo} (${status.courierName})` : status.trackingNo) : "",
    freight: status && status.freightAmt != null ? `${status.freightAmt.toFixed(2)}${status.freightCurrency ? ` ${status.freightCurrency}` : ""}` : "",
  };
}

// Same natural PO/RF/RG sort the Orders page uses (PO-A100 after PO-A20).
export function refNoSortKey(ref: string | null): [string, number, number, number] {
  if (!ref) return ["", 0, 0, 0];
  const m = ref.match(/^([A-Za-z]+)-?(\d+)(?:-(\d+)\/(\d+))?/);
  if (!m) return [ref, 0, 0, 0];
  const [, prefix, num, part, total] = m;
  return [prefix, Number(num), part ? Number(part) : 0, total ? Number(total) : 0];
}
