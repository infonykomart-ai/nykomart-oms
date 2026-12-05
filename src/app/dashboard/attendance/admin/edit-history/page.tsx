// 2026-12-04d — dashboard for the new daily_log_edit_history table.
// Shows who corrected or deleted submitted Daily Work Reports, when, and what fields changed.
// Only visible to attendance_admin-capable users.
// Server Component — in src/app/ so no "use client"; App Router APIs (cookies, after) are safe here.

import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { formatISTTime } from "@/lib/attendance/timer";
import Link from "next/link";

type EditHistoryRow = {
  id: string;
  employeeName: string;
  action: "update" | "delete";
  changedFields: string[];
  changedAt: string;
};

export default async function EditHistoryPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const employee = await requireCapability("attendance_admin");
  const supabase = createServiceRoleClient();

  // Fetch the edit history joined with employee names
  const { data, error } = await supabase
    .from("daily_log_edit_history")
    .select(
      "id, employee_name, action, changed_fields, changed_at, daily_work_logs!inner(employee_id, submitted_at, category, description)"
    )
    .order("changed_at", { ascending: false })
    .limit(100);

  if (error) {
    console.error("Failed to load edit history:", error);
    return <p className="p-8 text-center text-red-500">Failed to load edit history: {error.message}</p>;
  }

  const rows = (data ?? []).map((row) => ({
    id: row.id,
    employeeName: row.employee_name || "—",
    action: row.action === "delete" ? "delete" : "update",
    changedFields: row.changed_fields ?? [],
    changedAt: row.changed_at ?? "",
  }));

  if (rows.length === 0) {
    return (
      <div className="p-8 text-center text-slate-500">
        <p>No edit history yet.</p>
        <p className="mt-2">
          Reports must first be submitted and then corrected or deleted within the
          48-hour window to generate history entries.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold text-slate-900">
          📝 Edit/Delete History
        </h1>
        <p className="text-sm text-slate-500">
          {rows.length} {"correction" + (rows.length !== 1 ? "s" : "")} {"within" + (rows.length !== 1 ? "s" : "") + " the 48-hour window"}
        </p>
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full border-collapse text-sm">
          <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-3 py-2">When (IST)</th>
              <th className="px-3 py-2">Employee</th>
              <th className="px-3 py-2">Action</th>
              <th className="px-3 py-2">Changed Fields</th>
              <th className="px-3 py-2">Report ID</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="px-3 py-1.5 text-[11px] text-slate-600">
                  {formatISTTime(row.changedAt)}
                </td>
                <td className="px-3 py-1.5 font-medium text-slate-800">
                  {row.employeeName}
                </td>
                <td className="px-3 py-1.5 text-[11px]">
                  {row.action === "delete" ? "🗑 Delete" : "✏️ Update"}
                </td>
                <td className="px-3 py-1.5 text-[11px] text-slate-500">
                  {row.changedFields.length > 0
                    ? row.changedFields.join(", ")
                    : "—"}
                </td>
                <td className="px-3 py-1.5 text-[11px] text-slate-400">
                  {row.id.slice(0, 8)}…
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-3 text-xs text-slate-400">
        <p>
          History is retained even if a report is soft-deleted (<code>deleted_at</code> is set).
          Only the <code>update_submitted_daily_log()</code> and <code>delete_submitted_daily_log()</code>
          RPCs write to this table, and only within the 48-hour window measured from the row's
          own <code>submitted_at</code>.
        </p>
      </div>

      <div className="mt-4">
        <nav aria-label="Edit history navigation">
          <Link
            href="/dashboard/attendance/admin"
            className="rounded bg-slate-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-800"
          >
            ← Back to Admin Dashboard
          </Link>
        </nav>
      </div>
    </div>
  );
}