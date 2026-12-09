// 2026-12-09a — Admin Employee Intelligence.
//
// One screen that answers four questions for a date range: who was present,
// what work was done, how good was it, and is the automation healthy. Every
// number is derived from existing tables (attendance, tasks, submissions,
// confirmed quality events). Nothing is typed in to inflate a score.
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { addDaysToDateStr, istDayOfWeek, todayIST } from "@/lib/attendance/ist-date";
import {
  COMPONENT_LABELS,
  DEFAULT_WEIGHTS,
  computeScorecard,
  weightsFromJson,
  type ScoreWeights,
} from "@/lib/intelligence/scorecard";
import { loadJobHealth } from "@/lib/intelligence/scheduler";
import { Panel, Pill, StatTile } from "../dashboard-ui";
import { addQualityEventAction, reviewReportAction, saveKpiPolicyAction } from "./actions";

const BASE = "/dashboard/attendance/admin/employee-intelligence";
const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
// Only jobs that write a scheduler_job_runs row are listed. A job with no
// recorder would always read "no run", which would be a false alarm.
const JOBS = ["activity-drain"];

type SP = { [key: string]: string | string[] | undefined };
const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");

function dateOr(value: string, fallback: string): string {
  return DATE_SHAPE.test(value) ? value : fallback;
}

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function pctText(value: number | null): string {
  return value === null ? "—" : `${value}%`;
}

