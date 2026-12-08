// 2026-12-02 — live employee activity stream (Phase 2 deliverable).
//
// The verifiable answer to "is every module actually tracked?": every write
// the engine observes lands here with its module, page, action, record and
// delivery status, filterable by employee / module / date. The queue-health
// strip at the top is the failure monitor — a stuck or failed outbox row is a
// number on this screen, not a silent loss.
//
// Access: same capability as the Audit Log (audit_log_view, MD/Admin). This
// is a read-only admin view; employees see their own summary on the employee
// dashboard in Phase 7, and never through this page.
import Link from "next/link";
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { addDaysToDateStr, todayIST } from "@/lib/attendance/ist-date";
import { MODULE_LABELS, type ActivityModule } from "@/lib/activity/registry";
import { exportQueryString, normalizeActivityQuery } from "@/lib/activity/scope";
import { rebuildDailyReports } from "@/lib/reports/daily";

type Search = { [key: string]: string | string[] | undefined };

const IST_OFFSET = "+05:30";

function one(value: string | string[] | undefined): string {
  return typeof value === "string" ? value : "";
}

export default async function ActivityLogPage({ searchParams }: { searchParams: Promise<Search> }) {
  const employee = await requireCapability("audit_log_view");
  const sp = await searchParams;
  const supabase = createServiceRoleClientUnchecked();

  const today = todayIST();

  // 2026-12-04c (Phase 7) — ONE normalisation shared with the CSV export
  // (src/lib/activity/scope.ts): the file is the screen, because both build
  // their query from the same function and the same query string. The company
  // scope below is the caller's own and can never be widened by a filter.
  const filters = normalizeActivityQuery(
    {
      from: one(sp.from),
      to: one(sp.to),
      employee: one(sp.employee),
      department: one(sp.department),
      module: one(sp.module),
      action: one(sp.action),
    },
    { companyIds: employee.companyIds, today }
  );
  const from = filters.from;
  const to = filters.to;
  const employeeFilter = filters.employeeId ?? "";
  const departmentFilter = filters.departmentId ?? "";
  const moduleFilter = filters.module;
  const actionFilter = filters.action;

  // 2026-12-08 — SELF-HEAL the derived daily table. The drain cron is the
  // normal writer, but on this host it was never scheduled, so the table stayed
  // empty while 4,000+ events sat in the queue. Rebuilding the shown range here
  // (idempotent upsert, capped at 31 days) means the daily reports exist the
  // first time an admin opens the screen, whatever the scheduler did.
  try {
    const rebuildFrom = from < addDaysToDateStr(to, -30) ? addDaysToDateStr(to, -30) : from;
    await rebuildDailyReports(rebuildFrom, to);
  } catch (e) {
    console.error("[activity] daily report self-heal failed", e);
  }

  const fromIso = `${from}T00:00:00${IST_OFFSET}`;
  const toIso = `${to}T23:59:59.999${IST_OFFSET}`;

  // 2026-12-04d — the department filter's employee ids are resolved from the
  // SAME caller-scoped employee list the <select> renders, so a department id
  // typed into the URL can never reach another company's employees.
  const [{ data: employees }, { data: departments }, { count: pending }, { count: failed }] = await Promise.all([
    supabase
      .from("employees")
      .select("id, name, department_id")
      .in("company_id", employee.companyIds)
      .eq("active", true)
      .order("name"),
    supabase.from("departments").select("id, name, company_id").in("company_id", employee.companyIds).order("name"),
    supabase.from("activity_event_queue").select("id", { count: "exact", head: true }).eq("status", "pending"),
    supabase.from("activity_event_queue").select("id", { count: "exact", head: true }).eq("status", "failed"),
  ]);

  const departmentEmployees = departmentFilter
    ? (employees ?? []).filter((e) => e.department_id === departmentFilter).map((e) => e.id)
    : null;
  // An empty department is an EMPTY result, not "no filter": an impossible
  // employee id keeps that honest (and never matches anything).
  const NO_EMPLOYEE_ID = "00000000-0000-0000-0000-000000000000";
  const departmentEmployeeIds = departmentEmployees
    ? departmentEmployees.length
      ? departmentEmployees
      : [NO_EMPLOYEE_ID]
    : null;

  const [{ data: events, count, error }, { data: dailyRaw }] = await Promise.all([
    (() => {
      let query = supabase
        .from("employee_activity_events")
        .select(
          "id, employee_id, employee_name, module, page_path, action_code, verb, entity_type, entity_id, entity_label, status, duration_seconds, duration_source, completed_at",
          { count: "exact" }
        )
        .in("company_id", employee.companyIds)
        .gte("completed_at", fromIso)
        .lte("completed_at", toIso)
        .order("completed_at", { ascending: false })
        .limit(filters.limit);
      if (employeeFilter) query = query.eq("employee_id", employeeFilter);
      if (departmentEmployeeIds) query = query.in("employee_id", departmentEmployeeIds);
      if (moduleFilter) query = query.eq("module", moduleFilter);
      if (actionFilter) query = query.ilike("action_code", `%${actionFilter.replace(/[%_]/g, "")}%`);
      return query;
    })(),
    // 2026-12-02 — PHASE 3: the derived daily rollup for the same range (one
    // row per employee per IST day). Rebuilt by the activity cron from the
    // events above — never typed in, so it cannot drift from the log. Same
    // department filter as the events list, so the two halves agree.
    (() => {
      let query = supabase
        .from("employee_daily_reports")
        .select(
          "id, employee_id, report_date, events_total, active_minutes, orders_created, bills_created, failures, modules, first_event_at, last_event_at, task_seconds, tasks_completed"
        )
        .in("company_id", employee.companyIds)
        .gte("report_date", from)
        .lte("report_date", to)
        .order("report_date", { ascending: false })
        .order("events_total", { ascending: false })
        .limit(200);
      if (departmentEmployeeIds) query = query.in("employee_id", departmentEmployeeIds);
      return query;
    })(),
  ]);

  const rows = (events ?? []) as {
    id: string;
    employee_name: string;
    module: string;
    page_path: string | null;
    action_code: string;
    verb: string;
    entity_type: string | null;
    entity_label: string | null;
    status: string;
    duration_seconds: number | null;
    completed_at: string;
  }[];
  const dailyRows = (dailyRaw ?? []) as {
    id: string;
    employee_id: string;
    report_date: string;
    events_total: number;
    active_minutes: number;
    // Phase 4 (2026-12-02c): task time and completions are part of the same day.
    task_seconds: number;
    tasks_completed: number;
    orders_created: number;
    bills_created: number;
    failures: number;
    modules: Record<string, number> | null;
    first_event_at: string | null;
    last_event_at: string | null;
  }[];
  const nameById = new Map((employees ?? []).map((e) => [e.id, e.name]));

  const total = count ?? rows.length;
  const distinctEmployees = new Set(rows.map((r) => r.employee_name)).size;
  const moduleOptions = Array.from(
    new Set([...rows.map((r) => r.module), ...(moduleFilter ? [moduleFilter] : [])])
  ).sort();

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">📡 Activity Log</h1>
          <p className="mt-1 text-sm text-slate-500">
            Every action the OMS captured automatically — writes across all modules, newest first. Page views are recorded
            separately and never counted as work.
          </p>
        </div>
        <div className="flex items-center gap-3 text-sm">
          {/* 2026-12-04c (Phase 7) — the CSV of THIS view: same capability,
              same scope and same filters (see /api/activity/export). */}
          <a
            href={`/api/activity/export?${exportQueryString(filters)}`}
            className="text-slate-500 hover:underline"
          >
            ⬇ CSV of this view
          </a>
          <Link href="/dashboard/admin/audit-log" className="text-slate-500 hover:underline">
            🕵️ Audit Log (who changed what) →
          </Link>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {[
          { label: "Events in range", value: total.toLocaleString("en-IN") },
          { label: "Employees active", value: String(distinctEmployees) },
          { label: "Queue pending", value: String(pending ?? 0) },
          { label: "Queue failed", value: String(failed ?? 0), warn: (failed ?? 0) > 0 },
        ].map((card) => (
          <div
            key={card.label}
            className={`rounded-lg border p-3 ${card.warn ? "border-amber-300 bg-amber-50" : "border-slate-200 bg-white"}`}
          >
            <div className="text-[11px] uppercase tracking-wide text-slate-500">{card.label}</div>
            <div className={`mt-1 text-xl font-semibold ${card.warn ? "text-amber-700" : "text-slate-900"}`}>{card.value}</div>
          </div>
        ))}
      </div>

      <form className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 bg-white p-3" method="get">
        <label className="text-xs text-slate-600">
          From
          <input type="date" name="from" defaultValue={from} max={today} className="mt-1 block rounded border border-slate-300 px-2 py-1 text-sm" />
        </label>
        <label className="text-xs text-slate-600">
          To
          <input type="date" name="to" defaultValue={to} max={today} className="mt-1 block rounded border border-slate-300 px-2 py-1 text-sm" />
        </label>
        <label className="text-xs text-slate-600">
          Employee
          <select name="employee" defaultValue={employeeFilter} className="mt-1 block min-w-40 rounded border border-slate-300 px-2 py-1 text-sm">
            <option value="">All employees</option>
            {(employees ?? []).map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
        </label>
        {/* 2026-12-04d — department filter, next to employee and date. It
            narrows to that department's employees on the caller's own company
            scope (resolved above), and the CSV link carries it unchanged. */}
        <label className="text-xs text-slate-600">
          Department
          <select name="department" defaultValue={departmentFilter} className="mt-1 block min-w-40 rounded border border-slate-300 px-2 py-1 text-sm">
            <option value="">All departments</option>
            {(departments ?? []).map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-slate-600">
          Module
          <select name="module" defaultValue={moduleFilter} className="mt-1 block min-w-40 rounded border border-slate-300 px-2 py-1 text-sm">
            <option value="">All modules</option>
            {moduleOptions.map((m) => (
              <option key={m} value={m}>
                {MODULE_LABELS[m as ActivityModule] ?? m}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-slate-600">
          Action contains
          <input
            type="text"
            name="action"
            defaultValue={actionFilter}
            placeholder="e.g. purchase_bills"
            className="mt-1 block w-44 rounded border border-slate-300 px-2 py-1 text-sm"
          />
        </label>
        <button type="submit" className="rounded bg-slate-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-800">
          Filter
        </button>
        <Link
          href="/dashboard/admin/activity"
          className="rounded border border-slate-300 px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-50"
        >
          Today
        </Link>
        <span className="ml-auto text-[11px] text-slate-400">
          Showing up to 300 rows · last {from === to ? from : `${from} → ${to}`}
        </span>
      </form>

      {error && (
        <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700">
          Could not read the activity log: {error.message}. If this says the table is missing, run{" "}
          <code className="font-mono">db/2026-12-02a-activity-events.sql</code>.
        </div>
      )}

      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-3 py-2">Time (IST)</th>
              <th className="px-3 py-2">Employee</th>
              <th className="px-3 py-2">Module</th>
              <th className="px-3 py-2">Action</th>
              <th className="px-3 py-2">Record</th>
              <th className="px-3 py-2">Page</th>
              <th className="px-3 py-2 text-right">Duration</th>
              <th className="px-3 py-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-slate-100 align-top">
                <td className="whitespace-nowrap px-3 py-1.5 font-mono text-[11px] text-slate-600">
                  {new Date(r.completed_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false })}
                </td>
                <td className="px-3 py-1.5">{r.employee_name || "—"}</td>
                <td className="whitespace-nowrap px-3 py-1.5">
                  {MODULE_LABELS[r.module as ActivityModule] ?? r.module}
                </td>
                <td className="whitespace-nowrap px-3 py-1.5 font-mono text-[11px]">{r.action_code}</td>
                <td className="px-3 py-1.5">
                  <span className="font-mono text-[11px] text-slate-500">{r.entity_type ?? "—"}</span>
                  {r.entity_label ? <span className="ml-1 text-slate-700">{r.entity_label}</span> : null}
                </td>
                <td className="max-w-52 truncate px-3 py-1.5 text-slate-500" title={r.page_path ?? ""}>
                  {r.page_path ?? "—"}
                </td>
                <td className="px-3 py-1.5 text-right text-slate-500">
                  {r.duration_seconds != null ? `${Math.round(r.duration_seconds / 60)}m` : "—"}
                </td>
                <td className="px-3 py-1.5">
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      r.status === "failed" ? "bg-red-100 text-red-700" : "bg-emerald-100 text-emerald-700"
                    }`}
                  >
                    {r.status}
                  </span>
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={8} className="px-3 py-6 text-center text-sm text-slate-500">
                  No activity captured for this filter yet. Perform any action in the OMS (create/update a record) and
                  reload — or check that <code className="font-mono">db/2026-12-02a-activity-events.sql</code> has been
                  run.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* 2026-12-02 — PHASE 3 deliverable: one derived row per employee per day. */}
      <div>
        <h2 className="text-lg font-semibold text-slate-900">📊 Daily reports</h2>
        <p className="mt-1 text-sm text-slate-500">
          One row per employee per day, rebuilt from the events above by the activity cron (it keeps today and yesterday
          fresh). &ldquo;Active&rdquo; counts distinct minutes with at least one action — it is not time spent.
        </p>
        <div className="mt-2 overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-3 py-2">Date (IST)</th>
                <th className="px-3 py-2">Employee</th>
                <th className="px-3 py-2 text-right">Actions</th>
                <th className="px-3 py-2 text-right">Active min</th>
                <th className="px-3 py-2 text-right">Task time</th>
                <th className="px-3 py-2 text-right">Tasks done</th>
                <th className="px-3 py-2 text-right">Orders</th>
                <th className="px-3 py-2 text-right">Bills</th>
                <th className="px-3 py-2 text-right">Failures</th>
                <th className="px-3 py-2">Busiest modules</th>
                <th className="px-3 py-2">First → last</th>
              </tr>
            </thead>
            <tbody>
              {dailyRows.map((r) => {
                const top = Object.entries(r.modules ?? {})
                  .sort((a, b) => b[1] - a[1])
                  .slice(0, 3);
                const hm = (iso: string | null) =>
                  iso ? new Date(iso).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
                return (
                  <tr key={r.id} className="border-t border-slate-100">
                    <td className="whitespace-nowrap px-3 py-1.5 font-mono text-[11px] text-slate-600">{r.report_date}</td>
                    <td className="px-3 py-1.5">{nameById.get(r.employee_id) ?? r.employee_id.slice(0, 8)}</td>
                    <td className="px-3 py-1.5 text-right font-medium">{r.events_total}</td>
                    <td className="px-3 py-1.5 text-right text-slate-600">{r.active_minutes}</td>
                    <td className="px-3 py-1.5 text-right text-slate-600">
                      {r.task_seconds > 0 ? `${Math.floor(r.task_seconds / 3600)}h ${Math.floor((r.task_seconds % 3600) / 60)}m` : "—"}
                    </td>
                    <td className="px-3 py-1.5 text-right">{r.tasks_completed || "—"}</td>
                    <td className="px-3 py-1.5 text-right">{r.orders_created || "—"}</td>
                    <td className="px-3 py-1.5 text-right">{r.bills_created || "—"}</td>
                    <td className={`px-3 py-1.5 text-right ${r.failures > 0 ? "font-semibold text-red-700" : "text-slate-400"}`}>
                      {r.failures || "—"}
                    </td>
                    <td className="px-3 py-1.5 text-slate-600">
                      {top.length > 0
                        ? top.map(([m, c]) => `${MODULE_LABELS[m as ActivityModule] ?? m} ${c}`).join(" · ")
                        : "—"}
                    </td>
                    <td className="whitespace-nowrap px-3 py-1.5 font-mono text-[11px] text-slate-500">
                      {hm(r.first_event_at)} → {hm(r.last_event_at)}
                    </td>
                  </tr>
                );
              })}
              {dailyRows.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-3 py-6 text-center text-sm text-slate-500">
                    No daily reports for this range yet. They are built by the activity cron after the first captured
                    actions — run <code className="font-mono">/api/cron/activity-drain</code> once to generate them.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <p className="text-[11px] text-slate-400">
        Duration is blank for a plain write on purpose — an OMS save has no measured start, and the plan forbids
        inventing one. Timers (tasks) and form-open → submit supply a real duration from Phase 3/4.
        <span className="ml-2">
          Verify a module in seconds: open the module, save one record, then filter this page by module and date{" "}
          {addDaysToDateStr(today, 0)}.
        </span>
      </p>
    </div>
  );
}
