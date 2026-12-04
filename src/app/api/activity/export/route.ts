// 2026-12-04c (Phase 7) — CSV export of the Activity Log's current view.
//
// The Phase 1 plan's Phase 7 gate: "exports match the screen". That is
// structural here, not a claim: this route and /dashboard/admin/activity both
// call normalizeActivityQuery() (src/lib/activity/scope.ts) with the same
// query string, use the same company scope and the same 300-row limit, so the
// file cannot describe a different set of rows than the page.
//
// Auth: the same `audit_log_view` capability the screen requires — a print
// link must never be a way around the screen's permission.
import { NextResponse } from "next/server";
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { todayIST } from "@/lib/attendance/ist-date";
import { normalizeActivityQuery } from "@/lib/activity/scope";

const IST_OFFSET = "+05:30";

export async function GET(request: Request) {
  const employee = await requireCapability("audit_log_view");
  const supabase = createServiceRoleClientUnchecked();

  const url = new URL(request.url);
  const query = normalizeActivityQuery(
    {
      from: url.searchParams.get("from") ?? undefined,
      to: url.searchParams.get("to") ?? undefined,
      employee: url.searchParams.get("employee") ?? undefined,
      department: url.searchParams.get("department") ?? undefined,
      module: url.searchParams.get("module") ?? undefined,
      action: url.searchParams.get("action") ?? undefined,
    },
    { companyIds: employee.companyIds, today: todayIST() }
  );

  // Same filters, same order, same limit as the page (see its own query).
  let events = supabase
    .from("employee_activity_events")
    .select("employee_name, module, action_code, verb, entity_label, status, duration_seconds, completed_at")
    .in("company_id", query.companyIds)
    .gte("completed_at", `${query.from}T00:00:00${IST_OFFSET}`)
    .lte("completed_at", `${query.to}T23:59:59.999${IST_OFFSET}`)
    .order("completed_at", { ascending: false })
    .limit(query.limit);

  // 2026-12-04d — the department filter resolves to that department's
  // employees inside the caller's own company scope, exactly like the page does,
  // so the CSV of a department is the rows the screen shows for it.
  if (query.departmentId) {
    const { data: deptEmployees } = await supabase
      .from("employees")
      .select("id")
      .in("company_id", query.companyIds)
      .eq("department_id", query.departmentId);
    const ids = (deptEmployees ?? []).map((e) => e.id);
    events = events.in("employee_id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]);
  }
  if (query.employeeId) events = events.eq("employee_id", query.employeeId);
  if (query.module) events = events.eq("module", query.module);
  if (query.action) events = events.ilike("action_code", `%${query.action}%`);

  const { data, error } = await events;
  if (error) {
    return new Response(error.message, { status: 500 });
  }

  const header = ["Employee", "When (IST)", "Module", "Action", "Verb", "Entity", "Status", "Duration (s)"];
  const lines = [header.join(",")];
  for (const row of data ?? []) {
    lines.push(
      [
        row.employee_name,
        row.completed_at,
        row.module,
        row.action_code,
        row.verb,
        row.entity_label ?? "",
        row.status,
        row.duration_seconds ?? "",
      ]
        .map(csvCell)
        .join(",")
    );
  }

  const filename = `activity-${query.from}-to-${query.to}.csv`;
  return new NextResponse("﻿" + lines.join("\r\n"), {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      // A downloaded employee activity log is private: no shared cache.
      "Cache-Control": "private, no-store",
    },
  });
}

/** Excel-safe cell: quoted when it contains a comma, a quote or a newline. */
function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
