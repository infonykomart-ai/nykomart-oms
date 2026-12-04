import test from "node:test";
import assert from "node:assert/strict";
import { fireOrderStatusChanged } from "./engine";
import type { createServiceRoleClient } from "@/lib/supabase/server";
import type { OrderStatusChangedEvent } from "./types";

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

type Rule = {
  id: string;
  company_id: string | null;
  conditions: unknown;
  actions: unknown;
};

type Chain = {
  select: () => Chain;
  eq: (column: string, value: unknown) => Chain;
  order: () => Chain;
  limit: () => Chain;
  maybeSingle: () => Promise<{ data: unknown; error: null }>;
  insert: (payload: Record<string, unknown>) => Promise<{ error: null }>;
  update: (payload: Record<string, unknown>) => {
    eq: (column: string, value: unknown) => Promise<{ error: null }>;
  };
  then: (resolve: (value: unknown) => unknown) => unknown;
};

/**
 * Minimal fake of the service-role client the engine calls: the rules select
 * is thenable (fireEvent awaits it), every other call is a plain promise,
 * and everything the engine writes is recorded so a fire is countable.
 */
function fakeClient(rules: Rule[]) {
  const calls = {
    ruleQueries: 0,
    orderUpdates: [] as { id: string; payload: Record<string, unknown> }[],
    logInserts: [] as Record<string, unknown>[],
    ruleUpdates: [] as { id: string; payload: Record<string, unknown> }[],
  };

  function from(table: string) {
    let updated = false;

    const chain: Chain = {
      select: () => chain,
      eq: () => chain,
      order: () => chain,
      limit: () => chain,
      maybeSingle: async () => ({
        data: table === "orders" ? { remark: null } : { fire_count: null },
        error: null,
      }),
      insert: async (payload: Record<string, unknown>) => {
        calls.logInserts.push(payload);
        return { error: null };
      },
      update: (payload: Record<string, unknown>) => {
        updated = true;
        return {
          eq: async (_column: string, value: unknown) => {
            const id = String(value);
            if (table === "orders") calls.orderUpdates.push({ id, payload });
            else calls.ruleUpdates.push({ id, payload });
            return { error: null };
          },
        };
      },
      then: (resolve: (value: unknown) => unknown) => {
        if (table === "automation_rules" && !updated) {
          calls.ruleQueries += 1;
          return resolve({ data: rules, error: null });
        }
        return resolve({ data: null, error: null });
      },
    };
    return chain;
  }

  return { client: { from } as unknown as ServiceClient, calls };
}

function collect() {
  const scheduled: Array<() => Promise<void>> = [];
  return { scheduled, schedule: (task: () => Promise<void>) => scheduled.push(task) };
}

const transition: OrderStatusChangedEvent = {
  orderId: "o1",
  companyId: "c1",
  refNo: "PO-1052",
  oldStatus: "Pending",
  newStatus: "Hold",
};

test("a real transition fires each matching rule exactly once", async () => {
  const { client, calls } = fakeClient([
    { id: "r1", company_id: null, conditions: [], actions: [{ type: "add_remark", value: "Hold flagged" }] },
    // Scoped to another company — the event is for c1, so this one must stay
    // untouched: one fire per matching rule, not one fire per rule row.
    { id: "r2", company_id: "c2", conditions: [], actions: [{ type: "add_remark", value: "Other company" }] },
  ]);
  const { scheduled, schedule } = collect();

  fireOrderStatusChanged(client, transition, schedule);
  assert.equal(scheduled.length, 1, "one status change = one scheduled fire");

  // Nothing is written before the scheduled task runs. Counted, not compared
  // with `[]`: node's deepEqual is an assertion signature and would narrow the
  // recorded arrays to `never[]` for the rest of the test.
  assert.equal(calls.orderUpdates.length, 0, "no order write before the fire runs");
  assert.equal(calls.logInserts.length, 0, "no log before the fire runs");

  await scheduled[0]();

  assert.equal(calls.ruleQueries, 1);
  assert.equal(calls.orderUpdates.length, 1, "the action ran once");
  assert.deepEqual(calls.orderUpdates.map((u) => u.id), ["o1"]);
  assert.match(String(calls.orderUpdates[0].payload.remark), /^\[Auto .+\] Hold flagged$/);

  assert.equal(calls.logInserts.length, 1, "one log row per fire");
  assert.deepEqual(Object.keys(calls.logInserts[0]).sort(), ["detail", "order_id", "result", "rule_id"]);
  assert.equal(calls.logInserts[0].rule_id, "r1");
  assert.equal(calls.logInserts[0].order_id, "o1");
  assert.equal(calls.logInserts[0].result, "applied");
  assert.equal(calls.logInserts[0].detail, null);

  assert.deepEqual(calls.ruleUpdates.map((u) => u.id), ["r1"]);
  assert.equal(calls.ruleUpdates[0].payload.fire_count, 1);
  assert.ok(calls.ruleUpdates[0].payload.last_fired_at);
});

test("saving the same status again schedules nothing", async () => {
  const { client, calls } = fakeClient([
    { id: "r1", company_id: null, conditions: [], actions: [{ type: "set_tag", value: "held" }] },
  ]);
  const { scheduled, schedule } = collect();

  fireOrderStatusChanged(client, { ...transition, oldStatus: "Hold", newStatus: "Hold" }, schedule);

  assert.equal(scheduled.length, 0);
  assert.equal(calls.ruleQueries, 0);
  assert.equal(calls.orderUpdates.length, 0);
  assert.equal(calls.logInserts.length, 0);
  assert.equal(calls.ruleUpdates.length, 0);
});

test("an order with no previous status is not a transition", async () => {
  const { client, calls } = fakeClient([
    { id: "r1", company_id: null, conditions: [], actions: [{ type: "set_tag", value: "held" }] },
  ]);
  const { scheduled, schedule } = collect();

  fireOrderStatusChanged(client, { ...transition, oldStatus: "" }, schedule);

  assert.equal(scheduled.length, 0);
  assert.equal(calls.ruleQueries, 0);
  assert.equal(calls.logInserts.length, 0);
});
