import Link from "next/link";
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { todayIST, addDaysToDateStr } from "@/lib/attendance/ist-date";
import { formatDuration, workedSeconds } from "@/lib/attendance/timer";
import { summarizeProductivity, MIN_SAMPLES, type ProductivityUnit } from "@/lib/reports/productivity";

// 2026-12-04b (Phase 6) — Productivity: like-for-like comparison.
//
// The Phase 1 plan's Phase 6 gate: "Comparisons restrict to comparable
// tasks, hide trends under 5 samples, and exclude cancelled work; a
// hand-checked 7-day example matches the UI."
//
// Every rule lives in src/lib/reports/productivity.ts (pure, unit-tested);
// this page only fetches the units and prints what that library returns:
//
//   * a task's category is its comparison key — a Rug 4x6 never meets a
//     kurti order in the same average;
//   * worked seconds = time_spent_seconds − break_seconds (Phase 5), floored
//     at 0 — never the gross timer, so a long lunch cannot look like output;
//   * cancelled tasks are excluded and counted on screen, never averaged in;
//   * under 5 completed tasks the row prints "insufficient data" instead of
//     an average and a trend.
//
// Last 7 IST days against the 7 before them — the same honest window as the
// gate's hand-checked example.
const currentFrom = (today: string) => addDaysToDateStr(today, -6);
const previousFrom = (today: string) => addDaysToDateStr(today, -13);
const previousTo = (today: string) => addDaysToDateStr(today, -7);

const IST = "+05:30";
const dayStart = (date: string) => `${date}T00:00:00${IST}`;
const dayEnd = (date: string) => `${date}T23:59:59.999${IST}`;

export default async function ProductivityReportPage() {
  // Same `reports` capability as every other hub report — a read-only
  // team-performance view, not payroll or HR admin.
  const employee = await requireCapability("reports");
  // Unchecked client: tasks.cancelled_at is in db/schema.sql (2026-12-02c) but
  // not in the generated Database types yet, so the typed client rejects the
  // column. Every query below is still scoped to employee.companyIds.
  const supabase = createServiceRoleClientUnchecked();
  const today = todayIST();
  const curFrom = currentFrom(today);
  const prevFrom = previousFrom(today);
  const prevTo = previousTo(today);

  // Service-role read (next to every other derived report read) but always
  // scoped to the companies this login can access.
  const [{ data: completed }, { data: cancelled }] = await Promise.all([
    supabase
      .from("tasks")
      .select("id, category, time_spent_seconds, break_seconds, completed_at")
      .in("company_id", employee.companyIds)
      .not("completed_at", "is", null)
      .gte("completed_at", dayStart(prevFrom))
      .lte("completed_at", dayEnd(today)),
    supabase
      .from("tasks")
      .select("id, category, cancelled_at")
      .in("company_id", employee.companyIds)
      .not("cancelled_at", "is", null)
      .gte("cancelled_at", dayStart(prevFrom))
      .lte("cancelled_at", dayEnd(today)),
  ]);

  const current: ProductivityUnit[] = [];
  const previous: ProductivityUnit[] = [];

  type TaskRow = {
    category: string | null;
    time_spent_seconds: number | null;
    break_seconds: number | null;
    completed_at: string | null;
  };
  type CancelledRow = { category: string | null; cancelled_at: string | null };

  for (const task of (completed ?? []) as TaskRow[]) {
    if (!task.completed_at) continue;
    const unit: ProductivityUnit = {
      key: (task.category ?? "").trim() || "Uncategorised",
      // Phase 5: worked = timer total minus the breaks taken inside it.
      seconds: workedSeconds(task.time_spent_seconds ?? 0, task.break_seconds ?? 0),
    };
    if (Date.parse(task.completed_at) >= Date.parse(dayStart(curFrom))) {
      current.push(unit);
    } else {
      previous.push(unit);
    }
  }

  // A cancelled task is never part of a figure — it is counted on screen so
  // the exclusion is visible rather than silent.
  for (const task of (cancelled ?? []) as CancelledRow[]) {
    if (!task.cancelled_at) continue;
    if (Date.parse(task.cancelled_at) < Date.parse(dayStart(curFrom))) continue;
    current.push({
      key: (task.category ?? "").trim() || "Uncategorised",
      seconds: 0,
      cancelled: true,
    });
  }

  const summary = summarizeProductivity(current, previous);

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">⚖️ Productivity</h1>
          <p className="mt-1 text-sm text-slate-500">
            Worked time per completed task, compared like-for-like: {curFrom} → {today} against{" "}
            {prevFrom} → {prevTo}. Worked = timer − breaks.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3 text-sm">
          <Link href="/dashboard/reports/performance" className="text-slate-500 hover:underline">
            Performance &amp; KPIs
          </Link>
          <Link href="/dashboard/reports" className="text-slate-500 hover:underline">
            ← Back to Reports
          </Link>
        </div>
      </div>

      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <p className="text-xs text-slate-500">
          Under {MIN_SAMPLES} completed tasks a row shows <strong>insufficient data</strong> — no
          average and no trend is invented from a handful of tasks.
          {summary.excludedCancelled > 0 &&
            ` ${summary.excludedCancelled} cancelled task(s) excluded.`}
          {summary.excludedUnmeasured > 0 &&
            ` ${summary.excludedUnmeasured} unmeasured task(s) excluded.`}
        </p>

        {summary.groups.length === 0 ? (
          <p className="mt-3 text-sm text-slate-400">
            No completed tasks in this window yet — nothing to compare.
          </p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
                  <th className="px-2 py-2 font-medium">Task category</th>
                  <th className="px-2 py-2 font-medium">Completed</th>
                  <th className="px-2 py-2 font-medium">Avg worked</th>
                  <th className="px-2 py-2 font-medium">Total worked</th>
                  <th className="px-2 py-2 font-medium">vs previous 7 days</th>
                </tr>
              </thead>
              <tbody>
                {summary.groups.map((group) => (
                  <tr key={group.key} className="border-b border-slate-100">
                    <td className="px-2 py-2 text-slate-800">{group.key}</td>
                    <td className="px-2 py-2 text-slate-700">{group.samples}</td>
                    <td className="px-2 py-2 text-slate-900">
                      {group.sufficient ? formatDuration(group.avgSeconds) : "insufficient data"}
                    </td>
                    <td className="px-2 py-2 text-slate-600">{formatDuration(group.totalSeconds)}</td>
                    <td className="px-2 py-2">
                      {group.trendPct === null ? (
                        <span className="text-slate-400">insufficient data</span>
                      ) : (
                        <span
                          className={
                            group.trendPct < 0
                              ? "font-medium text-emerald-700"
                              : group.trendPct > 0
                                ? "font-medium text-rose-600"
                                : "text-slate-500"
                          }
                        >
                          {group.trendPct > 0 ? "+" : ""}
                          {group.trendPct}%
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-3 text-xs text-slate-400">
          A negative trend means less worked time per task (faster). Only tasks in the same category
          are ever averaged together, and a cancelled task is never part of any figure.
        </p>
      </div>
    </div>
  );
}
