import Link from "next/link";
import { redirect } from "next/navigation";
import { requireAnyCapability } from "@/lib/auth/require-capability";
import { createClient } from "@/lib/supabase/server";
import { getOrderStatusSummaries } from "@/lib/orders/order-status-summary";
import { matchMarketplaceFees } from "@/lib/orders/marketplace-fees";
import { OrderListTable, type OrderListRefund } from "./order-list-table";
import { RecentInvoicesSection } from "./recent-invoices-section";
import { AutoRefresh } from "@/components/auto-refresh";
import { buildOrderFilterExpression, parseColumnFilters } from "@/lib/orders/order-column-filters";
import { QueryErrorBanner } from "@/components/query-error-banner";

const STATUSES = ["Pending", "Confirmed", "In Production", "Dispatched", "Delivered", "Hold", "Cancelled", "Returned"];
// 2026-12-24 (load) — 300 orders × ~50 columns was ~450 KB per load and
// ran every side lookup (fees, refunds, WhatsApp log, status) for all 300.
// Pages are read 50 at a time from the database instead.
const ORDER_PAGE_SIZE = 50;

// Orders hub (2026-08-07) — "order panal me order ko edit modify delet
// karne ka option" + WhatsApp-sent visual status. This is the list/search/
// edit/delete panel; fast day-to-day entry stays at /dashboard/orders/new
// (linked from here, and linking back).
export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  // 2026-11-23 — invoice generation moved onto this page (see
  // orders/invoice/page.tsx), so an employee whose ONLY capability is
  // `invoicing` must be able to open it. They get the list read-only: every
  // order-entry action below is hidden for them and the server actions behind
  // those buttons still require `order_entry`, so nothing they can see can
  // fail on click.
  const employee = await requireAnyCapability("order_entry", "invoicing");
  const canManageOrders = employee.capabilities.includes("order_entry");
  const canInvoice = employee.capabilities.includes("invoicing");
  // 2026-11-26 — the automatic Hold/Cancel/Process messages are set up here:
  // the WhatsApp screen is no longer its own dashboard tile, this is its way in.
  const canManageWhatsApp = employee.capabilities.includes("employee_admin");
  const supabase = await createClient();
  const sp = await searchParams;

  const companyId = typeof sp.company === "string" && sp.company ? sp.company : "";
  // 2026-08-17 fix — "order page har jagh par" filter should respect the
  // top-nav company switcher by default. Before this, landing on this page
  // fresh (no ?company= param yet) always fell back to `employee.companyIds`
  // (every accessible company mixed together), ignoring which company was
  // selected up top. Now: no `company` param at all (fresh page load, or
  // "Clear" was clicked) -> default to the currently selected company;
  // `company` param present but empty (user explicitly picked "All" from
  // this page's own filter and submitted) -> honor that explicit override
  // and show every accessible company; `company=<id>` -> that one company.
  const companyParamPresent = "company" in sp;
  const effectiveCompanyIds = companyId
    ? [companyId]
    : companyParamPresent
      ? employee.companyIds
      : [employee.currentCompanyId];
  const status = typeof sp.status === "string" && sp.status ? sp.status : "";
  const q = typeof sp.q === "string" ? sp.q.trim() : "";
  const fromDate = typeof sp.from === "string" ? sp.from : "";
  const toDate = typeof sp.to === "string" ? sp.to : "";
  // 2026-08-08 (pending item 5) — "Late Order" isn't a stored status, it's
  // a derived condition: dispatch date has passed but the order still
  // isn't Dispatched/Delivered/Cancelled/Returned.
  const lateOnly = sp.late === "1";
  const todayStr = new Date().toISOString().slice(0, 10);
  // Everything from the URL EXCEPT the search term — the in-table search box
  // navigates to ?q=… and must keep company/status/date/late intact.
  const preservedParams = new URLSearchParams();
  for (const [key, value] of Object.entries(sp)) {
    // `q` and `f` (the in-table column filters) are rebuilt by the table's own
    // debounced navigation, so they are never copied through as-is.
    if (key === "q" || key === "f" || key === "page" || value == null) continue;
    for (const v of Array.isArray(value) ? value : [value]) preservedParams.append(key, v);
  }
  const preservedQuery = preservedParams.toString();

  const [{ data: companies }, { data: itemCategories }, { data: sizes }, { data: currencies }, { data: parties }, { data: stores }] = await Promise.all([
    supabase.from("companies").select("id, name").in("id", employee.companyIds).order("name"),
    supabase.from("item_categories").select("id, name").order("name"),
    supabase.from("sizes").select("id, label").order("label"),
    supabase.from("currencies").select("code, name").order("code"),
    supabase.from("parties").select("id, name").order("name"),
    // 2026-09-18 (round 10) — "store ke naam me to company ka naam aara
    // kahi isse to problem nahi ho rahi": the "Store Name" column below was
    // showing companyName.get(o.company_id) — literally the company (Nyko
    // Mart/Rugara/CASA ARRA), same for every row — because orders.store_id
    // was never selected/fetched on this page at all. The REAL per-order
    // marketplace (Amazon Arts of Jaipur, Etsy Arts of Jaipur, etc. — the
    // `stores` table) was there in the schema the whole time, just never
    // wired into this particular table. Fetched here, passed down, and the
    // column now looks it up by the order's own store_id.
    supabase.from("stores").select("id, name, company_id").in("company_id", employee.companyIds).order("name"),
  ]);

  const requestedPage = typeof sp.page === "string" && /^\d+$/.test(sp.page) ? Math.max(1, Number(sp.page)) : 1;
  let query = supabase
    .from("orders")
    .select(
      "id, ref_no, ref_no_base, order_date, company_id, store_id, status, shipment_status, dispatch_date, estimated_dispatch_date, marketplace_order_no, buyer_name_address, contact_no, email_id, tax_id, address_type, po_date, delivery_date, photo_url, sku_label, size_label, qty, item_category_id, order_value_original, order_currency, colour, photo_type, photo_urls, tassel_fringes, remark, whatsapp_sent_at, invoice_id, entry_timestamp, vat_number, eori_number, ioss_number, destination_country, buyer_address1, buyer_address2, buyer_address3, buyer_city, buyer_state, buyer_postal_code, vendor_party_id, advance_tracking, final_tracking",
      { count: "exact" }
    )
    .in("company_id", effectiveCompanyIds)
    .order("entry_timestamp", { ascending: false })
    .range((requestedPage - 1) * ORDER_PAGE_SIZE, requestedPage * ORDER_PAGE_SIZE - 1);

  if (status) query = query.eq("status", status as never);
  if (fromDate) query = query.gte("order_date", fromDate);
  if (toDate) query = query.lte("order_date", toDate);
  // 2026-10-22 — "order page par search karte hai to show nahi karta, filter
  // laga kar dekhte hai to pata chalta hai ki order hai": the server search
  // only ever looked at ref_no / buyer / contact, so a PO searched by its
  // marketplace order number, SKU or tracking number found nothing even
  // though the order was right there. It also pasted the raw term into a
  // PostgREST `or=(…)` filter, where a comma/parenthesis/percent in the
  // input produces a malformed request — PostgREST answers with an error and
  // the page renders an empty list, indistinguishable from "no such order".
  // 2026-11-28 — "ye filter kaam nahi karte puri trh se": the in-table
  // "Filter…" boxes (Store Name / PO No. / Order No. …) only ever narrowed the
  // newest 300 rows this page loads, so an order older than that window matched
  // nothing even though it exists. Those filters now travel in the URL
  // (?f=<column>=<value>) and are applied to the database query itself — see
  // src/lib/orders/order-column-filters.ts for which columns map to a real
  // `orders` column. The table still filters the returned rows locally for
  // instant feedback while the request lands.
  const columnFilters = parseColumnFilters(sp.f);
  const { expression: filterExpression, matchesNothing } = buildOrderFilterExpression(q, columnFilters, {
    stores: stores ?? [],
    itemCategories: itemCategories ?? [],
    parties: parties ?? [],
  });
  if (filterExpression) query = query.or(filterExpression);
  // A filter naming a store / item / vendor that does not exist must return no
  // rows — PostgREST cannot express an empty `in.()`.
  if (matchesNothing) query = query.eq("id", "00000000-0000-0000-0000-000000000000");
  if (lateOnly) {
    query = query
      .lt("dispatch_date", todayStr)
      .not("status", "in", "(Dispatched,Delivered,Cancelled,Returned)");
  }

  // 2026-11-30 — "current year ke order nahi dikh raha": the query's error was
  // never read, so a failed request (missing Supabase key, RLS/auth problem,
  // a bad PostgREST filter) rendered an ordinary empty table — indistinguishable
  // from "there are no orders". Surface it instead of silently showing zero
  // rows.
  const { data: orders, error: ordersError, count: ordersTotalCount } = await query;
  const ordersTotal = ordersTotalCount ?? 0;
  const ordersTotalPages = Math.max(1, Math.ceil(ordersTotal / ORDER_PAGE_SIZE));
  const pageHref = (n: number) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(sp)) {
      if (key === "page" || value == null) continue;
      for (const v of Array.isArray(value) ? value : [value]) params.append(key, v);
    }
    if (n > 1) params.set("page", String(n));
    const qs = params.toString();
    return `/dashboard/orders${qs ? `?${qs}` : ""}`;
  };
  // A stale/too-large ?page= URL (e.g. after deleting orders) lands on the
  // last real page instead of showing an empty table.
  if (ordersTotal > 0 && requestedPage > ordersTotalPages) redirect(pageHref(ordersTotalPages));
  const ordersPage = Math.max(1, Math.min(requestedPage, ordersTotalPages));
  const printAllParams = new URLSearchParams();
  for (const [key, value] of Object.entries(sp)) {
    if (key === "page" || key === "ids" || value == null) continue;
    for (const v of Array.isArray(value) ? value : [value]) printAllParams.append(key, v);
  }
  printAllParams.set("all", "1");
  const printAllHref = `/dashboard/orders/print?${printAllParams.toString()}`;

  // 2026-11-23 — "add a recent-invoices list on the Orders page so older
  // invoices can be opened directly": with the separate Invoices list gone,
  // this screen is the way back to an invoice that has already been generated.
  // Read-only shortcut — viewing/printing/deleting an invoice still happens on
  // the invoice's own page.
  const recentStoreName = new Map((stores ?? []).map((s) => [s.id, s.name]));
  const { data: recentInvoices } = canInvoice
    ? await supabase
        .from("sales_invoices")
        .select(
          "id, invoice_no, master_invoice_no, invoice_date, buyer_name_address, csb_type, courier_company, store_id, invoice_currency, invoice_value_usd"
        )
        .in("company_id", effectiveCompanyIds)
        .order("created_at", { ascending: false })
        .limit(100)
    : { data: [] };

  // 2026-08-14: "sabhi order upar niche aa rahe hai to ye sabhi order me
  // aaye a2z formate me" — the list was coming out in entry_timestamp order
  // (whatever order rows were bulk-uploaded/entered in), which scatters PO/
  // RF/RG numbers around instead of reading top-to-bottom in ref_no order.
  // A plain text sort on ref_no would put "PO-A100" before "PO-A20" (string
  // comparison, not numeric), so this pulls out the prefix/number/suffix
  // pieces and compares them numerically — same idea as the natural sort
  // used for the bulk-order-upload spreadsheet.
  function refNoSortKey(ref: string | null): [string, number, number, number] {
    if (!ref) return ["", 0, 0, 0];
    const m = ref.match(/^([A-Za-z]+)-?(\d+)(?:-(\d+)\/(\d+))?/);
    if (!m) return [ref, 0, 0, 0];
    const [, prefix, num, part, total] = m;
    return [prefix, Number(num), part ? Number(part) : 0, total ? Number(total) : 0];
  }
  orders?.sort((a, b) => {
    const ka = refNoSortKey(a.ref_no);
    const kb = refNoSortKey(b.ref_no);
    if (ka[0] !== kb[0]) return ka[0].localeCompare(kb[0]);
    if (ka[1] !== kb[1]) return ka[1] - kb[1];
    if (ka[2] !== kb[2]) return ka[2] - kb[2];
    return ka[3] - kb[3];
  });

  // 2026-08-08: "YE LINK HONA CHAHIYE... SABHI CHEJE LINK RAHEGI" — reverse
  // lookup so the Orders hub itself shows which vendor Party (if any) each
  // order's item was purchased from, via Purchase Bill's now-required
  // order_id link (see documents/actions.ts's savePurchaseBill).
  const orderIds = (orders ?? []).map((o) => o.id);

  // 2026-08-17 performance fix — these queries each only depend on
  // orderIds computed above, never on each other's results, but were
  // previously awaited one at a time — a fully sequential chain of
  // round-trips on every Orders hub page load. Running them together cuts
  // that to the slowest single query instead of the sum of all of them.
  // Same empty-array short-circuit as before (skip the query entirely,
  // resolve to { data: [] }) — Promise.all accepts a plain value alongside
  // real promises just fine.
  //
  // 2026-09-04 — purchase_bills/dispatch_invoices were fetched and reduced
  // into purchasesByOrder/trackingByOrder right here; that's now
  // getOrderStatusSummaries() (src/lib/orders/order-status-summary.ts),
  // shared with the order detail page and the Orders Report so the
  // purchased-from/Purchase-Bill/delivered/tracking/freight sourcing rules
  // live in exactly one place. Run alongside the other independent queries
  // below, same Promise.all batching as before.
  //
  // 2026-09-09 — the Etsy/eBay/Amazon fee-matching queries + matching logic
  // (2026-08-13, "store par jab order aaya to kon kon si fee lagi") moved
  // into matchMarketplaceFees() (src/lib/orders/marketplace-fees.ts) so the
  // new Store Expense Report can reuse the EXACT same matching semantics
  // instead of a second hand-copied version drifting out of sync over
  // time. No behavior change here — same queries, same company scoping,
  // same normalizeOrderNo() (now imported from that shared module).
  // 2026-11-26 — an automatic Hold / Cancelled / In Production message that did
  // NOT reach the order group was only visible on the admin WhatsApp page. The
  // team works from this page, so the newest failed/skipped message per order
  // is surfaced here (the row banner) instead of being discovered later.
  const whatsappIssueRowsPromise = orderIds.length
    ? supabase
        .from("order_whatsapp_messages")
        .select("order_id, delivery_status, error_message, created_at")
        .eq("message_type", "order_status")
        .in("order_id", orderIds)
        .in("delivery_status", ["failed", "skipped"])
        .order("created_at", { ascending: false })
    : Promise.resolve({ data: [] as { order_id: string | null; delivery_status: string | null; error_message: string | null; created_at: string | null }[] });

  // 2026-11-27 (audit 3.10) — the green "✓ WA sent" badge and row tint used to
  // read orders.whatsapp_sent_at, which only the manual share button wrote — so
  // the column and the delivery log could disagree. The log is now the source,
  // and the badge keeps its ORIGINAL meaning: message_type 'order_update' is the
  // internal packing/order-details share (the one the legacy column tracked),
  // NOT the automatic status/reference-photo messages — those must not turn a
  // row green. The legacy column stays as the fallback for sends that pre-date
  // the log.
  const whatsappSentRowsPromise = orderIds.length
    ? supabase
        .from("order_whatsapp_messages")
        .select("order_id, sent_at, created_at")
        .eq("message_type", "order_update")
        .in("order_id", orderIds)
        .in("delivery_status", ["sent", "partial", "delivered", "read"])
        .order("created_at", { ascending: false })
    : Promise.resolve({ data: [] as { order_id: string | null; sent_at: string | null; created_at: string | null }[] });

  const [{ data: refunds }, marketplaceFees, statusByOrder, { data: whatsappIssueRows }, { data: whatsappSentRows }] = await Promise.all([
    orderIds.length
      ? supabase
          .from("order_refunds")
          // 2026-12-12 — the full row rides along so the Orders hub can offer
          // the same Edit / Delete as the order page (owner: "agar koi entry
          // galat ho jati hai to usko delete karne ka option bhi ho edit ka
          // option bhi ho").
          .select(
            "id, order_id, refund_amount, refund_currency, refund_date, reason, credit_note_id, refund_qty, payment_mode, reference_no, remarks, refund_basis_percent, order_value_refund_amount, shipping_refund_amount, duty_refund_amount"
          )
          .in("order_id", orderIds)
      : { data: [] },
    matchMarketplaceFees(supabase, orders ?? [], effectiveCompanyIds),
    getOrderStatusSummaries(
      supabase,
      (orders ?? []).map((o) => ({
        id: o.id,
        vendor_party_id: o.vendor_party_id,
        advance_tracking: o.advance_tracking,
        final_tracking: o.final_tracking,
      }))
    ),
    whatsappIssueRowsPromise,
    whatsappSentRowsPromise,
  ]);

  // Newest first, so the first row seen for an order is its latest attempt.
  const whatsappIssuesByOrder: Record<string, { status: string; error: string }> = {};
  for (const m of whatsappIssueRows ?? []) {
    if (!m.order_id || whatsappIssuesByOrder[m.order_id]) continue;
    whatsappIssuesByOrder[m.order_id] = {
      status: m.delivery_status ?? "",
      error: m.error_message ?? "",
    };
  }
  // Newest first, so the first row seen for an order is its latest send.
  const whatsappSentAtByOrder: Record<string, string> = {};
  for (const m of whatsappSentRows ?? []) {
    if (!m.order_id || whatsappSentAtByOrder[m.order_id]) continue;
    const at = m.sent_at ?? m.created_at;
    if (at) whatsappSentAtByOrder[m.order_id] = at;
  }
  for (const order of orders ?? []) {
    const loggedAt = whatsappSentAtByOrder[order.id];
    if (loggedAt && (!order.whatsapp_sent_at || loggedAt > order.whatsapp_sent_at)) {
      order.whatsapp_sent_at = loggedAt;
    }
  }

  const { etsyFeesByOrder, ebayFeesByOrder, amazonFeesByOrder } = marketplaceFees;

  // Pending item 2 (Hold/Cancel/Refund) — surface any refund(s) already
  // entered against each order, and whether one auto-generated a Credit
  // Note, right on the Orders hub (same "link everything" principle as
  // statusByOrder above).
  const refundsByOrder: Record<string, OrderListRefund[]> = {};
  for (const r of refunds ?? []) {
    (refundsByOrder[r.order_id] ??= []).push({
      id: r.id,
      orderId: r.order_id,
      amount: Number(r.refund_amount),
      currency: r.refund_currency,
      date: r.refund_date,
      hasCreditNote: !!r.credit_note_id,
      reason: r.reason,
      qty: r.refund_qty == null ? null : Number(r.refund_qty),
      paymentMode: r.payment_mode,
      referenceNo: r.reference_no,
      remarks: r.remarks,
      basisPercent: r.refund_basis_percent == null ? null : Number(r.refund_basis_percent),
      orderPortion: Number(r.order_value_refund_amount ?? 0),
      shipping: Number(r.shipping_refund_amount ?? 0),
      duty: Number(r.duty_refund_amount ?? 0),
    });
  }

  // 2026-08-13 — "store par jab order aaya to kon kon si fee lagi vo uske
  // store ke statement se milani padegi" (per-order fee reconciliation).
  // Matching logic itself now lives in matchMarketplaceFees() (see the
  // Promise.all above and src/lib/orders/marketplace-fees.ts) — orders
  // that aren't on a matched marketplace, or have no ledger rows yet,
  // simply get no entry in etsyFeesByOrder/ebayFeesByOrder/
  // amazonFeesByOrder.

  return (
    <div>
      {/* 2026-09-10 — "har 10-20 second me data sync hota rahe": see
          src/components/auto-refresh.tsx for what this does and why it's
          safe (pauses while typing, pauses on a hidden tab). */}
      <AutoRefresh intervalMs={300000} />
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">
            📋 Orders — {canManageOrders ? "Edit / Modify / Delete" : "Generate Invoice"}
          </h1>
        </div>
        <div className="flex shrink-0 gap-2">
          {canManageOrders && (
            <>
          {/* 2026-12-10 — prefetch off: these bulk pages and the WhatsApp
              settings were rendered on the server as soon as this page was
              opened, and that speculative work burned the free CPU limit. */}
          <Link
            href="/dashboard/orders/bulk-tracking-update"
            prefetch={false}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
          >
            🚚 Bulk Tracking Update (CSV)
          </Link>
          {/* 2026-09-13 — "Vendor Assignment me ek sath agar 100-200 po par
              ek sath party assign karna ho to kese kerenge": bulk CSV path
              beside the existing bulk tracking/upload buttons. */}
          <Link
            href="/dashboard/orders/bulk-vendor-assignment"
            prefetch={false}
            className="rounded-lg border border-teal-300 bg-teal-50 px-3 py-1.5 text-xs font-medium text-teal-700 hover:bg-teal-100"
          >
            👷 Bulk Assign Party (CSV)
          </Link>
          <Link
            href="/dashboard/orders/bulk-upload"
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
          >
            📤 Bulk Upload (CSV)
          </Link>
          {/* 2026-11-23 — the Invoices section was folded into this page; its
              bulk CSV generator moves here with it. Only shown to someone who
              can actually invoice. */}
          {canInvoice && (
            <Link
              href="/dashboard/invoices/bulk-upload"
              className="rounded-lg border border-blue-300 bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-100"
            >
              🧾 Bulk Invoice (CSV)
            </Link>
          )}
          <Link
            href="/dashboard/orders/new"
            className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-600"
          >
            + New Order
          </Link>
            </>
          )}
          {canManageWhatsApp && (
            <Link
              href="/dashboard/admin/whatsapp"
              prefetch={false}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
            >
              💬 WhatsApp Messages
            </Link>
          )}
        </div>
      </div>

      <form method="get" className="mb-4 flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-500" htmlFor="q">Search (PO / buyer / contact / AWB / SKU / email / VAT)</label>
          <input id="q" name="q" defaultValue={q} className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm outline-none focus:border-amber-500" />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-500" htmlFor="from">From</label>
          <input id="from" name="from" type="date" defaultValue={fromDate} className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm outline-none focus:border-amber-500" />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-500" htmlFor="to">To</label>
          <input id="to" name="to" type="date" defaultValue={toDate} className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm outline-none focus:border-amber-500" />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-500" htmlFor="company">Company</label>
          <select id="company" name="company" defaultValue={companyParamPresent ? companyId : employee.currentCompanyId} className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm outline-none focus:border-amber-500">
            <option value="">All</option>
            {(companies ?? []).map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-500" htmlFor="status">Status</label>
          <select id="status" name="status" defaultValue={status} className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm outline-none focus:border-amber-500">
            <option value="">All</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </div>
        <div className="flex items-center gap-1.5 pb-1.5">
          <input id="late" name="late" type="checkbox" value="1" defaultChecked={lateOnly} className="h-4 w-4 rounded border-slate-300" />
          <label htmlFor="late" className="text-xs font-medium text-red-600">⚠️ Late Orders only</label>
        </div>
        <button type="submit" className="rounded-lg bg-slate-800 px-4 py-1.5 text-sm font-semibold text-white hover:bg-slate-700">
          Filter
        </button>
        <Link href="/dashboard/orders" className="text-xs text-slate-400 underline">Clear</Link>
      </form>

      {(Object.keys(whatsappIssuesByOrder).length > 0 || canManageWhatsApp) && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <span>
            💬 Status WhatsApp: automatic Hold / Cancelled / In Production messages are sent to the company&apos;s
            order group only — never to the buyer&apos;s number.
            {Object.keys(whatsappIssuesByOrder).length > 0 && (
              <strong className="ml-1">
                {Object.keys(whatsappIssuesByOrder).length} message(s) below did not reach it.
              </strong>
            )}
          </span>
          {canManageWhatsApp && (
            <Link href="/dashboard/admin/whatsapp" prefetch={false} className="font-semibold underline">
              WhatsApp settings →
            </Link>
          )}
        </div>
      )}

      <QueryErrorBanner error={ordersError} what="Orders" />

      {ordersTotal > 0 && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600">
          <span>
            Page {ordersPage} of {ordersTotalPages} — {ordersTotal} order{ordersTotal === 1 ? "" : "s"} total
          </span>
          <div className="flex items-center gap-1.5">
            <Link
              prefetch={false}
              href={printAllHref}
              target="_blank"
              className="rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 font-medium text-amber-800 hover:bg-amber-100"
            >
              🖨 Print all {ordersTotal} matching
            </Link>
            {ordersTotalPages > 1 && ordersPage > 1 ? (
              <Link prefetch={false} href={pageHref(ordersPage - 1)} className="rounded-lg border border-slate-300 px-2.5 py-1 hover:bg-slate-50">
                ← Previous
              </Link>
            ) : (
              <span className="rounded-lg border border-slate-200 px-2.5 py-1 text-slate-300">← Previous</span>
            )}
            {ordersTotalPages > 1 && ordersPage < ordersTotalPages ? (
              <Link prefetch={false} href={pageHref(ordersPage + 1)} className="rounded-lg border border-slate-300 px-2.5 py-1 hover:bg-slate-50">
                Next →
              </Link>
            ) : (
              <span className="rounded-lg border border-slate-200 px-2.5 py-1 text-slate-300">Next →</span>
            )}
          </div>
        </div>
      )}

      <OrderListTable
        initialSearch={q}
        preservedQuery={preservedQuery}
        initialFilters={Object.fromEntries(columnFilters.map((f) => [f.key, f.value]))}
        orders={orders ?? []}
        itemCategories={itemCategories ?? []}
        sizes={sizes ?? []}
        currencies={currencies ?? []}
        parties={parties ?? []}
        companies={companies ?? []}
        stores={stores ?? []}
        canManageOrders={canManageOrders}
        canInvoice={canInvoice}
        whatsappIssues={whatsappIssuesByOrder}
        canManageWhatsApp={canManageWhatsApp}
        statuses={STATUSES}
        todayStr={todayStr}
        statusByOrder={statusByOrder}
        refundsByOrder={refundsByOrder}
        etsyFeesByOrder={etsyFeesByOrder}
        ebayFeesByOrder={ebayFeesByOrder}
        amazonFeesByOrder={amazonFeesByOrder}
      />

      {canInvoice && (
        <RecentInvoicesSection
          invoices={(recentInvoices ?? []).map((inv) => ({
            ...inv,
            storeLabel: recentStoreName.get(inv.store_id) ?? "",
          }))}
        />
      )}
    </div>
  );
}
