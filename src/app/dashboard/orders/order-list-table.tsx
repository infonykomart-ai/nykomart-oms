"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { deleteOrder, listPoPackageIds, retryOrderStatusMessageAction } from "./actions";
import { OrderPhotoThumb } from "./order-photo-thumb";
import { OrderEditForm, type EditableOrder } from "./order-edit-form";
import { OrderHoldCancelActions } from "./order-hold-cancel-actions";
import { CustomerWhatsAppButton } from "./customer-whatsapp-button";
import { ExportBar } from "@/components/export-bar";
import type { ExportColumn } from "@/lib/export/export-table";
import { PrintArea } from "@/components/print-view";
import { A4Dialog } from "@/components/a4-dialog";
import type { OrderStatusSummary } from "@/lib/orders/order-status-summary";
import { BulkVendorAssignBar } from "./bulk-vendor-assign-bar";
import { formatISTShort } from "@/lib/format-ist";
import { splitPoNumber } from "@/lib/orders/po-number";
// 2026-12-12 — "agar koi entry galat ho jati hai to usko delete karne ka
// option bhi ho edit ka option bhi ho": the same Edit / Delete row actions the
// order page already shows, now on the Orders hub's refund lines too.
import { RefundEntryActions } from "@/app/dashboard/returns/refund-entry-actions";

/** One refund row as the Orders hub shows it (page.tsx builds these). */
export type OrderListRefund = {
  id: string;
  orderId: string;
  amount: number;
  currency: string;
  date: string;
  hasCreditNote: boolean;
  reason: string | null;
  qty: number | null;
  paymentMode: string | null;
  referenceNo: string | null;
  remarks: string | null;
  basisPercent: number | null;
  orderPortion: number;
  shipping: number;
  duty: number;
};

// company_id isn't part of EditableOrder (that type is shared with the Edit
// form, which never needs to change an order's company) but it IS selected
// by page.tsx's orders query.
//
// 2026-09-18 (round 10) — store_id added the same way, for the SAME
// "Store Name" column: it used to read companyName.get(o.company_id) —
// literally the company, identical on every row — because store_id was
// never selected on this page at all. Now it reads the order's real
// marketplace/store (Amazon Arts of Jaipur, Etsy Arts of Jaipur, etc.) via
// this field.
type OrderRow = EditableOrder & {
  company_id: string;
  store_id: string;
  /** 2026-12-12 — the shared PO number of a buyer batch (see po-number.ts). */
  ref_no_base: string | null;
  whatsapp_sent_at: string | null;
  invoice_id: string | null;
  entry_timestamp: string;
  shipment_status: string | null;
  // 2026-11-02 — selected by page.tsx and searched by the database (see its
  // `or(...)` list), but never declared here: the "Tracking" column below
  // shows the courier / Purchase-Bill tracking no. instead, which can be a
  // DIFFERENT number. A row the server found by advance/final tracking was
  // therefore filtered straight back out by the local search filter.
  advance_tracking: string | null;
  final_tracking: string | null;
};

type EtsyFeeLine = {
  date: string | null;
  type: string | null;
  title: string | null;
  info: string | null;
  amount: number;
  fees: number;
  net: number;
  currency: string | null;
};
type EtsyFeeMatch = { lines: EtsyFeeLine[]; totalFeesInr: number };

type EbayFeeLine = {
  date: string | null;
  type: string | null;
  description: string | null;
  memo: string | null;
  amount: number;
  currency: string | null;
};
type EbayFeeMatch = { lines: EbayFeeLine[]; totalFeesUsd: number };

type AmazonFeeLine = {
  date: string | null;
  type: string | null;
  productDetails: string | null;
  amazonFees: number;
  totalAmount: number;
  currency: string;
};
type AmazonFeeMatch = { lines: AmazonFeeLine[]; totalsByCurrency: { currency: string; totalFees: number }[] };

function shipmentBadgeClass(status: string): string {
  if (status === "Delivered" || status === "In Transit" || status === "Shipped") return "bg-green-100 text-green-700";
  if (status === "Returned" || status === "Cancelled") return "bg-red-100 text-red-700";
  return "bg-slate-100 text-slate-600";
}

function statusBadgeClass(status: string): string {
  if (status === "Hold") return "bg-amber-100 text-amber-700";
  if (status === "Cancelled") return "bg-red-100 text-red-700";
  return "bg-slate-100 text-slate-600";
}

const NON_LATE_STATUSES = ["Dispatched", "Delivered", "Cancelled", "Returned"];

// Persisted in the browser (per-device, not synced) so "which columns are
// hidden" survives a reload — same spirit as an Excel workbook remembering
// which columns you last hid.
const COLUMN_VISIBILITY_KEY = "oms-orders-table-hidden-columns-v1";

// Every <td>/<th> in the grid shares this so the gridlines read as one
// consistent "excel jaisa" sheet instead of a patchwork of borders.
const CELL = "border border-slate-200 px-2 py-1.5 align-top";
const HEAD_CELL =
  "border border-amber-200 bg-amber-100 px-2 py-1.5 text-left text-[11px] font-semibold uppercase tracking-wide text-amber-900 whitespace-nowrap";
const FILTER_CELL = "border border-slate-200 bg-white px-1 py-1 align-top";
const FILTER_INPUT =
  "w-full min-w-[64px] rounded border border-slate-300 px-1 py-0.5 text-[10px] font-normal normal-case text-slate-700 outline-none focus:border-amber-500";

type ColumnDef = {
  key: string;
  label: string;
  headClass?: string;
  tdClass?: string;
  filter: "text" | "select" | "none";
  filterOptions?: string[];
  filterValue: (o: OrderRow) => string;
  cell: (o: OrderRow, idx: number) => React.ReactNode;
  cellTitle?: (o: OrderRow) => string;
};

// 2026-08-26 — "isme jo ye order hai jo formate deraha hu us formate me
// dikhe to ache lage na excel jese": redone from a stack of cards into a
// real, dense <table> whose columns mirror the spreadsheet layout the user
// shared (Sn No / Store Name / Remark / Order Date / PO No / PO Date /
// Delivery Date / Order No / Status / Dispatch Date / Photo / SKU / Sizes /
// Qty / Item / Vendor / Buyer Name & Address / Contact No / Email ID /
// VAT-IOSS & Tax ID / Order Value / Address Type / Late Order). Inline edit,
// delete, Hold/Cancel/Refund, WhatsApp notify, tracking, refund history and
// the Etsy/eBay/Amazon fee-match detail all still work — tucked behind a
// per-row expand toggle so the main grid stays one line per order.
//
// 2026-08-26 (same day, round 2) — "ISKO FREEZ KARO OR JO RED MARK KIYA HAI
// SABHI ME FILTER KA OPTION DO OR EK FILTER SECTION BANAO JISME SABHI COLOM
// HO LEKIN AGAR USKO HIDE RAKHNA HO TO VO HIDE RAHE": (1) the header is now
// frozen — the table sits in its own scrollable box (`max-h-[75vh]`) with a
// `sticky top-0` <thead>, so the column headers stay visible while scrolling
// through up to 300 rows, exactly like Excel's "Freeze Panes". (2) every
// column got its own filter box in a second header row (a text box for most
// columns, a dropdown for Status/Item/Late Order) — these filter the rows
// client-side, on top of whatever the page-level search/date/status form
// above already narrowed down. (3) a "Columns" panel (checkboxes, one per
// column) lets any column be hidden — chosen columns stay hidden across
// reloads (saved to this browser's localStorage), matching "agar usko hide
// rakhna ho to vo hide rahe".
//
// Three of the reference columns don't have a matching field anywhere in
// this app's schema — "Vendor Date", "Recv. Date" and "Estimated Dispatch
// Date" were left out rather than invented. If these should actually track
// something real (e.g. the date a Purchase Bill was raised, or a separate
// ETA distinct from Dispatch Date), that needs its own field added to
// `orders` first.
// 2026-12-12 — the A4 dialog's header (the top of the order detail view) shows
// the shared base PO with the package as a small badge, like the list and the
// print sheet. The stored ref_no is unchanged.
function PoDialogTitle({ prefix, refNo, base }: { prefix: string; refNo: string; base: string | null }) {
  const po = splitPoNumber(refNo, base);
  return (
    <span className="inline-flex items-center gap-1.5">
      <span>
        {prefix}
        {po.base}
      </span>
      {po.packageLabel && (
        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
          {po.packageLabel}
        </span>
      )}
    </span>
  );
}

