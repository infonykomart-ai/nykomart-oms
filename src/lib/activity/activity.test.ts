// 2026-12-02 — tests for the Phase 2 activity capture layer.
//
// These cover the parts that can silently corrupt the picture if wrong:
// table → module mapping, which writes produce an event, and — most
// importantly — that the observer can NEVER change or fail a business write.
import assert from "node:assert/strict";
import test from "node:test";
import { moduleForPath, moduleForTable } from "./registry";
import { observeServiceClient, pagePathFromReferer, type ActivityActor } from "./observe";
import type { ActivityEventInput } from "./record";

type FakeState = { verb: string | null; payload: unknown; filters: [string, unknown][] };

function makeClient(responder: (table: string, state: FakeState) => { data: unknown; error: unknown }) {
  const calls: string[] = [];
  const client = {
    from(table: string) {
      const state: FakeState = { verb: null, payload: null, filters: [] };
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.insert = (payload: unknown) => {
        state.verb = "create";
        state.payload = payload;
        calls.push(`${table}.insert`);
        return chain();
      };
      builder.update = (payload: unknown) => {
        state.verb = "update";
        state.payload = payload;
        calls.push(`${table}.update`);
        return chain();
      };
      builder.delete = () => {
        state.verb = "delete";
        calls.push(`${table}.delete`);
        return chain();
      };
      builder.upsert = (payload: unknown) => {
        state.verb = "upsert";
        state.payload = payload;
        return chain();
      };
      builder.eq = (column: string, value: unknown) => {
        state.filters.push([column, value]);
        return chain();
      };
      builder.select = () => chain();
      builder.single = () => chain();
      builder.maybeSingle = () => chain();
      builder.then = (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
        Promise.resolve(responder(table, state)).then(onFulfilled, onRejected);
      return builder;
    },
    calls,
  };
  return client;
}

const actor: ActivityActor = {
  employeeId: "emp-1",
  employeeName: "Test Employee",
  companyId: "company-1",
  pagePath: "/dashboard/orders/new",
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const ok = () => ({ data: [{ id: "row-1", ref_no: "RG-1001" }], error: null });

test("maps business tables to modules and refuses plumbing tables", () => {
  assert.equal(moduleForTable("orders"), "orders");
  assert.equal(moduleForTable("order_shipments"), "shipping");
  assert.equal(moduleForTable("purchase_bills"), "documents");
  assert.equal(moduleForTable("bill_pass_register_payments"), "bill_payment");
  assert.equal(moduleForTable("inventory_stock_entries"), "inventory");
  assert.equal(moduleForTable("leave_requests"), "hr");
  assert.equal(moduleForTable("b2b_sales_orders"), "b2b");

  // Never tracked: logs of other events, timers, sync bookkeeping.
  assert.equal(moduleForTable("audit_log"), null);
  assert.equal(moduleForTable("entry_errors"), null);
  assert.equal(moduleForTable("task_daily_time_log"), null);
  assert.equal(moduleForTable("employee_activity_events"), null);
  assert.equal(moduleForTable("some_future_table"), null);
});

test("maps dashboard paths to modules", () => {
  assert.equal(moduleForPath("/dashboard/orders/new"), "orders");
  assert.equal(moduleForPath("/dashboard/documents"), "documents");
  assert.equal(moduleForPath("/dashboard/attendance/admin/daily-report"), "hr");
  assert.equal(moduleForPath("/dashboard/admin/permissions"), "admin");
});

test("page path is taken from the referer, query stripped", () => {
  assert.equal(pagePathFromReferer("https://oms.example.com/dashboard/orders?x=1"), "/dashboard/orders");
  assert.equal(pagePathFromReferer(null), null);
  assert.equal(pagePathFromReferer("not a url"), null);
});

test("a successful insert produces exactly one event with the right shape", async () => {
  const client = makeClient(ok);
  const events: ActivityEventInput[] = [];
  const observed = observeServiceClient(client, {
    resolveActor: async () => actor,
    record: async (event) => {
      events.push(event);
    },
  });

  const result = await (observed as unknown as {
    from: (t: string) => {
      insert: (p: unknown) => { select: (c: string) => { single: () => Promise<unknown> } };
    };
  })
    .from("orders")
    .insert({ ref_no: "RG-1001" })
    .select("id")
    .single();

  await tick();
  assert.deepEqual(result, { data: [{ id: "row-1", ref_no: "RG-1001" }], error: null });
  assert.equal(events.length, 1);
  assert.equal(events[0].module, "orders");
  assert.equal(events[0].actionCode, "orders.create");
  assert.equal(events[0].verb, "create");
  assert.equal(events[0].entityId, "row-1");
  assert.equal(events[0].entityLabel, "RG-1001");
  assert.equal(events[0].employeeId, "emp-1");
  assert.equal(events[0].pagePath, "/dashboard/orders/new");
  assert.equal(events[0].durationSource, "none");
});

test("a failed write produces no event", async () => {
  const client = makeClient(() => ({ data: null, error: { message: "duplicate key" } }));
  const events: ActivityEventInput[] = [];
  const observed = observeServiceClient(client, { resolveActor: async () => actor, record: async (e) => void events.push(e) });

  await (observed as unknown as { from: (t: string) => { insert: (p: unknown) => Promise<unknown> } })
    .from("orders")
    .insert({ ref_no: "RG-1001" });
  await tick();
  assert.equal(events.length, 0);
});

test("reads never produce an event", async () => {
  const client = makeClient(ok);
  const events: ActivityEventInput[] = [];
  const observed = observeServiceClient(client, { resolveActor: async () => actor, record: async (e) => void events.push(e) });

  await (observed as unknown as { from: (t: string) => { select: (c: string) => Promise<unknown> } }).from("orders").select("id");
  await tick();
  assert.equal(events.length, 0);
});

test("untracked tables pass straight through", async () => {
  const client = makeClient(ok);
  const events: ActivityEventInput[] = [];
  const observed = observeServiceClient(client, { resolveActor: async () => actor, record: async (e) => void events.push(e) });

  await (observed as unknown as { from: (t: string) => { insert: (p: unknown) => Promise<unknown> } })
    .from("audit_log")
    .insert({ action: "x" });
  await tick();
  assert.equal(events.length, 0);
});

test("a signed-out request records nothing", async () => {
  const client = makeClient(ok);
  const events: ActivityEventInput[] = [];
  const observed = observeServiceClient(client, { resolveActor: async () => null, record: async (e) => void events.push(e) });

  await (observed as unknown as { from: (t: string) => { insert: (p: unknown) => Promise<unknown> } })
    .from("orders")
    .insert({ ref_no: "RG-1" });
  await tick();
  assert.equal(events.length, 0);
});

test("a crashing sink still returns the write result unchanged", async () => {
  const client = makeClient(ok);
  const observed = observeServiceClient(client, {
    resolveActor: async () => actor,
    record: async () => {
      throw new Error("activity table missing");
    },
  });

  const result = await (observed as unknown as { from: (t: string) => { insert: (p: unknown) => Promise<unknown> } })
    .from("orders")
    .insert({ ref_no: "RG-1" });
  await tick();
  assert.deepEqual(result, { data: [{ id: "row-1", ref_no: "RG-1001" }], error: null });
});

test("delete uses the id filter when the row is not returned", async () => {
  const client = makeClient(() => ({ data: null, error: null }));
  const events: ActivityEventInput[] = [];
  const observed = observeServiceClient(client, { resolveActor: async () => actor, record: async (e) => void events.push(e) });

  await (observed as unknown as {
    from: (t: string) => { delete: () => { eq: (c: string, v: unknown) => Promise<unknown> } };
  })
    .from("purchase_bills")
    .delete()
    .eq("id", "bill-9");
  await tick();
  assert.equal(events.length, 1);
  assert.equal(events[0].actionCode, "documents.delete");
  assert.equal(events[0].entityId, "bill-9");
});
