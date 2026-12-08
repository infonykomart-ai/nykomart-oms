// 2026-12-08 — AUTOMATIC employee daily report from the OMS core fields.
//
// Why this exists: Phase 3's employee_daily_reports row answers "how many
// actions", not "what business work was done". A manager needs the day in OMS
// terms — orders updated and for which store / how many dollars, purchase
// bills entered with their bill numbers and which went to Finance, invoices and
// their PO references, bookings, tracking and weight/dimension updates — with
// the same figures for the previous days so "improvement" is a number and not
// a feeling.
//
// Honesty rules (same as the activity engine):
//   • page views are excluded; only server actions count as work;
//   • a plain save has no measured duration, so "time" here is active minutes
//     (distinct minutes with an action) plus login → last-seen from the
//     session heartbeat, never an invented timer;
//   • every list is capped and every "value" is a sum of the rows the events
//     actually touched, so a deleted record never inflates the day.
import type { SupabaseClient } from "@supabase/supabase-js";
import { addDaysToDateStr, istDateFromInstant } from "@/lib/attendance/ist-date";

const IST = "+05:30";
const dayStart = (date: string) => `${date}T00:00:00${IST}`;
const dayEnd = (date: string) => `${date}T23:59:59.999${IST}`;

const WEIGHT_DIM_FIELDS = [
  "weight_kg",
  "length_cm",
  "width_cm",
  "height_cm",
  "dimension_length",
  "dimension_width",
  "dimension_unit",
  "shipping_weight_kg",
  "volumetric_weight",
  "length_value",
  "width_value",
];
const TRACKING_FIELDS = ["advance_tracking", "final_tracking", "awb_no", "tracking_no"];

export type OmsDayMetrics = {
  activeMinutes: number;
  ordersCreated: number;
  ordersUpdated: number;
  orderUsd: number;
  purchaseBills: number;
  purchaseBillValue: number;
  sentToFinance: number;
  invoices: number;
  bookings: number;
  trackingUpdates: number;
  weightDimUpdates: number;
};

export type OmsDayDetail = OmsDayMetrics & {
  date: string;
  loginAt: string | null;
  lastSeenAt: string | null;
  firstActionAt: string | null;
  lastActionAt: string | null;
  stores: { name: string; orders: number }[];
  parties: { name: string; bills: number }[];
  purchaseBillNos: string[];
  missingBillNos: string[];
  invoiceNos: string[];
  poRefs: string[];
};

export type OmsBaseline = OmsDayMetrics & { days: number };

export type EmployeeOmsDay = {
  employeeId: string;
  name: string;
  designation: string;
  current: OmsDayDetail;
  baseline: OmsBaseline | null;
};

export type OmsDailyReport = {
  date: string;
  from: string;
  to: string;
  employees: EmployeeOmsDay[];
  idleEmployees: number;
};

type EventRow = {
  employee_id: string | null;
  entity_type: string | null;
  entity_id: string | null;
  verb: string;
  metadata: Record<string, unknown> | null;
  completed_at: string;
};

type Bucket = {
  minutes: Set<string>;
  firstActionAt: string | null;
  lastActionAt: string | null;
  ordersCreated: number;
  ordersUpdated: number;
  purchaseBills: number;
  sentToFinance: number;
  bookings: number;
  trackingUpdates: number;
  weightDimUpdates: number;
  orderIds: Set<string>;
  purchaseIds: Set<string>;
  invoiceIds: Set<string>;
};

function emptyBucket(): Bucket {
  return {
    minutes: new Set(),
    firstActionAt: null,
    lastActionAt: null,
    ordersCreated: 0,
    ordersUpdated: 0,
    purchaseBills: 0,
    sentToFinance: 0,
    bookings: 0,
    trackingUpdates: 0,
    weightDimUpdates: 0,
    orderIds: new Set(),
    purchaseIds: new Set(),
    invoiceIds: new Set(),
  };
}

function fieldList(metadata: Record<string, unknown> | null): string[] {
  const fields = metadata && (metadata as { fields?: unknown }).fields;
  return Array.isArray(fields) ? fields.filter((f): f is string => typeof f === "string") : [];
}

