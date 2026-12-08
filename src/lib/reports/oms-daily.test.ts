// 2026-12-08 — tests for the automatic OMS daily report builder.
//
// The report's whole promise is "counts that are true": orders per store and
// in dollars, purchase bills with their bill numbers, invoices counted as
// distinct rows (the dispatch flow inserts blank then fills the number),
// page views never counted as work, and a week of events paged past the
// 1,000-row REST limit. Each of those is proven here against a small fake
// Supabase client, so no live database is needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";

import { buildOmsDailyReport } from "./oms-daily";

const COMPANY = "company-1";
const OTHER_COMPANY = "company-2";
const E1 = "emp-1";
const E2 = "emp-2";
const STORE = "store-1";
const PARTY = "party-1";
const DATE = "2026-12-08";

type TestRow = Record<string, unknown>;

let seq = 0;
const nextId = () => `id-${++seq}`;

function resetIds() {
  seq = 0;
}

function event(overrides: Partial<TestRow> = {}): TestRow {
  return {
    id: nextId(),
    company_id: COMPANY,
    employee_id: E1,
    entity_type: "orders",
    entity_id: null,
    verb: "update",
    metadata: {},
    completed_at: `${DATE}T10:00:00+05:30`,
    event_source: "server_action",
    ...overrides,
  };
}

function at(date: string, time: string): string {
  return `${date}T${time}:00+05:30`;
}

// A tiny stand-in for the parts of Supabase's query builder the builder uses:
// select / eq / in / gte / lte / order / range, resolved as a thenable.
function makeClient(tables: Record<string, TestRow[]>) {
  return {
    from(table: string) {
      const state = {
        rows: tables[table] ?? [],
        eqs: [] as [string, unknown][],
        ins: [] as [string, unknown[]][],
        gtes: [] as [string, string][],
        ltes: [] as [string, string][],
        offset: 0,
        limit: Number.POSITIVE_INFINITY,
      };

      const run = () => {
        const rows = state.rows.filter(
          (row) =>
            state.eqs.every(([col, v]) => row[col] === v) &&
            state.ins.every(([col, values]) => values.includes(row[col])) &&
            state.gtes.every(([col, v]) => String(row[col]) >= v) &&
            state.ltes.every(([col, v]) => String(row[col]) <= v)
        );
        const page = rows.slice(state.offset, state.offset + state.limit);
        return { data: page, error: null };
      };

      const q = {
        select: () => q,
        eq: (col: string, v: unknown) => {
          state.eqs.push([col, v]);
          return q;
        },
        in: (col: string, values: unknown[]) => {
          state.ins.push([col, values]);
          return q;
        },
        gte: (col: string, v: string) => {
          state.gtes.push([col, v]);
          return q;
        },
        lte: (col: string, v: string) => {
          state.ltes.push([col, v]);
          return q;
        },
        order: () => q,
        range: (from: number, to: number) => {
          state.offset = from;
          state.limit = to - from + 1;
          return q;
        },
        then: (onFulfilled?: ((value: unknown) => unknown) | null, onRejected?: ((reason: unknown) => unknown) | null) =>
          Promise.resolve(run()).then(onFulfilled, onRejected),
      };
      return q;
    },
  } as unknown as SupabaseClient;
}

function baseTables(overrides: Record<string, TestRow[]> = {}): Record<string, TestRow[]> {
  return {
    employees: [{ id: E1, name: "Asha", designation: "Ops", company_id: COMPANY }],
    stores: [{ id: STORE, name: "Amazon Arts", company_id: COMPANY }],
    orders: [],
    purchase_bills: [],
    parties: [],
    dispatch_invoices: [],
    sales_invoices: [],
    employee_activity_events: [],
    employee_work_sessions: [],
    ...overrides,
  };
}

