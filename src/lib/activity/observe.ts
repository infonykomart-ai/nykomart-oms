// 2026-12-02 — the central capture point for Phase 2.
//
// WHY HERE: every privileged write in this OMS goes through the service-role
// Supabase client (createServiceRoleClient / createServiceRoleClientUnchecked
// in src/lib/supabase/server.ts) from a capability-checked server action or
// route handler. There are 824 server actions and 66 route handlers; editing
// every one of them by hand would be both enormous and impossible to verify.
// Wrapping the CLIENT gives exactly one integration point instead, and it
// captures the physical table + verb that actually changed.
//
// SAFETY CONTRACT (this must never break a business write):
//   • Unlisted tables (see registry.ts NEVER_TRACK + prefix allowlist) are
//     returned untouched — internal logs, queues and timers produce no event.
//   • The proxy only OBSERVES. Results, errors and chaining are passed
//     through unchanged; nothing is rewritten, retried or delayed.
//   • A failed query logs nothing (no phantom activity for an action that
//     did not happen).
//   • Any error in the observer itself is caught and console.error'd.
//   • Employee identity comes from the request session (getAuthedEmployee,
//     already memoized per request), never from the browser. So an action
//     that was never authenticated produces no event.
//
// KNOWN LIMIT (honest): writes done inside a Postgres function (supabase
// .rpc(...)) are invisible to this layer. The few actions that mutate through
// RPCs (e.g. the ebay order-status RPC) will be given an explicit
// recordActivityEvent() call in the module pass of Phase 2.
import { after } from "next/server";
import { moduleForTable, type ActivityModule } from "./registry";
import { recordActivityEvent, type ActivityEventInput, type ActivityVerb } from "./record";

type WriteVerb = Extract<ActivityVerb, "create" | "update" | "delete">;

type WriteState = {
  table: string;
  verb: WriteVerb | null;
  payload: unknown;
  idFromFilter: string | null;
};

export type ActivityActor = {
  employeeId: string;
  employeeName: string;
  companyId: string | null;
  pagePath: string | null;
};

export type ObserveOptions = {
  /** Resolve the acting employee + current page. Injectable for tests. */
  resolveActor?: () => Promise<ActivityActor | null>;
  /** Event sink. Injectable for tests. */
  record?: (event: ActivityEventInput) => Promise<void>;
};

const MUTATORS = new Set(["insert", "update", "upsert", "delete"]);
const VERB_OF: Record<string, WriteVerb> = { insert: "create", upsert: "create", update: "update", delete: "delete" };

// Columns that make a row readable in a log without a join — first match wins.
const LABEL_KEYS = [
  "ref_no",
  "invoice_no",
  "vendor_invoice_no",
  "cn_no",
  "vendor_cn_no",
  "debit_note_no",
  "voucher_no",
  "challan_no",
  "awb_no",
  "name",
  "title",
  "description",
  "work_description",
];
const ORDER_KEYS = ["order_id"];
const SKU_KEYS = ["sku", "sku_code"];
const PO_KEYS = ["po_ref", "po_no", "order_ref", "ref_no"];

function pickString(source: Record<string, unknown> | null | undefined, keys: string[]): string | null {
  if (!source) return null;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number") return String(value);
  }
  return null;
}

/** "/dashboard/orders/new?x=1" -> "/dashboard/orders/new" */
export function pagePathFromReferer(referer: string | null | undefined): string | null {
  if (!referer) return null;
  try {
    const url = new URL(referer);
    return url.pathname || null;
  } catch {
    return null;
  }
}

/**
 * The real actor resolver: the signed-in employee (already resolved once per
 * request by requireCapability/getAuthedEmployee) plus the page that sent the
 * request. Dynamic imports on purpose — src/lib/supabase/server.ts imports
 * this file, and require-capability.ts imports that module, so a static
 * import here would create a module cycle.
 */
async function resolveRequestActor(): Promise<ActivityActor | null> {
  try {
    const [{ getAuthedEmployee }, { headers }] = await Promise.all([
      import("@/lib/auth/require-capability"),
      import("next/headers"),
    ]);
    const employee = await getAuthedEmployee();
    const headerList = await headers();
    return {
      employeeId: employee.id,
      employeeName: employee.name,
      companyId: employee.currentCompanyId,
      pagePath: pagePathFromReferer(headerList.get("referer")),
    };
  } catch {
    // Not signed in (webhook/cron/public route), or called outside a request.
    return null;
  }
}