export default async function EmployeeIntelligencePage({ searchParams }: { searchParams: Promise<SP> }) {
  const admin = await requireCapability("attendance_admin");
  const sp = await searchParams;
  const db = createServiceRoleClientUnchecked();

  const today = todayIST();
  const fromRaw = dateOr(one(sp.from), addDaysToDateStr(today, -6));
  const toRaw = dateOr(one(sp.to), today);
  const from = toRaw < fromRaw ? toRaw : fromRaw;
  const to = toRaw < fromRaw ? fromRaw : toRaw;
  const companyId = admin.companyIds.includes(one(sp.company)) ? one(sp.company) : admin.currentCompanyId;
  const returnTo = `${BASE}?from=${from}&to=${to}&company=${companyId}`;

  const [{ data: company }, { data: employeesRaw }, { data: companyList }] = await Promise.all([
    db.from("companies").select("id, name, weekly_off_days").eq("id", companyId).maybeSingle(),
    db
      .from("employees")
      .select("id, name, designation, department_id, date_of_joining, date_of_leaving, active")
      .eq("company_id", companyId)
      .order("name"),
    db.from("companies").select("id, name").in("id", admin.companyIds).order("name"),
  ]);
  const companyName = new Map(((companyList ?? []) as { id: string; name: string }[]).map((c) => [c.id, c.name]));

  const employees = (employeesRaw ?? []) as {
    id: string;
    name: string;
    designation: string | null;
    department_id: string | null;
    date_of_joining: string | null;
    date_of_leaving: string | null;
    active: boolean;
  }[];
  const employeeIds = employees.map((e) => e.id);
  const weeklyOff = new Set<number>(((company?.weekly_off_days as number[] | null) ?? []).map(Number));

  const [{ data: holidays }, { data: attendance }, { data: tasks }, { data: quality }, { data: submissions }, { data: policy }] =
    await Promise.all([
      db.from("holidays").select("holiday_date").or(`company_id.eq.${companyId},company_id.is.null`).gte("holiday_date", from).lte("holiday_date", to),
      employeeIds.length
        ? db
            .from("attendance")
            .select("employee_id, attendance_date, status")
            .in("employee_id", employeeIds)
            .gte("attendance_date", from)
            .lte("attendance_date", to)
        : Promise.resolve({ data: [] }),
      employeeIds.length
        ? db
            .from("tasks")
            .select("id, assigned_to_employee_id, completed_by_employee_id, status, deadline, created_at, completed_at")
            .in("assigned_to_employee_id", employeeIds)
            .gte("created_at", `${from}T00:00:00+05:30`)
            .lte("created_at", `${to}T23:59:59+05:30`)
        : Promise.resolve({ data: [] }),
      db
        .from("employee_quality_events")
        .select("id, employee_id, event_date, kind, note")
        .eq("company_id", companyId)
        .gte("event_date", from)
        .lte("event_date", to),
      db
        .from("employee_daily_report_submissions")
        .select("id, employee_id, report_date, status, employee_remarks, review_note")
        .eq("company_id", companyId)
        .gte("report_date", from)
        .lte("report_date", to),
      db
        .from("employee_kpi_policies")
        .select("weights, min_samples")
        .eq("company_id", companyId)
        .is("department_id", null)
        .eq("active", true)
        .maybeSingle(),
    ]);

  const holidayDates = new Set(((holidays ?? []) as { holiday_date: string }[]).map((h) => h.holiday_date));
  const weights: ScoreWeights = policy ? weightsFromJson(policy.weights) : DEFAULT_WEIGHTS;
  const minSamples = Number(policy?.min_samples ?? 5);
  const jobHealth = await loadJobHealth(JOBS);

  // Days that count as applicable working days for this company.
  const dayList: string[] = [];
  for (let d = from; d <= to; d = addDaysToDateStr(d, 1)) {
    if (weeklyOff.has(istDayOfWeek(d)) || holidayDates.has(d)) continue;
    if (d > today) continue;
    dayList.push(d);
  }

  const attendanceByEmployee = new Map<string, Map<string, string | null>>();
  for (const row of (attendance ?? []) as { employee_id: string; attendance_date: string; status: string | null }[]) {
    if (!attendanceByEmployee.has(row.employee_id)) attendanceByEmployee.set(row.employee_id, new Map());
    attendanceByEmployee.get(row.employee_id)!.set(row.attendance_date, row.status);
  }
  const tasksByEmployee = new Map<string, { assigned: number; completed: number; onTime: number; due: number; overdue: number }>();
  for (const t of (tasks ?? []) as {
    assigned_to_employee_id: string;
    status: string;
    deadline: string | null;
    created_at: string;
    completed_at: string | null;
  }[]) {
    const bucket = tasksByEmployee.get(t.assigned_to_employee_id) ?? { assigned: 0, completed: 0, onTime: 0, due: 0, overdue: 0 };
    bucket.assigned += 1;
    if (t.completed_at) {
      bucket.completed += 1;
      if (t.deadline) {
        bucket.due += 1;
        if (t.completed_at.slice(0, 10) <= t.deadline) bucket.onTime += 1;
      }
    } else if (t.deadline && t.deadline < today) {
      bucket.overdue += 1;
    }
    tasksByEmployee.set(t.assigned_to_employee_id, bucket);
  }
  const qualityByEmployee = new Map<string, number>();
  for (const q of (quality ?? []) as { employee_id: string; kind: string }[]) {
    if (q.kind === "correction") continue; // a verified correction is not automatically a mistake score
    qualityByEmployee.set(q.employee_id, (qualityByEmployee.get(q.employee_id) ?? 0) + 1);
  }
  const submissionsByEmployee = new Map<string, { submitted: number; returned: number }>();
  for (const s of (submissions ?? []) as { employee_id: string; status: string }[]) {
    const bucket = submissionsByEmployee.get(s.employee_id) ?? { submitted: 0, returned: 0 };
    if (s.status === "submitted" || s.status === "approved") bucket.submitted += 1;
    if (s.status === "returned") bucket.returned += 1;
    submissionsByEmployee.set(s.employee_id, bucket);
  }

  const cards = employees
    .filter((e) => e.active || (e.date_of_leaving && e.date_of_leaving >= from))
    .map((employee) => {
      const attendanceMap = attendanceByEmployee.get(employee.id) ?? new Map<string, string | null>();
      const applicable = dayList.filter((d) => {
        if (employee.date_of_joining && d < employee.date_of_joining) return false;
        if (employee.date_of_leaving && d > employee.date_of_leaving) return false;
        return true;
      });
      let leaveDays = 0;
      let presentEquiv = 0;
      for (const d of applicable) {
        const status = attendanceMap.get(d);
        if (status === "Leave") leaveDays += 1;
        if (status === "Present" || status === "Late") presentEquiv += 1;
        if (status === "Half Day") presentEquiv += 0.5;
      }
      const effectiveDays = Math.max(0, applicable.length - leaveDays);
      const task = tasksByEmployee.get(employee.id) ?? { assigned: 0, completed: 0, onTime: 0, due: 0, overdue: 0 };
      const sub = submissionsByEmployee.get(employee.id) ?? { submitted: 0, returned: 0 };
      const confirmedErrors = qualityByEmployee.get(employee.id) ?? 0;
      const verifiedRecords = task.completed + sub.submitted;

      const card = computeScorecard(
        {
          assignedTasks: task.assigned,
          completedTasks: task.completed,
          onTimeTasks: task.onTime,
          dueTasks: task.due,
          overdueOpenTasks: task.overdue,
          confirmedErrors,
          verifiedRecords,
          presentEquivDays: presentEquiv,
          applicableDays: effectiveDays,
          submittedReports: sub.submitted,
          expectedReports: effectiveDays,
        },
        weights,
        minSamples
      );
      return { employee, task, sub, confirmedErrors, leaveDays, effectiveDays, presentEquiv, card };
    });

  const ranked = cards
    .filter((c) => c.card.score !== null)
    .sort((a, b) => (b.card.score as number) - (a.card.score as number));
  const rankByEmployee = new Map(ranked.map((c, index) => [c.employee.id, index + 1]));

  const submittedReports = ((submissions ?? []) as {
    id: string;
    employee_id: string;
    report_date: string;
    status: string;
    employee_remarks: string | null;
    review_note: string | null;
  }[]).filter((s) => s.status === "submitted");
  const nameById = new Map(employees.map((e) => [e.id, e.name]));

  const notice = one(sp.notice);
  const error = one(sp.error);
  const totals = {
    people: cards.length,
    present: cards.reduce((sum, c) => sum + c.presentEquiv, 0),
    completed: cards.reduce((sum, c) => sum + c.task.completed, 0),
    overdue: cards.reduce((sum, c) => sum + c.task.overdue, 0),
    reports: cards.reduce((sum, c) => sum + c.sub.submitted, 0),
    errors: cards.reduce((sum, c) => sum + c.confirmedErrors, 0),
  };

  return (
    <div className="max-w-7xl px-4 pb-10 md:px-6">
      <div className="mb-4">
        <h1 className="text-xl font-semibold text-slate-900">Employee Intelligence</h1>
        <p className="mt-1 text-sm text-slate-500">
          Attendance, output, quality and report status for one date range. Every figure is derived; nothing here is typed in.
        </p>
      </div>

      {notice && <div className="mb-3 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{notice}</div>}
      {error && <div className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{error}</div>}

      <Panel icon="🔎" title="Filters" description="Company and date range. Scope never goes wider than your own companies.">
        <form method="get" className="flex flex-wrap items-end gap-3 text-sm">
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-slate-500">From</span>
            <input type="date" name="from" defaultValue={from} max={today} className="rounded-lg border border-slate-300 px-2 py-1.5" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-slate-500">To</span>
            <input type="date" name="to" defaultValue={to} max={today} className="rounded-lg border border-slate-300 px-2 py-1.5" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-slate-500">Company</span>
            <select name="company" defaultValue={companyId} className="rounded-lg border border-slate-300 px-2 py-1.5">
              {admin.companyIds.map((id) => (
                <option key={id} value={id}>
                  {companyName.get(id) ?? id}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="rounded-lg bg-slate-900 px-4 py-2 font-semibold text-white hover:bg-slate-800">
            Apply
          </button>
        </form>
      </Panel>

      <div className="mb-5 flex flex-wrap gap-3">
        <StatTile label="Employees" value={String(totals.people)} />
        <StatTile label="Present-equivalent days" value={String(totals.present)} />
        <StatTile label="Tasks completed" value={String(totals.completed)} />
        <StatTile label="Overdue open" value={String(totals.overdue)} />
        <StatTile label="Reports submitted" value={String(totals.reports)} />
        <StatTile label="Confirmed errors" value={String(totals.errors)} />
      </div>

      <Panel
        icon="📊"
        title="Scorecards"
        description={`Weights: ${Object.entries(COMPONENT_LABELS)
          .map(([key, label]) => `${label} ${weights[key as keyof ScoreWeights]}%`)
          .join(" · ")}. Under ${minSamples} samples shows "insufficient data" and no rank.`}
        bodyClassName="overflow-x-auto"
      >
        <table className="w-full text-left text-sm">
          <thead className="border-b border-slate-200 text-[11px] uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-3 py-2">Employee</th>
              <th className="px-3 py-2">Attendance</th>
              <th className="px-3 py-2">Tasks</th>
              <th className="px-3 py-2">Reports</th>
              <th className="px-3 py-2">Quality</th>
              <th className="px-3 py-2">Score</th>
            </tr>
          </thead>
          <tbody>
            {cards.map(({ employee, task, sub, confirmedErrors, effectiveDays, presentEquiv, card }) => (
              <tr key={employee.id} className="border-b border-slate-50 last:border-0">
                <td className="px-3 py-2">
                  <div className="font-medium text-slate-800">{employee.name}</div>
                  <div className="text-xs text-slate-400">{employee.designation ?? "—"}</div>
                </td>
                <td className="px-3 py-2 tabular-nums">
                  {presentEquiv} / {effectiveDays} day(s)
                </td>
                <td className="px-3 py-2 tabular-nums">
                  {task.completed} done / {task.assigned} assigned
                  {task.overdue > 0 && <span className="ml-1 text-xs text-rose-600">{task.overdue} overdue</span>}
                </td>
                <td className="px-3 py-2 tabular-nums">
                  {sub.submitted} / {effectiveDays}
                  {sub.returned > 0 && <span className="ml-1 text-xs text-amber-700">{sub.returned} returned</span>}
                </td>
                <td className="px-3 py-2 tabular-nums">{confirmedErrors} confirmed</td>
                <td className="px-3 py-2">
                  {card.score === null ? (
                    <span className="text-xs text-slate-400">insufficient data ({card.samples} sample(s))</span>
                  ) : (
                    <span className="font-semibold text-slate-900">
                      {card.score} · #{rankByEmployee.get(employee.id)}
                    </span>
                  )}
                  <div className="mt-0.5 flex flex-wrap gap-1">
                    {card.components
                      .filter((c) => c.value !== null)
                      .map((c) => (
                        <span key={c.key} className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                          {c.label}: {pctText(c.value)}
                        </span>
                      ))}
                  </div>
                </td>
              </tr>
            ))}
            {cards.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-sm text-slate-400">
                  No employees in this company.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Panel>

      <div className="grid gap-5 lg:grid-cols-2">
        <Panel icon="✅" title="Daily reports waiting for review" description="Only a submitted report can be approved or returned.">
          <div className="space-y-3">
            {submittedReports.map((s) => (
              <div key={s.id} className="rounded-lg border border-slate-200 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm font-medium text-slate-800">
                    {nameById.get(s.employee_id) ?? s.employee_id} · {s.report_date}
                  </div>
                  <Pill tone="sky">Submitted</Pill>
                </div>
                {s.employee_remarks && <p className="mt-1 text-xs text-slate-600">{s.employee_remarks}</p>}
                <form action={reviewReportAction} className="mt-2 flex flex-wrap items-center gap-2">
                  <input type="hidden" name="submission_id" value={s.id} />
                  <input type="hidden" name="return_to" value={returnTo} />
                  <input
                    name="note"
                    placeholder="Note (optional)"
                    className="min-w-[10rem] flex-1 rounded-lg border border-slate-300 px-2 py-1 text-xs"
                  />
                  <button name="action" value="approve" className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">
                    Approve
                  </button>
                  <button name="action" value="return" className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white">
                    Return
                  </button>
                </form>
              </div>
            ))}
            {submittedReports.length === 0 && <p className="text-sm text-slate-400">No report is waiting for review.</p>}
          </div>
        </Panel>

        <Panel
          icon="⚠️"
          title="Record a confirmed mistake"
          description="Only a mistake you have verified belongs here. A normal order update or a customer-requested change is not an error."
        >
          <form action={addQualityEventAction} className="grid gap-2 text-sm">
            <input type="hidden" name="return_to" value={returnTo} />
            <div className="grid gap-2 sm:grid-cols-2">
              <select name="employee_id" required className="rounded-lg border border-slate-300 px-2 py-1.5">
                <option value="">Choose employee</option>
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
              <input type="date" name="event_date" required max={today} defaultValue={today} className="rounded-lg border border-slate-300 px-2 py-1.5" />
              <select name="kind" required className="rounded-lg border border-slate-300 px-2 py-1.5">
                <option value="confirmed_error">Confirmed error</option>
                <option value="correction">Correction</option>
                <option value="duplicate">Duplicate entry</option>
                <option value="reopened">Reopened work</option>
                <option value="dispatch_error">Dispatch mistake</option>
              </select>
              <input name="source_table" placeholder="Source table (optional)" className="rounded-lg border border-slate-300 px-2 py-1.5" />
              <input name="source_id" placeholder="Record id / number (optional)" className="rounded-lg border border-slate-300 px-2 py-1.5" />
              <input name="note" placeholder="What was wrong (optional)" className="rounded-lg border border-slate-300 px-2 py-1.5" />
            </div>
            <button type="submit" className="justify-self-start rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white">
              Record verified mistake
            </button>
          </form>
        </Panel>
      </div>

      <div className="mt-5 grid gap-5 lg:grid-cols-2">
        <Panel icon="⏱️" title="Scheduler health" description="A job with no recent success is a problem, even when no error is logged.">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 text-[11px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-2 py-2">Job</th>
                <th className="px-2 py-2">Last run</th>
                <th className="px-2 py-2">Last success</th>
                <th className="px-2 py-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {jobHealth.map((job) => (
                <tr key={job.jobName} className="border-b border-slate-50 last:border-0">
                  <td className="px-2 py-2 font-medium text-slate-700">{job.jobName}</td>
                  <td className="px-2 py-2 text-xs text-slate-500">{fmtDate(job.lastRunAt)}</td>
                  <td className="px-2 py-2 text-xs text-slate-500">{fmtDate(job.lastSuccessAt)}</td>
                  <td className="px-2 py-2">
                    <Pill tone={job.lastStatus === "success" ? "green" : job.lastStatus === "failed" ? "red" : "slate"}>
                      {job.lastStatus ?? "no run"}
                    </Pill>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-[11px] text-slate-400">
            Runs are recorded by the cron route. Rows appear after 2026-12-09a is applied and the next run finishes.
          </p>
        </Panel>

        <Panel icon="⚖️" title="KPI weights" description="Must sum to 100. Weights are shared by every employee in this company.">
          <form action={saveKpiPolicyAction} className="grid gap-2 text-sm sm:grid-cols-2">
            <input type="hidden" name="return_to" value={returnTo} />
            <input type="hidden" name="company_id" value={companyId} />
            {(Object.keys(COMPONENT_LABELS) as (keyof ScoreWeights)[]).map((key) => (
              <label key={key} className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2">
                <span className="text-xs text-slate-600">{COMPONENT_LABELS[key]}</span>
                <input
                  type="number"
                  name={`w_${key}`}
                  min={0}
                  max={100}
                  defaultValue={weights[key]}
                  className="w-16 rounded border border-slate-300 px-2 py-1 text-right"
                />
              </label>
            ))}
            <button type="submit" className="justify-self-start rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white">
              Save weights
            </button>
          </form>
        </Panel>
      </div>
    </div>
  );
}