test("counts one day of OMS work: orders per store + USD, bills, finance, invoices, bookings, tracking", async () => {
  resetIds();
  const tables = baseTables({
    orders: [
      { id: "o-1", store_id: STORE, order_value_usd: 100, ref_no: "PO-9" },
      { id: "o-2", store_id: STORE, order_value_usd: 250.5, ref_no: "PO-10" },
      { id: "o-3", store_id: null, order_value_usd: 150, ref_no: null },
    ],
    purchase_bills: [{ id: "p-1", vendor_invoice_no: "VB-1", total_amount: 1000, vendor_party_id: PARTY }],
    parties: [{ id: PARTY, name: "Rug Co" }],
    dispatch_invoices: [{ id: "i-1", invoice_no: "INV-1", order_id: "o-1" }],
    employee_activity_events: [
      event({ entity_type: "orders", entity_id: "o-1", verb: "create", completed_at: at(DATE, "09:31") }),
      event({ entity_type: "orders", entity_id: "o-2", verb: "update", metadata: { fields: ["advance_tracking"] } }),
      event({
        entity_type: "orders",
        entity_id: "o-3",
        verb: "update",
        metadata: { fields: ["weight_kg", "length_cm"] },
      }),
      event({ entity_type: "purchase_bills", entity_id: "p-1", verb: "create" }),
      // An invoice is inserted blank, then its number is written by an update —
      // both events are the SAME invoice and must count once.
      event({ entity_type: "dispatch_invoices", entity_id: "i-1", verb: "create" }),
      event({ entity_type: "dispatch_invoices", entity_id: "i-1", verb: "update", metadata: { fields: ["invoice_no"] } }),
      event({ entity_type: "bill_pass_register", entity_id: "b-1", verb: "create" }),
      event({ entity_type: "courier_shipments", entity_id: "c-1", verb: "create" }),
      event({ entity_type: "order_shipments", entity_id: "s-1", verb: "update", metadata: { fields: ["awb_no"] } }),
      // Page views are not work.
      event({ entity_type: "orders", entity_id: "o-2", verb: "update", event_source: "page_view" }),
      // Another company's events never enter this report.
      event({ entity_type: "orders", entity_id: "o-2", verb: "update", company_id: OTHER_COMPANY }),
      // A system event with no employee is not anyone's work.
      event({ entity_type: "orders", entity_id: "o-2", verb: "update", employee_id: null }),
    ],
    employee_work_sessions: [
      { employee_id: E1, company_id: COMPANY, started_at: at(DATE, "09:30"), last_seen_at: at(DATE, "18:00") },
    ],
  });

  const report = await buildOmsDailyReport(makeClient(tables), {
    companyIds: [COMPANY],
    date: DATE,
  });

  assert.equal(report.employees.length, 1);
  const row = report.employees[0];
  assert.equal(row.name, "Asha");

  const c = row.current;
  assert.equal(c.ordersCreated, 1, "only the create event creates an order");
  assert.equal(c.ordersUpdated, 2, "page_view, other-company and system events excluded");
  assert.equal(c.orderUsd, 500.5, "distinct orders touched, summed once each");
  assert.equal(c.purchaseBills, 1);
  assert.equal(c.purchaseBillValue, 1000);
  assert.equal(c.sentToFinance, 1);
  assert.equal(c.invoices, 1, "blank insert + number update is one invoice");
  assert.equal(c.bookings, 1);
  assert.equal(c.trackingUpdates, 2, "order tracking field + shipment AWB");
  assert.equal(c.weightDimUpdates, 1);

  assert.deepEqual(c.stores, [
    { name: "Amazon Arts", orders: 2 },
    { name: "Unassigned store", orders: 1 },
  ]);
  assert.deepEqual(c.purchaseBillNos, ["VB-1"]);
  assert.deepEqual(c.missingBillNos, []);
  assert.deepEqual(c.parties, [{ name: "Rug Co", bills: 1 }]);
  assert.deepEqual(c.invoiceNos, ["INV-1"]);
  assert.deepEqual(c.poRefs, ["PO-9"], "dispatch invoice PO comes from its order ref_no");

  // Login/last-seen come from the session heartbeat, not an invented timer.
  assert.equal(c.loginAt, at(DATE, "09:30"));
  assert.equal(c.lastSeenAt, at(DATE, "18:00"));
});

test("bill without a number is reported, and an invoice update that is not a number is not an invoice", async () => {
  resetIds();
  const tables = baseTables({
    purchase_bills: [{ id: "p-40404040", vendor_invoice_no: "  ", total_amount: 50, vendor_party_id: null }],
    dispatch_invoices: [{ id: "i-2", invoice_no: "INV-SHOULD-NOT-COUNT", order_id: null }],
    employee_activity_events: [
      event({ entity_type: "purchase_bills", entity_id: "p-40404040", verb: "create" }),
      event({ entity_type: "dispatch_invoices", entity_id: "i-2", verb: "update", metadata: { fields: ["weight_kg"] } }),
    ],
    employee_work_sessions: [
      { employee_id: E1, company_id: COMPANY, started_at: at(DATE, "10:00"), last_seen_at: at(DATE, "11:00") },
    ],
  });

  const report = await buildOmsDailyReport(makeClient(tables), { companyIds: [COMPANY], date: DATE });
  const c = report.employees[0].current;

  assert.deepEqual(c.purchaseBillNos, []);
  assert.equal(c.missingBillNos.length, 1);
  assert.deepEqual(c.parties, [{ name: "Unknown party", bills: 1 }]);
  assert.equal(c.invoices, 0, "a weight/dimension update is not an invoice action");
  assert.equal(c.weightDimUpdates, 1);
});