function touches(fields: string[], wanted: string[]): boolean {
  return fields.some((field) => wanted.includes(field));
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function bucketOf(map: Map<string, Map<string, Bucket>>, employeeId: string, day: string): Bucket {
  let byDay = map.get(employeeId);
  if (!byDay) {
    byDay = new Map();
    map.set(employeeId, byDay);
  }
  let bucket = byDay.get(day);
  if (!bucket) {
    bucket = emptyBucket();
    byDay.set(day, bucket);
  }
  return bucket;
}

/** A day's counts from one bucket, before the detail joins. */
function rawMetrics(bucket: Bucket): OmsDayMetrics {
  return {
    activeMinutes: bucket.minutes.size,
    ordersCreated: bucket.ordersCreated,
    ordersUpdated: bucket.ordersUpdated,
    orderUsd: 0,
    purchaseBills: bucket.purchaseBills,
    purchaseBillValue: 0,
    sentToFinance: bucket.sentToFinance,
    // Count DISTINCT invoice rows, not events: the dispatch flow inserts a
    // blank row and writes its number in a later update.
    invoices: bucket.invoiceIds.size,
    bookings: bucket.bookings,
    trackingUpdates: bucket.trackingUpdates,
    weightDimUpdates: bucket.weightDimUpdates,
  };
}

type SessionRow = { employee_id: string; started_at: string; last_seen_at: string | null };

// Supabase's REST API returns at most 1,000 rows per request, so a week of
// events (thousands) MUST be paged. Without this the report would quietly
// undercount — the worst kind of wrong number.
async function fetchEventRows(
  supabase: SupabaseClient,
  companyIds: string[],
  from: string,
  to: string
): Promise<EventRow[]> {
  const PAGE = 1000;
  const rows: EventRow[] = [];
  for (let offset = 0; offset < 20000; offset += PAGE) {
    const { data, error } = await supabase
      .from("employee_activity_events")
      .select("id, employee_id, entity_type, entity_id, verb, metadata, completed_at")
      .in("company_id", companyIds)
      .eq("event_source", "server_action")
      .gte("completed_at", dayStart(from))
      .lte("completed_at", dayEnd(to))
      .order("completed_at")
      .order("id")
      .range(offset, offset + PAGE - 1);
    if (error || !data || data.length === 0) break;
    rows.push(...(data as EventRow[]));
    if (data.length < PAGE) break;
  }
  return rows;
}

async function fetchSessionRows(
  supabase: SupabaseClient,
  companyIds: string[],
  date: string
): Promise<SessionRow[]> {
  const PAGE = 1000;
  const rows: SessionRow[] = [];
  for (let offset = 0; offset < 10000; offset += PAGE) {
    const { data, error } = await supabase
      .from("employee_work_sessions")
      .select("employee_id, started_at, last_seen_at")
      .in("company_id", companyIds)
      .gte("started_at", dayStart(date))
      .lte("started_at", dayEnd(date))
      .order("started_at")
      .range(offset, offset + PAGE - 1);
    if (error || !data || data.length === 0) break;
    rows.push(...(data as SessionRow[]));
    if (data.length < PAGE) break;
  }
  return rows;
}

const BASELINE_KEYS: (keyof OmsDayMetrics)[] = [
  "activeMinutes",
  "ordersCreated",
  "ordersUpdated",
  "orderUsd",
  "purchaseBills",
  "purchaseBillValue",
  "sentToFinance",
  "invoices",
  "bookings",
  "trackingUpdates",
  "weightDimUpdates",
];

/**
 * Builds the automatic daily report for one IST date (plus up to six previous
 * days as the "improvement" baseline). Company-scoped by the caller.
 */
export async function buildOmsDailyReport(
  supabase: SupabaseClient,
  options: {
    companyIds: string[];
    date: string;
    employeeId?: string | null;
    /** Attendance-style "few employees" filter (intersected with the caller's scope). */
    employeeIds?: string[] | null;
    baselineDays?: number;
  }
): Promise<OmsDailyReport> {
  const { companyIds, date } = options;
  const baselineDays = Math.min(Math.max(options.baselineDays ?? 6, 0), 13);
  const from = addDaysToDateStr(date, -baselineDays);

  const [{ data: employeeRows }, { data: storeRows }, events, sessions] = await Promise.all([
    supabase.from("employees").select("id, name, designation").in("company_id", companyIds).order("name"),
    supabase.from("stores").select("id, name").in("company_id", companyIds),
    fetchEventRows(supabase, companyIds, from, date),
    fetchSessionRows(supabase, companyIds, date),
  ]);

  const employees = (employeeRows ?? []) as { id: string; name: string; designation: string | null }[];
  const storeName = new Map(((storeRows ?? []) as { id: string; name: string }[]).map((s) => [s.id, s.name]));

  // ---- pass 1: one bucket per employee per IST day --------------------------
  const byEmployee = new Map<string, Map<string, Bucket>>();
  const allOrderIds = new Set<string>();
  const allPurchaseIds = new Set<string>();
  const allInvoiceIds = new Set<string>();

  for (const event of events) {
    if (!event.employee_id) continue;
    const day = istDateFromInstant(event.completed_at);
    const bucket = bucketOf(byEmployee, event.employee_id, day);

    bucket.minutes.add(event.completed_at.slice(0, 16));
    if (!bucket.firstActionAt || event.completed_at < bucket.firstActionAt) bucket.firstActionAt = event.completed_at;
    if (!bucket.lastActionAt || event.completed_at > bucket.lastActionAt) bucket.lastActionAt = event.completed_at;

    const fields = fieldList(event.metadata);
    const type = event.entity_type ?? "";

    if (type === "orders") {
      if (event.verb === "create") bucket.ordersCreated += 1;
      if (event.verb === "update") bucket.ordersUpdated += 1;
      if (event.entity_id) {
        bucket.orderIds.add(event.entity_id);
        allOrderIds.add(event.entity_id);
      }
      if (event.verb === "update" && touches(fields, TRACKING_FIELDS)) bucket.trackingUpdates += 1;
      if (event.verb === "update" && touches(fields, WEIGHT_DIM_FIELDS)) bucket.weightDimUpdates += 1;
    } else if (type === "purchase_bills") {
      if (event.verb === "create") bucket.purchaseBills += 1;
      if (event.entity_id) {
        bucket.purchaseIds.add(event.entity_id);
        allPurchaseIds.add(event.entity_id);
      }
    } else if (type === "bill_pass_register") {
      if (event.verb === "create") bucket.sentToFinance += 1;
    } else if (type === "dispatch_invoices" || type === "sales_invoices") {
      // An invoice row can be inserted blank and have its number written by a
      // later update (the dispatch flow upserts), so count DISTINCT invoice
      // rows touched, not create events, and only when the row is a real
      // invoice action (create, or an update that fills invoice no/date).
      if (event.entity_id) {
        const isInvoiceAction =
          event.verb === "create" ||
          (event.verb === "update" && (fields.includes("invoice_no") || fields.includes("invoice_date")));
        if (isInvoiceAction) {
          bucket.invoiceIds.add(event.entity_id);
          allInvoiceIds.add(event.entity_id);
        }
      }
      if (event.verb === "update" && touches(fields, WEIGHT_DIM_FIELDS)) bucket.weightDimUpdates += 1;
    } else if (type === "courier_shipments") {
      if (event.verb === "create") bucket.bookings += 1;
    } else if (type === "order_shipments") {
      if (event.verb === "update") bucket.trackingUpdates += 1;
      if (event.verb === "update" && touches(fields, WEIGHT_DIM_FIELDS)) bucket.weightDimUpdates += 1;
    }
  }

  // ---- detail rows for the ids the events touched ---------------------------
  const orderDetail = new Map<string, { store_id: string | null; order_value_usd: number | null }>();
  for (const group of chunks([...allOrderIds], 150)) {
    const { data } = await supabase.from("orders").select("id, store_id, order_value_usd").in("id", group);
    for (const row of (data ?? []) as { id: string; store_id: string | null; order_value_usd: number | null }[]) {
      orderDetail.set(row.id, { store_id: row.store_id, order_value_usd: row.order_value_usd });
    }
  }

  const purchaseDetail = new Map<
    string,
    { vendor_invoice_no: string | null; total_amount: number | null; vendor_party_id: string | null }
  >();
  const partyIds = new Set<string>();
  for (const group of chunks([...allPurchaseIds], 150)) {
    const { data } = await supabase
      .from("purchase_bills")
      .select("id, vendor_invoice_no, total_amount, vendor_party_id")
      .in("id", group);
    for (const row of (data ?? []) as {
      id: string;
      vendor_invoice_no: string | null;
      total_amount: number | null;
      vendor_party_id: string | null;
    }[]) {
      purchaseDetail.set(row.id, {
        vendor_invoice_no: row.vendor_invoice_no,
        total_amount: row.total_amount,
        vendor_party_id: row.vendor_party_id,
      });
      if (row.vendor_party_id) partyIds.add(row.vendor_party_id);
    }
  }

  const partyName = new Map<string, string>();
  for (const group of chunks([...partyIds], 150)) {
    const { data } = await supabase.from("parties").select("id, name").in("id", group);
    for (const row of (data ?? []) as { id: string; name: string | null }[]) {
      if (row.name) partyName.set(row.id, row.name);
    }
  }

  // Invoices are two shapes: dispatch invoices point at an order (PO = ref_no),
  // sales invoices carry their own invoice number.
  const invoiceNos = new Map<string, string>();
  const invoiceOrderIds = new Map<string, string>();
  for (const group of chunks([...allInvoiceIds], 150)) {
    const [{ data: dispatch }, { data: sales }] = await Promise.all([
      supabase.from("dispatch_invoices").select("id, invoice_no, order_id").in("id", group),
      supabase.from("sales_invoices").select("id, invoice_no").in("id", group),
    ]);
    for (const row of (dispatch ?? []) as { id: string; invoice_no: string | null; order_id: string | null }[]) {
      if (row.invoice_no) invoiceNos.set(row.id, row.invoice_no);
      if (row.order_id) invoiceOrderIds.set(row.id, row.order_id);
    }
    for (const row of (sales ?? []) as { id: string; invoice_no: string | null }[]) {
      if (row.invoice_no) invoiceNos.set(row.id, row.invoice_no);
    }
  }

  // The PO for a dispatch invoice is its order's ref_no; fetch those orders in
  // one batch. Every invoice order must be queried, including ones already in
  // orderDetail — that map holds store/value only, never ref_no.
  const poById = new Map<string, string>();
  const invoiceOrderIdList = [...new Set(invoiceOrderIds.values())];
  for (const group of chunks(invoiceOrderIdList, 150)) {
    const { data } = await supabase.from("orders").select("id, ref_no").in("id", group);
    for (const row of (data ?? []) as { id: string; ref_no: string | null }[]) {
      if (row.ref_no) poById.set(row.id, row.ref_no);
    }
  }

  // ---- sessions: login and last-seen for the selected day -------------------
  const sessionsByEmployee = new Map<string, { loginAt: string | null; lastSeenAt: string | null }>();
  for (const row of sessions) {
    const seen = row.last_seen_at ?? row.started_at;
    const entry = sessionsByEmployee.get(row.employee_id) ?? { loginAt: null, lastSeenAt: null };
    if (!entry.loginAt || row.started_at < entry.loginAt) entry.loginAt = row.started_at;
    if (!entry.lastSeenAt || seen > entry.lastSeenAt) entry.lastSeenAt = seen;
    sessionsByEmployee.set(row.employee_id, entry);
  }

  // ---- assemble each employee's current day + baseline ----------------------
  const result: EmployeeOmsDay[] = [];
  let idleEmployees = 0;

  for (const employee of employees) {
    if (options.employeeId && employee.id !== options.employeeId) continue;
    if (options.employeeIds?.length && !options.employeeIds.includes(employee.id)) continue;
    const byDay = byEmployee.get(employee.id);
    const currentBucket = byDay?.get(date);

    if (!currentBucket && !sessionsByEmployee.has(employee.id)) {
      idleEmployees += 1;
      continue;
    }

    const build = (bucket: Bucket): OmsDayMetrics => {
      const metrics = rawMetrics(bucket);
      let usd = 0;
      for (const id of bucket.orderIds) {
        const order = orderDetail.get(id);
        if (!order) continue;
        usd += Number(order.order_value_usd ?? 0);
      }
      metrics.orderUsd = Math.round(usd * 100) / 100;
      let billValue = 0;
      for (const id of bucket.purchaseIds) {
        const bill = purchaseDetail.get(id);
        if (bill) billValue += Number(bill.total_amount ?? 0);
      }
      metrics.purchaseBillValue = Math.round(billValue * 100) / 100;
      return metrics;
    };

    const empty = emptyBucket();
    const current = build(currentBucket ?? empty);
    const session = sessionsByEmployee.get(employee.id);
    const firstActionAt = currentBucket?.firstActionAt ?? null;
    const lastActionAt = currentBucket?.lastActionAt ?? null;

    const storeCounts = new Map<string, number>();
    for (const id of currentBucket?.orderIds ?? []) {
      const order = orderDetail.get(id);
      if (!order) continue;
      const name = (order.store_id && storeName.get(order.store_id)) || "Unassigned store";
      storeCounts.set(name, (storeCounts.get(name) ?? 0) + 1);
    }

    const billNos: string[] = [];
    const missing: string[] = [];
    const partyCounts = new Map<string, number>();
    for (const id of currentBucket?.purchaseIds ?? []) {
      const bill = purchaseDetail.get(id);
      if (!bill) continue;
      if (bill.vendor_invoice_no?.trim()) billNos.push(bill.vendor_invoice_no.trim());
      else missing.push(id.slice(0, 8));
      const party = (bill.vendor_party_id && partyName.get(bill.vendor_party_id)) || "Unknown party";
      partyCounts.set(party, (partyCounts.get(party) ?? 0) + 1);
    }

    const dayInvoiceNos: string[] = [];
    const dayPoRefs: string[] = [];
    for (const id of currentBucket?.invoiceIds ?? []) {
      const no = invoiceNos.get(id);
      if (no) dayInvoiceNos.push(no);
      const orderId = invoiceOrderIds.get(id);
      if (orderId) {
        const po = poById.get(orderId) ?? undefined;
        if (po) dayPoRefs.push(po);
      }
    }

    // Baseline: the employee's previous days that actually had activity, so a
    // weekly off does not drag the average down to zero.
    const baselineDaysList = [...(byDay ?? new Map<string, Bucket>()).entries()]
      .filter(([day]) => day < date && day >= from)
      .sort(([a], [b]) => (a < b ? -1 : 1));

    let baseline: OmsBaseline | null = null;
    if (baselineDaysList.length > 0) {
      const sums: Record<string, number> = {};
      for (const key of BASELINE_KEYS) sums[key] = 0;
      for (const [, bucket] of baselineDaysList) {
        const metrics = build(bucket);
        for (const key of BASELINE_KEYS) sums[key] += metrics[key];
      }
      const days = baselineDaysList.length;
      baseline = { days } as OmsBaseline;
      for (const key of BASELINE_KEYS) baseline[key] = Math.round((sums[key] / days) * 100) / 100;
    }

    result.push({
      employeeId: employee.id,
      name: employee.name,
      designation: employee.designation ?? "",
      current: {
        ...current,
        date,
        loginAt: session?.loginAt ?? firstActionAt,
        lastSeenAt: session?.lastSeenAt ?? lastActionAt,
        firstActionAt,
        lastActionAt,
        stores: [...storeCounts.entries()]
          .map(([name, orders]) => ({ name, orders }))
          .sort((a, b) => b.orders - a.orders),
        parties: [...partyCounts.entries()]
          .map(([name, bills]) => ({ name, bills }))
          .sort((a, b) => b.bills - a.bills),
        purchaseBillNos: [...new Set(billNos)].sort(),
        missingBillNos: missing,
        invoiceNos: [...new Set(dayInvoiceNos)].sort(),
        poRefs: [...new Set(dayPoRefs)].sort(),
      },
      baseline,
    });
  }

  result.sort((a, b) => {
    const actions = (row: EmployeeOmsDay) =>
      row.current.ordersCreated +
      row.current.ordersUpdated +
      row.current.purchaseBills +
      row.current.invoices +
      row.current.bookings +
      row.current.sentToFinance;
    return actions(b) - actions(a) || a.name.localeCompare(b.name);
  });

  return { date, from, to: date, employees: result, idleEmployees };
}