function wrapBuilder(builder: unknown, table: string, module: ActivityModule, opts: ObserveOptions): unknown {
  const state: WriteState = { table, verb: null, payload: null, idFromFilter: null };

  // 2026-12-02 — the write's OWN completion instant, captured synchronously
  // inside .then(). The event insert itself is deferred (after()), so taking
  // the timestamp at insert time put two actions of the same request out of
  // order in the log (observed in the Phase 2 acceptance run: create, delete,
  // update). This keeps the log ordered and the timing honest.
  const afterWrite = async (result: unknown, observedAt: string) => {
    try {
      if (!state.verb) return;
      const res = result as { data?: unknown; error?: unknown } | null;
      if (!res || res.error) return;

      const row = Array.isArray(res.data) ? (res.data[0] as Record<string, unknown> | undefined) : (res.data as Record<string, unknown> | null);
      const payload = state.payload && typeof state.payload === "object" ? (state.payload as Record<string, unknown>) : null;
      const entityId =
        (row && typeof row.id === "string" ? row.id : null) ??
        (payload && typeof payload.id === "string" ? payload.id : null) ??
        state.idFromFilter;

      const actor = await (opts.resolveActor ?? resolveRequestActor)();
      if (!actor) return;

      const sink = opts.record ?? recordActivityEvent;
      await sink({
        eventKey: crypto.randomUUID(),
        module,
        actionCode: `${module}.${state.verb}`,
        verb: state.verb,
        employeeId: actor.employeeId,
        employeeName: actor.employeeName,
        companyId: actor.companyId,
        pagePath: actor.pagePath,
        entityType: table,
        entityId,
        entityLabel: pickString(row, LABEL_KEYS) ?? pickString(payload, LABEL_KEYS),
        orderId: pickString(row, ORDER_KEYS) ?? pickString(payload, ORDER_KEYS),
        poRef: pickString(payload, PO_KEYS) ?? pickString(row, PO_KEYS),
        sku: pickString(row, SKU_KEYS) ?? pickString(payload, SKU_KEYS),
        // A plain OMS save has no measured start — saying so is the point.
        durationSource: "none",
        completedAt: observedAt,
        metadata: {
          table,
          ...(state.verb === "update" && payload ? { fields: Object.keys(payload).slice(0, 25) } : {}),
        },
      });
    } catch (err) {
      console.error("[activity] observer failed", err);
    }
  };

  const wrap = (target: object): object =>
    new Proxy(target, {
      get(t, prop) {
        if (prop === "then") {
          // Awaiting the builder is what actually runs the query. We keep the
          // exact same thenable contract and only peek at the result.
          return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            (t as unknown as Promise<unknown>).then(
              (value) => {
                // after() runs the write AFTER the response is sent, so the
                // employee's action never waits for logging — while still
                // being guaranteed to run in the request's lifecycle even on
                // a serverless function that freezes right after responding.
                // Outside a request (unit tests, build) it throws and we run
                // immediately instead.
                const observedAt = new Date().toISOString();
                try {
                  after(() => afterWrite(value, observedAt));
                } catch {
                  void afterWrite(value, observedAt);
                }
                return onFulfilled ? onFulfilled(value) : value;
              },
              onRejected
            );
        }

        const value = Reflect.get(t, prop, t);
        if (typeof value !== "function") return value;

        const key = String(prop);
        if (MUTATORS.has(key)) {
          return (...args: unknown[]) => {
            state.verb = VERB_OF[key] ?? "update";
            state.payload = args[0] ?? null;
            const out = (value as (...a: unknown[]) => unknown).apply(t, args);
            return out && typeof out === "object" ? wrap(out) : out;
          };
        }
        if (key === "eq") {
          return (...args: unknown[]) => {
            if (args[0] === "id" && args[1] != null) state.idFromFilter = String(args[1]);
            const out = (value as (...a: unknown[]) => unknown).apply(t, args);
            return out && typeof out === "object" ? wrap(out) : out;
          };
        }

        return (...args: unknown[]) => {
          const out = (value as (...a: unknown[]) => unknown).apply(t, args);
          // Query builders are chainable and thenable; plain values (e.g.
          // `.throwOnError()` results) are returned as-is.
          return out && typeof out === "object" && typeof (out as { then?: unknown }).then === "function" ? wrap(out) : out;
        };
      },
    });

  return wrap(builder as object);
}

/**
 * Returns a client that behaves byte-for-byte like the one passed in, except
 * that successful writes to tracked tables emit one activity event.
 */
export function observeServiceClient<C extends object>(client: C, opts: ObserveOptions = {}): C {
  try {
    return new Proxy(client, {
      get(target, prop) {
        if (prop === "from") {
          return (table: string) => {
            const tableModule = moduleForTable(table);
            const builder = (target as unknown as { from: (t: string) => unknown }).from(table);
            if (!tableModule || !builder || typeof builder !== "object") return builder;
            return wrapBuilder(builder, table, tableModule, opts);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as C;
  } catch (err) {
    // A proxy failure must never cost functionality — fall back to raw client.
    console.error("[activity] could not observe service client", err);
    return client;
  }
}