test("baseline averages only the previous active days and its deltas are percentages of that average", async () => {
  resetIds();
  const day1 = "2026-12-06";
  const day2 = "2026-12-07";
  const orderUpdate = (day: string, entityId: string) =>
    event({ entity_type: "orders", entity_id: entityId, verb: "update", completed_at: at(day, "10:00") });

  const tables = baseTables({
    orders: [
      { id: "o-a", store_id: STORE, order_value_usd: 10 },
      { id: "o-b", store_id: STORE, order_value_usd: 10 },
      { id: "o-c", store_id: STORE, order_value_usd: 10 },
      { id: "o-d", store_id: STORE, order_value_usd: 10 },
      { id: "o-e", store_id: STORE, order_value_usd: 10 },
      { id: "o-f", store_id: STORE, order_value_usd: 10 },
    ],
    employee_activity_events: [
      orderUpdate(day1, "o-a"),
      orderUpdate(day1, "o-b"),
      orderUpdate(day2, "o-c"),
      orderUpdate(day2, "o-d"),
      orderUpdate(day2, "o-e"),
      orderUpdate(day2, "o-f"),
      orderUpdate(DATE, "o-a"),
      orderUpdate(DATE, "o-b"),
      // 2026-12-01 is outside the six-day window (2026-12-02 .. today) and
      // must not dilute the average.
      orderUpdate("2026-12-01", "o-c"),
    ],
    employee_work_sessions: [
      { employee_id: E1, company_id: COMPANY, started_at: at(DATE, "09:00"), last_seen_at: at(DATE, "17:00") },
    ],
  });

  const report = await buildOmsDailyReport(makeClient(tables), { companyIds: [COMPANY], date: DATE });
  const row = report.employees[0];

  assert.equal(row.current.ordersUpdated, 2);
  assert.ok(row.baseline);
  assert.equal(row.baseline.days, 2, "only days with activity in the last 6 days");
  assert.equal(row.baseline.ordersUpdated, 3, "(2 + 4) / 2");

  // 2 today vs 3/day average = 33% down — a real number, not a feeling.
  const deltaPct = Math.round(((row.current.ordersUpdated - row.baseline.ordersUpdated) / row.baseline.ordersUpdated) * 100);
  assert.equal(deltaPct, -33);
});

test("more than 1,000 events are paged, not silently truncated at the REST limit", async () => {
  resetIds();
  const events: TestRow[] = [];
  for (let i = 0; i < 1250; i += 1) {
    events.push(event({ entity_type: "orders", entity_id: "o-1", verb: "update" }));
  }

  const tables = baseTables({
    orders: [{ id: "o-1", store_id: STORE, order_value_usd: 2 }],
    employee_activity_events: events,
    employee_work_sessions: [
      { employee_id: E1, company_id: COMPANY, started_at: at(DATE, "09:00"), last_seen_at: at(DATE, "19:00") },
    ],
  });

  const report = await buildOmsDailyReport(makeClient(tables), { companyIds: [COMPANY], date: DATE });
  const c = report.employees[0].current;

  assert.equal(c.ordersUpdated, 1250);
  assert.equal(c.orderUsd, 2, "one distinct order is valued once, however many updates it had");
});

test("employee filter limits the report and idle employees are counted, not listed", async () => {
  resetIds();
  const tables = baseTables({
    employees: [
      { id: E1, name: "Asha", designation: "Ops", company_id: COMPANY },
      { id: E2, name: "Bilal", designation: "Ops", company_id: COMPANY },
      { id: "emp-3", name: "Chitra", designation: "Ops", company_id: COMPANY },
    ],
    orders: [{ id: "o-1", store_id: STORE, order_value_usd: 10 }],
    employee_activity_events: [
      event({ employee_id: E1, entity_type: "orders", entity_id: "o-1", verb: "update" }),
      event({ employee_id: E2, entity_type: "orders", entity_id: "o-1", verb: "update" }),
    ],
    employee_work_sessions: [
      { employee_id: E2, company_id: COMPANY, started_at: at(DATE, "10:00"), last_seen_at: at(DATE, "12:00") },
    ],
  });

  const filtered = await buildOmsDailyReport(makeClient(tables), {
    companyIds: [COMPANY],
    date: DATE,
    employeeIds: [E2],
  });
  assert.deepEqual(
    filtered.employees.map((r) => r.name),
    ["Bilal"]
  );

  const all = await buildOmsDailyReport(makeClient(tables), { companyIds: [COMPANY], date: DATE });
  assert.deepEqual(
    all.employees.map((r) => r.name).sort(),
    ["Asha", "Bilal"]
  );
  assert.equal(all.idleEmployees, 1, "Chitra had no action and no session");
});