export function OrderListTable({
  orders,
  itemCategories,
  sizes,
  currencies,
  parties,
  stores,
  statuses,
  todayStr,
  statusByOrder,
  refundsByOrder,
  etsyFeesByOrder,
  ebayFeesByOrder,
  amazonFeesByOrder,
  initialSearch = "",
  preservedQuery = "",
  initialFilters = {},
  canManageOrders,
  canInvoice,
  whatsappIssues = {},
  canManageWhatsApp = false,
}: {
  orders: OrderRow[];
  /**
   * 2026-11-26 — an automatic Hold / Cancelled / In Production message that
   * never reached the order group, keyed by order id (see orders/page.tsx).
   * Shown as its own row above the order so the team sees it without opening
   * the admin WhatsApp page — a held order nobody was told about is the exact
   * failure the message exists to prevent.
   */
  whatsappIssues?: Record<string, { status: string; error: string }>;
  /** Only an employee_admin can retry a status message — see the settings page. */
  canManageWhatsApp?: boolean;
  itemCategories: { id: string; name: string }[];
  sizes: { id: string; label: string }[];
  currencies: { code: string; name: string }[];
  parties: { id: string; name: string }[];
  stores: { id: string; name: string }[];
  statuses: string[];
  todayStr: string;
  // Purchased-from vendor, Purchase Bill entry, delivered status, tracking
  // no. and freight/store expense — one shared lookup for all 5 (see
  // src/lib/orders/order-status-summary.ts) instead of the old separate
  // purchasesByOrder/trackingByOrder maps this replaced.
  statusByOrder: Record<string, OrderStatusSummary>;
  refundsByOrder: Record<string, OrderListRefund[]>;
  etsyFeesByOrder: Record<string, EtsyFeeMatch>;
  ebayFeesByOrder: Record<string, EbayFeeMatch>;
  amazonFeesByOrder: Record<string, AmazonFeeMatch>;
  /**
   * 2026-10-22 — "order page par bhi search karte hai to show nahi karta ...
   * filter laga kar dekhte hai to pata chalta hai ki order hai": this box
   * used to filter ONLY the rows the page had already loaded (the newest
   * 300 orders), so an older order was invisible to search while the
   * server-side Filter form found it. The box now ALSO pushes the term to
   * `?q=` (debounced) so the MATCH happens in the database, over every
   * order — `initialSearch` is that current server term, and the local
   * filter still runs on top for instant feedback while the request lands.
   */
  initialSearch?: string;
  /** Current URL query string WITHOUT `q`, so the search keeps company /
   *  status / date / late filters intact when it navigates. */
  preservedQuery?: string;
  /**
   * 2026-11-28 — "ye filter kaam nahi karte puri trh se": the column filters
   * that the DATABASE already applied, keyed by column key (the same shape the
   * boxes below hold). Without it the boxes would look empty on reload while
   * the list is still narrowed, and the first keystroke would silently drop
   * the server-side filter. See src/lib/orders/order-column-filters.ts.
   */
  initialFilters?: Record<string, string>;
  /**
   * 2026-11-23 — invoice generation lives on this page now, so an
   * invoicing-only employee can open it (see orders/page.tsx).
   * `canManageOrders` hides every order-entry control for them (the server
   * actions behind those controls still require `order_entry`);
   * `canInvoice` decides whether the Generate Invoice action is offered at
   * all, so nobody gets a button that only fails.
   */
  canManageOrders: boolean;
  canInvoice: boolean;
}) {
  const router = useRouter();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [viewingId, setViewingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [expandedFeesId, setExpandedFeesId] = useState<string | null>(null);
  const [expandedEbayFeesId, setExpandedEbayFeesId] = useState<string | null>(null);
  const [expandedAmazonFeesId, setExpandedAmazonFeesId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<Record<string, string>>({});
  // 2026-11-26 — retry of one order's undelivered status message, straight
  // from its amber banner (see orders/actions.ts retryOrderStatusMessageAction).
  const [whatsappRetry, setWhatsappRetry] = useState<{ orderId: string; error: string | null } | null>(null);
  const [whatsappRetryingId, setWhatsappRetryingId] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const [filters, setFilters] = useState<Record<string, string>>(initialFilters);
  const [globalSearch, setGlobalSearch] = useState(initialSearch);
  const [showColumnPanel, setShowColumnPanel] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => {
    if (typeof window === "undefined") return new Set();
    try {
      const raw = window.localStorage.getItem(COLUMN_VISIBILITY_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? new Set(arr) : new Set();
    } catch {
      return new Set();
    }
  });
  const categoryName = new Map(itemCategories.map((c) => [c.id, c.name]));
  const storeName = new Map(stores.map((s) => [s.id, s.name]));
  const categoryOptions = Array.from(new Set(itemCategories.map((c) => c.name))).sort();

  // Serialised forms of the column filters: the boxes the user is typing in,
  // and the ones the server already applied. The debounced effect below only
  // navigates when the two differ (same loop-guard as the search box).
  const filterEntries = Object.entries(filters)
    .filter(([, value]) => value.trim())
    .map(([key, value]) => `${key}=${value.trim()}`)
    .sort();
  const initialFilterEntries = Object.entries(initialFilters)
    .map(([key, value]) => `${key}=${value}`)
    .sort();

  function persistHidden(next: Set<string>) {
    setHiddenKeys(next);
    try {
      window.localStorage.setItem(COLUMN_VISIBILITY_KEY, JSON.stringify(Array.from(next)));
    } catch {
      // localStorage can throw in private-browsing/blocked-storage contexts —
      // the panel still works for this page view, it just won't persist.
    }
  }
  function toggleColumn(key: string) {
    const next = new Set(hiddenKeys);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    persistHidden(next);
  }

  // 2026-09-04 — reads the shared statusByOrder summary now (see
  // src/lib/orders/order-status-summary.ts) instead of re-deriving
  // purchased-from-vendor here; "(planned)" still means the same thing it
  // always did — orders.vendor_party_id with no Purchase Bill raised yet.
  function handleWhatsAppRetry(orderId: string) {
    setWhatsappRetry(null);
    setWhatsappRetryingId(orderId);
    startTransition(async () => {
      const result = await retryOrderStatusMessageAction(orderId);
      setWhatsappRetryingId(null);
      setWhatsappRetry({ orderId, error: result.error });
      if (result.success) router.refresh();
    });
  }

  function purchasedFromText(o: OrderRow): string {
    const s = statusByOrder[o.id];
    if (!s?.purchasedFromName) return "";
    return s.purchasedFromIsPlanned ? `${s.purchasedFromName} (planned)` : s.purchasedFromName;
  }

  function vatIossTax(o: OrderRow): string {
    const parts = [
      o.tax_id ? `Tax ${o.tax_id}` : "",
      o.vat_number ? `VAT ${o.vat_number}` : "",
      o.ioss_number ? `IOSS ${o.ioss_number}` : "",
      o.eori_number ? `EORI ${o.eori_number}` : "",
    ].filter(Boolean);
    return parts.length ? parts.join(" · ") : "";
  }

  function isLate(o: OrderRow): boolean {
    return !!o.dispatch_date && o.dispatch_date < todayStr && !NON_LATE_STATUSES.includes(o.status);
  }

  // 2026-09-09 — "ye pahle dikhta tha abhi nahi dikhta order ko sheet ke
  // jese bana rakha hai": the 2026-08-26 "Excel jaisa" grid redesign (see
  // this file's own header comment) tucked the Etsy/eBay/Amazon fee-match
  // detail behind the per-row expand panel, same as it did for freight
  // before 2026-09-04 promoted freight to an always-visible column. Doing
  // the same for the net marketplace-fee TOTAL here — full itemized lines
  // stay in the expand panel below, this is just the always-visible
  // headline number so it's not lost inside a dense sheet-like table
  // anymore. Only one of the three ever matches a given real order in
  // practice, but this doesn't assume that — if more than one somehow
  // matched, all are shown together (never summed, different currencies).
  function marketplaceFeeText(o: OrderRow): string {
    const parts: string[] = [];
    const etsy = etsyFeesByOrder[o.id];
    if (etsy) parts.push(`₹${etsy.totalFeesInr.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);
    const ebay = ebayFeesByOrder[o.id];
    if (ebay) parts.push(`$${ebay.totalFeesUsd.toLocaleString("en-US", { maximumFractionDigits: 2 })}`);
    const amazon = amazonFeesByOrder[o.id];
    if (amazon) {
      for (const t of amazon.totalsByCurrency) {
        parts.push(`${t.totalFees.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${t.currency}`);
      }
    }
    return parts.join(", ");
  }

  // Column definitions drive the header row, the per-column filter row, the
  // Columns show/hide panel, and every data cell — one source of truth so
  // "add/hide/filter a column" never needs touching 3 different places.
  const ALL_COLUMNS: ColumnDef[] = [
    {
      key: "sn",
      label: "Sn No.",
      filter: "none",
      tdClass: "text-slate-400",
      filterValue: () => "",
      cell: (_o, idx) => idx + 1,
    },
    {
      key: "store",
      label: "Store Name",
      filter: "text",
      tdClass: "whitespace-nowrap font-medium text-slate-700",
      // 2026-09-18 (round 10) — this used to read companyName.get(o.company_id),
      // showing the same company name on every row regardless of marketplace.
      // Now reads the order's real store/marketplace (Amazon Arts of Jaipur,
      // Etsy Arts of Jaipur, etc. — see OrderRow's store_id comment above).
      filterValue: (o) => storeName.get(o.store_id) ?? "",
      cell: (o) => storeName.get(o.store_id) ?? "—",
    },
    {
      key: "remark",
      label: "Remark",
      filter: "text",
      tdClass: "max-w-[160px] truncate",
      filterValue: (o) => o.remark ?? "",
      cellTitle: (o) => o.remark ?? "",
      cell: (o) => o.remark || "—",
    },
    {
      key: "orderDate",
      label: "Order Date",
      filter: "text",
      tdClass: "whitespace-nowrap",
      filterValue: (o) => o.order_date ?? "",
      cell: (o) => o.order_date,
    },
    {
      // 2026-10-19 — "koi bhi entry ho ... uska time and date aani chahiye":
      // the order's business dates are all date-only columns, so this is the
      // one place that shows WHEN the order was actually entered
      // (orders.entry_timestamp).
      key: "entered",
      label: "Entered",
      filter: "text",
      tdClass: "whitespace-nowrap text-[11px] text-slate-500",
      filterValue: (o) => o.entry_timestamp ?? "",
      cell: (o) => formatISTShort(o.entry_timestamp),
    },
    {
      key: "poNo",
      label: "PO No.",
      filter: "text",
      tdClass: "whitespace-nowrap font-semibold text-slate-900",
      // The filter still matches the FULL stored ref_no (and therefore the
      // base too, since it is a prefix) — only the display is split.
      filterValue: (o) => o.ref_no ?? "",
      cell: (o) => {
        const po = splitPoNumber(o.ref_no, o.ref_no_base);
        const groupKey = `${o.company_id}|${o.store_id ?? ""}|${o.ref_no_base || o.ref_no}`;
        const groupIds = packagesByBase.get(groupKey) ?? [];
        const groupCount = groupIds.length;
        const allTicked = groupCount > 1 && groupIds.every((id) => selectedIds.has(id));
        return (
          <span className="inline-flex items-center gap-1">
            <span>{po.base}</span>
            {po.packageLabel && (
              <span className="rounded bg-slate-100 px-1 py-0.5 text-[10px] font-medium text-slate-500">
                {po.packageLabel}
              </span>
            )}
            {groupCount > 1 && (
              <button
                type="button"
                onClick={() => void togglePackageGroup(groupKey, o.company_id, o.store_id ?? null, o.ref_no_base || o.ref_no)}
                title={
                  allTicked
                    ? `Untick all ${groupCount} packages of ${po.base}`
                    : `Tick all ${groupCount} packages of ${po.base}`
                }
                className="print:hidden ml-1 rounded border border-slate-300 px-1 py-0.5 text-[10px] font-medium text-slate-600 hover:bg-slate-50"
              >
                {allTicked ? "✓ all" : `all ${groupCount}`}
              </button>
            )}
          </span>
        );
      },
    },
    {
      key: "poDate",
      label: "PO Date",
      filter: "text",
      tdClass: "whitespace-nowrap",
      filterValue: (o) => o.po_date ?? "",
      cell: (o) => o.po_date || "—",
    },
    {
      key: "deliveryDate",
      label: "Delivery Date",
      filter: "text",
      tdClass: "whitespace-nowrap",
      filterValue: (o) => o.delivery_date ?? "",
      cell: (o) => o.delivery_date || "—",
    },
    {
      key: "orderNo",
      label: "Order No.",
      filter: "text",
      tdClass: "whitespace-nowrap",
      filterValue: (o) => o.marketplace_order_no ?? "",
      cell: (o) => o.marketplace_order_no || "—",
    },
    {
      key: "status",
      label: "Status",
      headClass: "bg-sky-100 text-sky-900",
      filter: "select",
      filterOptions: statuses,
      filterValue: (o) => o.status,
      cell: (o) => (
        <div className="flex flex-col items-start gap-1">
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusBadgeClass(o.status)}`}>{o.status}</span>
          {o.whatsapp_sent_at && (
            <span className="rounded-full bg-green-100 px-1.5 py-0.5 text-[10px] font-medium text-green-700">✓ WA sent</span>
          )}
          {o.invoice_id && (
            <Link
              href={`/dashboard/invoices/${o.invoice_id}`}
              // 2026-12-10 — no prefetch: this page renders up to 300 rows, and
              // every visible row link made Next render that whole invoice page
              // on the server before anyone asked for it. That speculative work
              // was a large part of the free plan's CPU limit.
              prefetch={false}
              title="Open this order's invoice"
              className="rounded-full bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 hover:bg-blue-200"
            >
              Invoiced
            </Link>
          )}
          {o.shipment_status && o.shipment_status !== "Order Placed" && (
            <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${shipmentBadgeClass(o.shipment_status)}`}>
              🚚 {o.shipment_status}
            </span>
          )}
        </div>
      ),
    },
    {
      key: "dispatchDate",
      label: "Dispatch Date",
      filter: "text",
      tdClass: "whitespace-nowrap",
      filterValue: (o) => o.dispatch_date ?? "",
      cell: (o) => o.dispatch_date || "—",
    },
    // 2026-09-21 — "order page me ek option jodna hai estimate dispatch
    // date jo whatsaap par jati hai": this is the field the 2026-08-26
    // comment above flagged as missing from the schema ("Estimated
    // Dispatch Date" was left out of the spreadsheet-mirror column list
    // because `orders` had no matching column yet). It exists now
    // (estimated_dispatch_date, editable via the row's Edit form) and
    // rides into the packing WhatsApp/Telegram/Whapi message — see
    // order-whatsapp-button.tsx's buildMessage().
    {
      key: "estimatedDispatchDate",
      label: "Estimated Dispatch Date",
      filter: "text",
      tdClass: "whitespace-nowrap",
      filterValue: (o) => o.estimated_dispatch_date ?? "",
      cell: (o) => o.estimated_dispatch_date || "—",
    },
    {
      key: "photo",
      label: "Photo",
      filter: "none",
      tdClass: "print:hidden",
      filterValue: () => "",
      cell: (o) => <OrderPhotoThumb photoUrl={o.photo_url} className="h-10 w-10" />,
    },
    {
      key: "sku",
      label: "SKU",
      filter: "text",
      tdClass: "whitespace-nowrap",
      filterValue: (o) => o.sku_label ?? "",
      cell: (o) => o.sku_label || "—",
    },
    {
      key: "sizes",
      label: "Sizes",
      filter: "text",
      tdClass: "whitespace-nowrap",
      filterValue: (o) => o.size_label ?? "",
      cell: (o) => o.size_label || "—",
    },
    {
      key: "qty",
      label: "Qty",
      filter: "text",
      tdClass: "text-right",
      filterValue: (o) => String(o.qty),
      cell: (o) => o.qty,
    },
    {
      key: "item",
      label: "Item",
      filter: "select",
      filterOptions: categoryOptions,
      tdClass: "whitespace-nowrap",
      filterValue: (o) => categoryName.get(o.item_category_id) ?? "",
      cell: (o) => categoryName.get(o.item_category_id) ?? "—",
    },
    {
      key: "vendor",
      label: "Purchased From",
      filter: "text",
      tdClass: "max-w-[160px] truncate",
      filterValue: purchasedFromText,
      cellTitle: (o) => purchasedFromText(o) || "",
      cell: (o) => purchasedFromText(o) || "—",
    },
    // 2026-09-04 — 4 new columns: Purchase Bill entry, Delivered status,
    // Tracking no. and Freight/store expense. Previously only reachable via
    // the per-row "▾ More details" expand panel (and freight wasn't shown
    // anywhere at all) — user asked for all 5 of these to be always-visible
    // columns, same as the report and detail page. Sourced from the shared
    // statusByOrder summary (src/lib/orders/order-status-summary.ts).
    {
      key: "pbEntry",
      label: "PB Entry",
      filter: "select",
      filterOptions: ["Yes", "No"],
      tdClass: "whitespace-nowrap",
      filterValue: (o) => (statusByOrder[o.id]?.purchaseBillCount ? "Yes" : "No"),
      cell: (o) => {
        const s = statusByOrder[o.id];
        return s && s.purchaseBillCount > 0 ? (
          <span className="text-emerald-700">✓ {s.purchaseBillLabel}</span>
        ) : (
          <span className="text-slate-400">No PB yet</span>
        );
      },
    },
    {
      key: "delivered",
      label: "Delivered",
      filter: "select",
      filterOptions: ["Delivered", "NOT Delivered", "Unknown"],
      tdClass: "whitespace-nowrap",
      filterValue: (o) => statusByOrder[o.id]?.deliveredStatus ?? "Unknown",
      cell: (o) => {
        const s = statusByOrder[o.id];
        if (!s?.deliveredStatus) return <span className="text-slate-300">—</span>;
        return (
          <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${shipmentBadgeClass(s.deliveredStatus)}`}>
            {s.deliveredStatus}
            {s.deliveredDate ? ` · ${s.deliveredDate}` : ""}
          </span>
        );
      },
    },
    {
      key: "trackingNo",
      label: "Tracking",
      filter: "text",
      tdClass: "whitespace-nowrap",
      filterValue: (o) => statusByOrder[o.id]?.trackingNo ?? "",
      cellTitle: (o) => statusByOrder[o.id]?.courierName ?? "",
      cell: (o) => {
        const s = statusByOrder[o.id];
        if (!s?.trackingNo) return "—";
        return s.courierName ? `${s.trackingNo} (${s.courierName})` : s.trackingNo;
      },
    },
    {
      key: "freight",
      label: "Freight",
      filter: "text",
      tdClass: "whitespace-nowrap text-right",
      filterValue: (o) => (statusByOrder[o.id]?.freightAmt != null ? String(statusByOrder[o.id]!.freightAmt) : ""),
      cell: (o) => {
        const s = statusByOrder[o.id];
        // null = never captured ("—"); a real recorded 0 is shown as 0, not
        // conflated with "not captured" — see order-status-summary.ts.
        if (!s || s.freightAmt == null) return "—";
        return `${s.freightAmt.toFixed(2)}${s.freightCurrency ? ` ${s.freightCurrency}` : ""}`;
      },
    },
    {
      key: "marketplaceFee",
      label: "Marketplace Fee",
      filter: "text",
      tdClass: "whitespace-nowrap text-right",
      filterValue: (o) => marketplaceFeeText(o),
      cellTitle: (o) =>
        etsyFeesByOrder[o.id] || ebayFeesByOrder[o.id] || amazonFeesByOrder[o.id]
          ? "Click ▾ below for the itemized statement lines"
          : "",
      cell: (o) => {
        const text = marketplaceFeeText(o);
        return text ? <span className="text-indigo-700">{text}</span> : <span className="text-slate-300">—</span>;
      },
    },
    {
      key: "buyer",
      label: "Buyer Name & Address",
      filter: "text",
      tdClass: "max-w-[200px] truncate",
      filterValue: (o) => o.buyer_name_address ?? "",
      cellTitle: (o) => o.buyer_name_address ?? "",
      cell: (o) => o.buyer_name_address || "—",
    },
    {
      key: "contact",
      label: "Contact No.",
      filter: "text",
      tdClass: "whitespace-nowrap",
      filterValue: (o) => o.contact_no ?? "",
      cell: (o) => o.contact_no || "—",
    },
    {
      key: "email",
      label: "Email ID",
      filter: "text",
      tdClass: "max-w-[160px] truncate",
      filterValue: (o) => o.email_id ?? "",
      cell: (o) => o.email_id || "—",
    },
    {
      key: "vatTax",
      label: "VAT/IOSS & Tax ID",
      filter: "text",
      tdClass: "max-w-[160px] truncate",
      filterValue: vatIossTax,
      cellTitle: (o) => vatIossTax(o) || "—",
      cell: (o) => vatIossTax(o) || "—",
    },
    {
      key: "orderValue",
      label: "Order Value",
      filter: "text",
      tdClass: "whitespace-nowrap text-right",
      filterValue: (o) => `${o.order_value_original} ${o.order_currency}`,
      cell: (o) => `${o.order_value_original} ${o.order_currency}`,
    },
    {
      key: "addressType",
      label: "Address Type",
      filter: "text",
      tdClass: "whitespace-nowrap",
      filterValue: (o) => o.address_type ?? "",
      cell: (o) => o.address_type || "—",
    },
    {
      key: "lateOrder",
      label: "Late Order",
      headClass: "bg-red-100 text-red-900",
      filter: "select",
      filterOptions: ["Late", "Not Late"],
      filterValue: (o) => (isLate(o) ? "Late" : "Not Late"),
      cell: (o) =>
        isLate(o) ? (
          <span className="rounded-full bg-red-100 px-1.5 py-0.5 text-[10px] font-semibold text-red-700">⚠️ Late</span>
        ) : (
          <span className="text-slate-300">—</span>
        ),
    },
  ];

  // Same search, but across every company this login can see — see the
  // empty-state note below.
  const allCompaniesSearchHref = (() => {
    const params = new URLSearchParams(preservedQuery);
    params.set("company", "");
    if (initialSearch.trim()) params.set("q", initialSearch.trim());
    for (const entry of initialFilterEntries) params.append("f", entry);
    return `/dashboard/orders?${params.toString()}`;
  })();

  const visibleColumns = ALL_COLUMNS.filter((c) => !hiddenKeys.has(c.key));
  const activeFilterCount = Object.values(filters).filter(Boolean).length + (globalSearch.trim() ? 1 : 0);

  function clearFilters() {
    setFilters({});
    setGlobalSearch("");
  }

  // 2026-10-22 — push the typed term into ?q= after a short pause so the
  // search covers EVERY order in the database, not just the 300 newest rows
  // this page preloads (see the initialSearch prop's comment). Comparing
  // against initialSearch (the server's current term) is what keeps this
  // from looping: once the navigation lands, the two match and nothing
  // fires again.
  // 2026-11-28 — the column filters travel in the same navigation as the
  // search term, and both are rewritten together: navigating for one while
  // dropping the other used to make every keystroke undo the other filter.
  useEffect(() => {
    const term = globalSearch.trim();
    const typedFilters = filterEntries.join("\u0000");
    const appliedFilters = initialFilterEntries.join("\u0000");
    if (term === initialSearch.trim() && typedFilters === appliedFilters) return;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams(preservedQuery);
      params.delete("q");
      params.delete("f");
      if (term) params.set("q", term);
      for (const entry of filterEntries) params.append("f", entry);
      const qs = params.toString();
      router.replace(`/dashboard/orders${qs ? `?${qs}` : ""}`, { scroll: false });
    }, 450);
    return () => window.clearTimeout(timer);
  }, [globalSearch, initialSearch, filterEntries, initialFilterEntries, preservedQuery, router]);

  // 2026-08-26 — "SEARCH BAAR BHI JISME ORDER SE RELATED KUCH BHI SUCH KARO
  // US SE RELATED DATA NIKAL KE AAJAYE": one search box that matches ANY
  // column's value (buyer, PO no, SKU, vendor, email, remark, whatever) —
  // reuses every column's own filterValue() so this never drifts out of
  // sync with what the column filters below already know how to read off
  // an order. Column filters still narrow further on top of this.
  //
  // 2026-11-02 — "kabhi kabhi order search karen par show nahi hota": this
  // filter runs ON TOP of rows the database already matched for the same
  // term, using only the columns this table happens to display. Any field the
  // server searches but no column exposes (advance/final tracking) made a
  // correctly-found order vanish again, which is exactly what the user saw.
  // So: (1) when the typed term is the one the server already searched, the
  // server's rows are authoritative and are not re-filtered here; (2) while
  // typing ahead of that request, the remaining server-only fields are matched
  // too.
  const SERVER_ONLY_MATCH: ((o: OrderRow) => string | null)[] = [
    (o) => o.advance_tracking,
    (o) => o.final_tracking,
  ];

  const matchesGlobalSearch = (o: OrderRow): boolean => {
    const term = globalSearch.trim().toLowerCase();
    if (!term) return true;
    if (term === initialSearch.trim().toLowerCase()) return true;
    return (
      ALL_COLUMNS.some((c) => c.filter !== "none" && c.filterValue(o).toLowerCase().includes(term)) ||
      SERVER_ONLY_MATCH.some((get) => (get(o) ?? "").toLowerCase().includes(term))
    );
  };

  const filteredOrders = orders.filter(
    (o) =>
      matchesGlobalSearch(o) &&
      ALL_COLUMNS.every((c) => {
        if (c.filter === "none") return true;
        const val = filters[c.key];
        if (!val) return true;
        const fv = c.filterValue(o);
        if (c.filter === "select") return fv === val;
        return fv.toLowerCase().includes(val.toLowerCase());
      })
  );

  // 2026-08-26 — "PO SELECT KA OPTION NAHI HAI ... EK SE JYADA SELECT KAR KE
  // DENA HO TO AGAR PRINT DE": a checkbox per row + "select all" in the
  // header, feeding a "Print Selected" link to /dashboard/orders/print —
  // that route stacks every selected order's print sheet with "Page X of Y"
  // footers and page breaks between them (see order-view.tsx's
  // OrderPrintSheet and that route's own comment).
  const allFilteredSelected = filteredOrders.length > 0 && filteredOrders.every((o) => selectedIds.has(o.id));
  function toggleSelected(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function toggleSelectAllFiltered() {
    setSelectedIds((prev) => {
      if (allFilteredSelected) {
        const next = new Set(prev);
        filteredOrders.forEach((o) => next.delete(o.id));
        return next;
      }
      const next = new Set(prev);
      filteredOrders.forEach((o) => next.add(o.id));
      return next;
    });
  }
  // 2026-12-12 — "ek PO ke saare packages ek click me select": every visible
  // package of the same PO (company + store + base number) can be ticked or
  // unticked together from the PO No. cell, so Print Selected gets the whole
  // batch and prints it as ONE sheet.
  // Built from EVERY loaded row, not the filtered ones: a filter that hides
  // one package must not stop "all 2" from ticking it.
  const packagesByBase = new Map<string, string[]>();
  for (const row of orders) {
    const key = `${row.company_id}|${row.store_id ?? ""}|${row.ref_no_base || row.ref_no}`;
    const ids = packagesByBase.get(key);
    if (ids) ids.push(row.id);
    else packagesByBase.set(key, [row.id]);
  }
  /** Ticks/untick the whole PO. Packages outside the loaded page are fetched. */
  async function togglePackageGroup(key: string, companyId: string, storeId: string | null, base: string) {
    const loaded = packagesByBase.get(key) ?? [];
    const allTicked = loaded.length > 0 && loaded.every((id) => selectedIds.has(id));
    if (allTicked) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        loaded.forEach((id) => next.delete(id));
        return next;
      });
      return;
    }
    setSelectedIds((prev) => {
      const next = new Set(prev);
      loaded.forEach((id) => next.add(id));
      return next;
    });
    // 2026-12-12 — the list loads a limited number of rows; ask the server for
    // the rest of the batch so Print Selected never prints half a PO.
    try {
      const ids = await listPoPackageIds(companyId, storeId, base);
      if (ids.length) {
        setSelectedIds((prev) => {
          const next = new Set(prev);
          ids.forEach((id) => next.add(id));
          return next;
        });
      }
    } catch {
      // Keep the loaded selection; a failed lookup must not clear it.
    }
  }

  const printSelectedHref = `/dashboard/orders/print?ids=${Array.from(selectedIds).join(",")}`;
  // 2026-11-23 — invoice generation now lives on this page: the same row
  // selection that drives Print / bulk party assignment also feeds the
  // generate-invoice screen (see orders/invoice/page.tsx).
  const generateInvoiceHref = `/dashboard/orders/invoice?ids=${Array.from(selectedIds).join(",")}`;

  type ExportRow = {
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
  const exportRows: ExportRow[] = filteredOrders.map((o) => {
    const s = statusByOrder[o.id];
    return {
      ref_no: o.ref_no,
      order_date: o.order_date,
      entered: formatISTShort(o.entry_timestamp),
      status: o.status,
      buyer_name_address: o.buyer_name_address,
      contact_no: o.contact_no,
      item_category_name: categoryName.get(o.item_category_id) ?? "",
      size_label: o.size_label,
      qty: o.qty,
      order_value_original: o.order_value_original,
      order_currency: o.order_currency,
      dispatch_date: o.dispatch_date,
      estimated_dispatch_date: o.estimated_dispatch_date,
      purchased_from: purchasedFromText(o),
      pb_entry: s && s.purchaseBillCount > 0 ? s.purchaseBillLabel ?? "Yes" : "No PB yet",
      delivered: s?.deliveredStatus ?? "Unknown",
      tracking_no: s?.trackingNo ? (s.courierName ? `${s.trackingNo} (${s.courierName})` : s.trackingNo) : "",
      freight: s && s.freightAmt != null ? `${s.freightAmt.toFixed(2)}${s.freightCurrency ? ` ${s.freightCurrency}` : ""}` : "",
    };
  });
  const EXPORT_COLUMNS: ExportColumn<ExportRow>[] = [
    { key: "ref_no", label: "PO/RF/RG No.", value: (r) => r.ref_no },
    { key: "order_date", label: "Order Date", value: (r) => r.order_date },
    { key: "entered", label: "Entered", value: (r) => r.entered },
    { key: "status", label: "Status", value: (r) => r.status },
    { key: "buyer_name_address", label: "Buyer", value: (r) => r.buyer_name_address },
    { key: "contact_no", label: "Contact No.", value: (r) => r.contact_no },
    { key: "item_category_name", label: "Item", value: (r) => r.item_category_name },
    { key: "size_label", label: "Size", value: (r) => r.size_label },
    { key: "qty", label: "Qty", value: (r) => r.qty },
    { key: "order_value_original", label: "Value", value: (r) => r.order_value_original },
    { key: "order_currency", label: "Currency", value: (r) => r.order_currency },
    { key: "dispatch_date", label: "Dispatch Date", value: (r) => r.dispatch_date },
    { key: "estimated_dispatch_date", label: "Estimated Dispatch Date", value: (r) => r.estimated_dispatch_date },
    { key: "purchased_from", label: "Purchased From", value: (r) => r.purchased_from },
    { key: "pb_entry", label: "PB Entry", value: (r) => r.pb_entry },
    { key: "delivered", label: "Delivered", value: (r) => r.delivered },
    { key: "tracking_no", label: "Tracking", value: (r) => r.tracking_no },
    { key: "freight", label: "Freight", value: (r) => r.freight },
  ];

  function handleDelete(orderId: string, refNo: string) {
    if (!window.confirm(`Delete "${refNo}"? This cannot be undone.`)) return;
    setDeleteError((prev) => ({ ...prev, [orderId]: "" }));
    startTransition(async () => {
      const result = await deleteOrder(orderId);
      if (result.error) {
        setDeleteError((prev) => ({ ...prev, [orderId]: result.error! }));
      }
    });
  }

  // 2026-09-04 — purchased-from/tracking are no longer part of "extra"
  // detail (they're always-visible columns now, see ALL_COLUMNS above);
  // this now only flags refunds and marketplace-fee matches, the content
  // that's actually still tucked behind the expand panel.
  const hasExtraDetail = (o: OrderRow) =>
    !!((refundsByOrder[o.id] ?? []).length || etsyFeesByOrder[o.id] || ebayFeesByOrder[o.id] || amazonFeesByOrder[o.id]);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 print:hidden">
        <p className="text-sm text-slate-500">
          {filteredOrders.length === orders.length
            ? `${orders.length} order${orders.length === 1 ? "" : "s"}`
            : `${filteredOrders.length} of ${orders.length} orders (filtered)`}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-xs text-slate-400">🔍</span>
            <input
              type="text"
              value={globalSearch}
              onChange={(e) => setGlobalSearch(e.target.value)}
              placeholder="Search anything — buyer, PO no, SKU, vendor, email…"
              className="w-72 rounded-lg border border-slate-300 bg-white py-1.5 pl-7 pr-7 text-xs outline-none focus:border-amber-500"
            />
            {globalSearch && (
              <button
                type="button"
                onClick={() => setGlobalSearch("")}
                title="Clear search"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-slate-400 hover:text-slate-600"
              >
                ✕
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => setShowColumnPanel((v) => !v)}
            className={`rounded-lg border px-3 py-1.5 text-xs font-medium ${
              showColumnPanel ? "border-amber-300 bg-amber-100 text-amber-700" : "border-slate-300 bg-white text-slate-600 hover:bg-slate-50"
            }`}
          >
            🧱 Columns{hiddenKeys.size ? ` (${hiddenKeys.size} hidden)` : ""}
          </button>
          {activeFilterCount > 0 && (
            <button
              type="button"
              onClick={clearFilters}
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-600 hover:bg-red-100"
            >
              ✕ Clear Filters ({activeFilterCount})
            </button>
          )}
          {selectedIds.size > 0 && (
            <>
              {canInvoice && (
                <Link
                  href={generateInvoiceHref}
                  className="rounded-lg border border-blue-300 bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-100"
                >
                  🧾 Generate Invoice ({selectedIds.size})
                </Link>
              )}
              <Link
                href={printSelectedHref}
                target="_blank"
                className="rounded-lg border border-amber-300 bg-amber-100 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-200"
              >
                🖨 Print Selected ({selectedIds.size})
              </Link>
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="text-[11px] text-slate-400 underline"
              >
                clear selection
              </button>
            </>
          )}
        </div>
      </div>

      {/* 2026-09-13 — "order ko check box se select kar ke vendor assign kar
          sake": the checkbox selection that already existed for Print
          Selected now also drives bulk party assignment — one party + date
          applies to every selected order, same assignment cycles as the
          single-order button. Also answers "konse order ka abhi tak
          purchase bill nahi aaya" per-order via the existing PB Entry
          column (✓ INV… / No PB yet) + its Yes/No filter. */}
      {canManageOrders && selectedIds.size > 0 && (
        <BulkVendorAssignBar
          selectedIds={Array.from(selectedIds)}
          parties={parties}
          onClear={() => setSelectedIds(new Set())}
        />
      )}

      <div className="mb-2 flex flex-wrap items-center gap-2 print:hidden">
        <ExportBar title="Orders" filenameBase="orders" columns={EXPORT_COLUMNS} rows={exportRows} printAreaId="orders-print-area" />
      </div>

      {showColumnPanel && (
        <div className="mb-3 rounded-xl border border-slate-200 bg-white p-3 print:hidden">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-xs font-semibold text-slate-600">Show / hide columns — hidden columns stay hidden next time too</p>
            <button type="button" onClick={() => persistHidden(new Set())} className="text-[11px] font-medium text-amber-700 underline">
              Show all
            </button>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {ALL_COLUMNS.map((c) => (
              <label key={c.key} className="flex items-center gap-1.5 text-xs text-slate-600">
                <input
                  type="checkbox"
                  checked={!hiddenKeys.has(c.key)}
                  onChange={() => toggleColumn(c.key)}
                  className="h-3.5 w-3.5 rounded border-slate-300"
                />
                {c.label}
              </label>
            ))}
          </div>
        </div>
      )}

      {/* 2026-11-28 — while a search / column filter is active the table (and
          therefore its filter boxes) must stay on screen even when the database
          returns nothing yet: replacing it with this panel mid-typing used to
          take away the box the user was typing in. */}
      {orders.length === 0 && !initialSearch.trim() && initialFilterEntries.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-400">
          <p>No orders found.</p>
          {/* 2026-10-22 — the most common reason a search comes back empty
              while the order plainly exists: it belongs to another company
              (the page scopes to the company selected in the top nav). One
              click re-runs the same search across every company. */}
          {initialSearch.trim() && (
            <p className="mt-2 text-xs">
              Nothing in the selected company matches &ldquo;{initialSearch.trim()}&rdquo;.{" "}
              <Link href={allCompaniesSearchHref} prefetch={false} className="font-medium text-amber-600 underline">
                Search all companies →
              </Link>
            </p>
          )}
        </div>
      ) : (
        <PrintArea id="orders-print-area">
          {/* max-h + overflow-auto turns this into its own scroll box so the
              sticky <thead> below acts as a frozen header row/pane, like
              Excel's Freeze Panes — "ISKO FREEZ KARO". */}
          <div className="oms-scroll max-h-[75vh] overflow-auto rounded-xl border border-slate-200">
            <table className="w-full min-w-[2200px] border-collapse text-xs">
              <thead className="sticky top-0 z-20">
                <tr>
                  <th className={`${HEAD_CELL} print:hidden`} title="Select for Print Selected">
                    <input
                      type="checkbox"
                      checked={allFilteredSelected}
                      onChange={toggleSelectAllFiltered}
                      className="h-3.5 w-3.5 rounded border-slate-400"
                    />
                  </th>
                  {visibleColumns.map((c) => (
                    <th key={c.key} className={`${HEAD_CELL} ${c.headClass ?? ""}`}>
                      {c.label}
                    </th>
                  ))}
                  <th className={`${HEAD_CELL} print:hidden`}>Actions</th>
                </tr>
                <tr>
                  <th className={`${FILTER_CELL} print:hidden`} />
                  {visibleColumns.map((c) => (
                    <th key={c.key} className={FILTER_CELL}>
                      {c.filter === "text" && (
                        <input
                          type="text"
                          value={filters[c.key] ?? ""}
                          onChange={(e) => setFilters((prev) => ({ ...prev, [c.key]: e.target.value }))}
                          placeholder="Filter…"
                          className={FILTER_INPUT}
                        />
                      )}
                      {c.filter === "select" && (
                        <select
                          value={filters[c.key] ?? ""}
                          onChange={(e) => setFilters((prev) => ({ ...prev, [c.key]: e.target.value }))}
                          className={FILTER_INPUT}
                        >
                          <option value="">All</option>
                          {(c.filterOptions ?? []).map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      )}
                    </th>
                  ))}
                  <th className={`${FILTER_CELL} print:hidden`} />
                </tr>
              </thead>
              <tbody>
                {filteredOrders.length === 0 && (
                  <tr>
                    <td className={CELL} colSpan={visibleColumns.length + 2}>
                      <p className="p-2 text-center text-slate-400">
                        No orders match the current search / column filters.{" "}
                        {initialSearch.trim() && (
                          <Link href={allCompaniesSearchHref} prefetch={false} className="font-medium text-amber-600 underline">
                            Search all companies →
                          </Link>
                        )}
                      </p>
                    </td>
                  </tr>
                )}
                {filteredOrders.map((o, idx) => {
                  const late = isLate(o);
                  const rowBg = o.whatsapp_sent_at
                    ? "bg-green-50"
                    : late
                      ? "bg-red-50/40"
                      : idx % 2 === 1
                        ? "bg-slate-50/70"
                        : "bg-white";
                  return (
                    <FragmentRow key={o.id}>
                      {/* 2026-09-19 — "edit ... dusre page par le jane ki bajaye ek alag
                          window dialogbox ki tarah open hoye. usi me update ho": the
                          inline edit row is replaced by an A4-sized modal dialog — the
                          table no longer reflows, the rest of the list stays exactly
                          where it was, and Update saves in place. The old inline row
                          shape is preserved for the sidebar's today-list edit path. */}
                      {editingId === o.id && (
                        <A4Dialog
                          open
                          onClose={() => setEditingId(null)}
                          title={<PoDialogTitle prefix="Edit Order — " refNo={o.ref_no} base={o.ref_no_base} />}
                          subtitle="A4-size dialog — update the fields and press Save; this page does not change."
                        >
                          <OrderEditForm
                            order={o}
                            itemCategories={itemCategories}
                            sizes={sizes}
                            currencies={currencies}
                            parties={parties}
                            statuses={statuses}
                            onDone={() => setEditingId(null)}
                          />
                        </A4Dialog>
                      )}
                      {viewingId === o.id && (
                        <A4Dialog
                          open
                          onClose={() => setViewingId(null)}
                          title={<PoDialogTitle prefix="Order — " refNo={o.ref_no} base={o.ref_no_base} />}
                          subtitle="A4-size dialog — the full detail view; this page does not change."
                          flushBody
                        >
                          {/* 2026-10-19 — ?embed=1 (see src/proxy.ts +
                              dashboard/layout.tsx) drops the app shell, so the
                              dialog holds this ONE order's page and not the
                              whole window with sidebar/header/tabs around it. */}
                          <iframe
                            src={`/dashboard/orders/${o.id}?embed=1`}
                            title={`Order ${o.ref_no}`}
                            className="h-full min-h-[60vh] w-full border-0"
                          />
                        </A4Dialog>
                      )}
                      {whatsappIssues[o.id] && (
                        <tr className="bg-amber-50 print:hidden">
                          <td colSpan={visibleColumns.length + 2} className="px-2 py-1 text-[11px] text-amber-900">
                            ⚠ Status WhatsApp for <strong>{o.ref_no}</strong> did not reach the order group —{" "}
                            {whatsappIssues[o.id].error || `message is ${whatsappIssues[o.id].status}.`}{" "}
                            {canManageOrders && (
                              <button
                                type="button"
                                disabled={whatsappRetryingId === o.id}
                                onClick={() => handleWhatsAppRetry(o.id)}
                                className="rounded border border-amber-400 bg-white px-2 py-0.5 font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-50"
                              >
                                {whatsappRetryingId === o.id ? "Sending…" : "Retry send"}
                              </button>
                            )}{" "}
                            {canManageWhatsApp && (
                              <Link href="/dashboard/admin/whatsapp" prefetch={false} className="font-semibold underline">
                                WhatsApp settings →
                              </Link>
                            )}
                            {whatsappRetry?.orderId === o.id && whatsappRetry.error && (
                              <span className="ml-1 font-medium text-red-700">{whatsappRetry.error}</span>
                            )}
                          </td>
                        </tr>
                      )}
                      <tr className={`${rowBg} hover:bg-amber-50/60`}>
                          <td className={`${CELL} print:hidden`}>
                            <input
                              type="checkbox"
                              checked={selectedIds.has(o.id)}
                              onChange={() => toggleSelected(o.id)}
                              className="h-3.5 w-3.5 rounded border-slate-400"
                            />
                          </td>
                          {visibleColumns.map((c) => (
                            <td
                              key={c.key}
                              className={`${CELL} ${c.tdClass ?? ""}`}
                              title={c.cellTitle ? c.cellTitle(o) : undefined}
                            >
                              {c.cell(o, idx)}
                            </td>
                          ))}
                          <td className={`${CELL} print:hidden`}>
                            <div className="flex items-center gap-1 whitespace-nowrap">
                              {/* 2026-09-19 — View now opens the real detail page
                                  (/dashboard/orders/[id], same one the old link opened)
                                  inside the same A4 dialog instead of navigating away —
                                  "dusre page par le jane ki bajaye ... dialogbox ki tarah
                                  open hoye". Iframe because that page is a server
                                  component with its own data fetching. */}
                              <button
                                type="button"
                                title="View"
                                onClick={() => setViewingId(o.id)}
                                className="rounded border border-slate-300 bg-white px-1.5 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                              >
                                👁️
                              </button>
                              {canManageOrders && (
                                <>
                                  <button
                                    type="button"
                                    title="Edit"
                                    onClick={() => setEditingId(o.id)}
                                    className="rounded border border-slate-300 bg-white px-1.5 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                                  >
                                    ✏️
                                  </button>
                                  <button
                                    type="button"
                                    title="Delete"
                                    disabled={isPending}
                                    onClick={() => handleDelete(o.id, o.ref_no)}
                                    className="rounded border border-red-200 bg-red-50 px-1.5 py-1 text-[11px] text-red-600 hover:bg-red-100 disabled:opacity-50"
                                  >
                                    🗑️
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                title="More details / actions"
                                onClick={() => setExpandedId(expandedId === o.id ? null : o.id)}
                                className={`rounded border px-1.5 py-1 text-[11px] ${
                                  expandedId === o.id
                                    ? "border-amber-300 bg-amber-100 text-amber-700"
                                    : "border-slate-300 bg-white text-slate-600 hover:bg-slate-50"
                                }`}
                              >
                                {expandedId === o.id ? "▲" : hasExtraDetail(o) ? "▾•" : "▾"}
                              </button>
                            </div>
                            {deleteError[o.id] && <p className="mt-1 text-[10px] font-medium text-red-600">{deleteError[o.id]}</p>}
                          </td>
                        </tr>
                      {expandedId === o.id && editingId !== o.id && (
                        <tr className={rowBg}>
                          <td className={`${CELL} print:hidden`} colSpan={visibleColumns.length + 2}>
                            <div className="flex flex-wrap items-start justify-between gap-4 p-2">
                              {/* 2026-09-04 — purchased-from/Purchase Bill/tracking/
                                  delivered/freight used to be shown here, behind this
                                  click; they're now always-visible columns (see
                                  ALL_COLUMNS above), so this panel is refunds + the
                                  marketplace fee-match sections only. */}
                              <div className="min-w-0 flex-1 space-y-1.5">
                                {(refundsByOrder[o.id] ?? []).map((r) => (
                                  <p key={r.id} className="flex flex-wrap items-center gap-2 text-xs text-teal-700">
                                    <span>
                                      💸 Refund: {r.amount} {r.currency} on {r.date}
                                      {r.hasCreditNote ? " · Credit Note generated" : ""}
                                    </span>
                                    <RefundEntryActions
                                      currencies={currencies.map((c) => c.code)}
                                      refund={{
                                        id: r.id,
                                        order_id: r.orderId,
                                        order_ref_no: o.ref_no,
                                        order_currency: o.order_currency,
                                        refund_amount: r.amount,
                                        refund_currency: r.currency,
                                        refund_date: r.date,
                                        reason: r.reason,
                                        refund_qty: r.qty,
                                        payment_mode: r.paymentMode,
                                        reference_no: r.referenceNo,
                                        remarks: r.remarks,
                                        refund_basis_percent: r.basisPercent,
                                        order_value_refund_amount: r.orderPortion,
                                        shipping_refund_amount: r.shipping,
                                        duty_refund_amount: r.duty,
                                      }}
                                    />
                                  </p>
                                ))}

                                {etsyFeesByOrder[o.id] && (
                                  <div>
                                    <button
                                      type="button"
                                      onClick={() => setExpandedFeesId(expandedFeesId === o.id ? null : o.id)}
                                      className="text-xs font-medium text-indigo-700 underline decoration-dotted hover:text-indigo-900"
                                    >
                                      🧾 Etsy fees matched: {etsyFeesByOrder[o.id].lines.length} line
                                      {etsyFeesByOrder[o.id].lines.length === 1 ? "" : "s"} · net fee impact ₹
                                      {etsyFeesByOrder[o.id].totalFeesInr.toLocaleString("en-IN")}
                                      {expandedFeesId === o.id ? " ▲" : " ▼"}
                                    </button>
                                    {expandedFeesId === o.id && (
                                      <div className="mt-1.5 overflow-x-auto rounded-lg border border-indigo-100 bg-indigo-50/50">
                                        <table className="min-w-full text-xs">
                                          <thead>
                                            <tr className="border-b border-indigo-100 text-left text-indigo-700">
                                              <th className="px-2 py-1 font-medium">Date</th>
                                              <th className="px-2 py-1 font-medium">Type</th>
                                              <th className="px-2 py-1 font-medium">Title / Info</th>
                                              <th className="px-2 py-1 text-right font-medium">Amount</th>
                                              <th className="px-2 py-1 text-right font-medium">Fees &amp; Taxes</th>
                                              <th className="px-2 py-1 text-right font-medium">Net</th>
                                            </tr>
                                          </thead>
                                          <tbody>
                                            {etsyFeesByOrder[o.id].lines.map((l, i) => (
                                              <tr key={i} className="border-b border-indigo-100/60 last:border-0">
                                                <td className="px-2 py-1 text-slate-600">{l.date ?? "—"}</td>
                                                <td className="px-2 py-1 text-slate-600">{l.type ?? "—"}</td>
                                                <td className="px-2 py-1 text-slate-600">{l.title || l.info || "—"}</td>
                                                <td className="px-2 py-1 text-right text-slate-600">{l.amount ? l.amount.toLocaleString("en-IN") : "—"}</td>
                                                <td className="px-2 py-1 text-right text-slate-600">{l.fees ? l.fees.toLocaleString("en-IN") : "—"}</td>
                                                <td className="px-2 py-1 text-right text-slate-600">{l.net ? l.net.toLocaleString("en-IN") : "—"}</td>
                                              </tr>
                                            ))}
                                          </tbody>
                                        </table>
                                      </div>
                                    )}
                                  </div>
                                )}

                                {ebayFeesByOrder[o.id] && (
                                  <div>
                                    <button
                                      type="button"
                                      onClick={() => setExpandedEbayFeesId(expandedEbayFeesId === o.id ? null : o.id)}
                                      className="text-xs font-medium text-purple-700 underline decoration-dotted hover:text-purple-900"
                                    >
                                      🧾 eBay fees matched: {ebayFeesByOrder[o.id].lines.length} line
                                      {ebayFeesByOrder[o.id].lines.length === 1 ? "" : "s"} · net fee impact $
                                      {ebayFeesByOrder[o.id].totalFeesUsd.toLocaleString("en-US")}
                                      {expandedEbayFeesId === o.id ? " ▲" : " ▼"}
                                    </button>
                                    {expandedEbayFeesId === o.id && (
                                      <div className="mt-1.5 overflow-x-auto rounded-lg border border-purple-100 bg-purple-50/50">
                                        <table className="min-w-full text-xs">
                                          <thead>
                                            <tr className="border-b border-purple-100 text-left text-purple-700">
                                              <th className="px-2 py-1 font-medium">Date</th>
                                              <th className="px-2 py-1 font-medium">Fee Type</th>
                                              <th className="px-2 py-1 font-medium">Description / Memo</th>
                                              <th className="px-2 py-1 text-right font-medium">Amount</th>
                                            </tr>
                                          </thead>
                                          <tbody>
                                            {ebayFeesByOrder[o.id].lines.map((l, i) => (
                                              <tr key={i} className="border-b border-purple-100/60 last:border-0">
                                                <td className="px-2 py-1 text-slate-600">{l.date ?? "—"}</td>
                                                <td className="px-2 py-1 text-slate-600">{l.type ?? "—"}</td>
                                                <td className="px-2 py-1 text-slate-600">{l.description || l.memo || "—"}</td>
                                                <td className="px-2 py-1 text-right text-slate-600">{l.amount ? l.amount.toLocaleString("en-US") : "—"}</td>
                                              </tr>
                                            ))}
                                          </tbody>
                                        </table>
                                      </div>
                                    )}
                                  </div>
                                )}

                                {amazonFeesByOrder[o.id] && (
                                  <div>
                                    <button
                                      type="button"
                                      onClick={() => setExpandedAmazonFeesId(expandedAmazonFeesId === o.id ? null : o.id)}
                                      className="text-xs font-medium text-orange-700 underline decoration-dotted hover:text-orange-900"
                                    >
                                      🧾 Amazon fees matched: {amazonFeesByOrder[o.id].lines.length} line
                                      {amazonFeesByOrder[o.id].lines.length === 1 ? "" : "s"} · net fee impact{" "}
                                      {amazonFeesByOrder[o.id].totalsByCurrency
                                        .map((t) => `${t.totalFees.toLocaleString("en-US")} ${t.currency}`)
                                        .join(", ")}
                                      {expandedAmazonFeesId === o.id ? " ▲" : " ▼"}
                                    </button>
                                    {expandedAmazonFeesId === o.id && (
                                      <div className="mt-1.5 overflow-x-auto rounded-lg border border-orange-100 bg-orange-50/50">
                                        <table className="min-w-full text-xs">
                                          <thead>
                                            <tr className="border-b border-orange-100 text-left text-orange-700">
                                              <th className="px-2 py-1 font-medium">Date</th>
                                              <th className="px-2 py-1 font-medium">Type</th>
                                              <th className="px-2 py-1 font-medium">Product Details</th>
                                              <th className="px-2 py-1 font-medium">Currency</th>
                                              <th className="px-2 py-1 text-right font-medium">Amazon Fees</th>
                                              <th className="px-2 py-1 text-right font-medium">Total</th>
                                            </tr>
                                          </thead>
                                          <tbody>
                                            {amazonFeesByOrder[o.id].lines.map((l, i) => (
                                              <tr key={i} className="border-b border-orange-100/60 last:border-0">
                                                <td className="px-2 py-1 text-slate-600">{l.date ?? "—"}</td>
                                                <td className="px-2 py-1 text-slate-600">{l.type ?? "—"}</td>
                                                <td className="px-2 py-1 text-slate-600">{l.productDetails ?? "—"}</td>
                                                <td className="px-2 py-1 text-slate-600">{l.currency}</td>
                                                <td className="px-2 py-1 text-right text-slate-600">{l.amazonFees ? l.amazonFees.toLocaleString("en-US") : "—"}</td>
                                                <td className="px-2 py-1 text-right text-slate-600">{l.totalAmount ? l.totalAmount.toLocaleString("en-US") : "—"}</td>
                                              </tr>
                                            ))}
                                          </tbody>
                                        </table>
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                              <div className="flex shrink-0 flex-col items-end gap-2">
                                {canManageOrders && (
                                  <>
                                <OrderHoldCancelActions
                                  order={{
                                    id: o.id,
                                    ref_no: o.ref_no,
                                    status: o.status,
                                    order_currency: o.order_currency,
                                    order_value_original: Number(o.order_value_original || 0),
                                  }}
                                  hasExistingRefund={(refundsByOrder[o.id] ?? []).length > 0}
                                  currencies={currencies}
                                  refunds={(refundsByOrder[o.id] ?? []).map((r) => ({
                                    id: r.id,
                                    order_id: r.orderId,
                                    order_ref_no: o.ref_no,
                                    order_currency: o.order_currency,
                                    refund_amount: r.amount,
                                    refund_currency: r.currency,
                                    refund_date: r.date,
                                    reason: r.reason,
                                    refund_qty: r.qty,
                                    payment_mode: r.paymentMode,
                                    reference_no: r.referenceNo,
                                    remarks: r.remarks,
                                    refund_basis_percent: r.basisPercent,
                                    order_value_refund_amount: r.orderPortion,
                                    shipping_refund_amount: r.shipping,
                                    duty_refund_amount: r.duty,
                                  }))}
                                />
                                <CustomerWhatsAppButton
                                  order={{
                                    ref_no: o.ref_no,
                                    status: o.status,
                                    buyer_name_address: o.buyer_name_address,
                                    contact_no: o.contact_no,
                                    item_category_name: categoryName.get(o.item_category_id) ?? "",
                                    size_label: o.size_label,
                                    qty: o.qty,
                                  }}
                                  tracking={
                                    statusByOrder[o.id]
                                      ? {
                                          awbNo: statusByOrder[o.id].trackingNo,
                                          courierName: statusByOrder[o.id].courierName,
                                          deliveredDate: statusByOrder[o.id].deliveredDate,
                                        }
                                      : undefined
                                  }
                                />
                                  </>
                                )}
                                <Link
                                  href={`/dashboard/orders/${o.id}`}
                                  // 2026-12-10 — prefetch off. Each order detail is
                                  // a full server render; with 300 rows in this
                                  // table the browser was asking for every visible
                                  // "Download" page on sight, which burned CPU on
                                  // pages nobody opened. A click still loads it.
                                  prefetch={false}
                                  className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-700 hover:bg-amber-100"
                                >
                                  Download
                                </Link>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </FragmentRow>
                  );
                })}
              </tbody>
            </table>
          </div>
        </PrintArea>
      )}
    </div>
  );
}

// A plain array return from .map() would work too, but wrapping each
// order's 1-3 <tr> rows in a component keeps the JSX above readable —
// React.Fragment can't take a key via the shorthand <>...</> syntax, so a
// tiny named wrapper is used instead of importing Fragment everywhere.
function FragmentRow({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
