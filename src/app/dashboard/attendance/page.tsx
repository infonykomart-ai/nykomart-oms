import { requireCapability } from "@/lib/auth/require-capability";
import { createClient, createServiceRoleClient, createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { tolerateMissingColumnRead } from "@/lib/db/missing-column";
import type { EmployeeRow } from "@/lib/db/employee-row";
import { todayIST, addDaysToDateStr, daysInMonth, datesInMonth, istDayOfWeek } from "@/lib/attendance/ist-date";
import { categorizeMonth, summarizeCategories, type DayCategory } from "@/lib/attendance/payroll";
import { computeDayStatus } from "@/lib/attendance/day-status";
import { carryOverPendingDailyLogs } from "@/lib/attendance/carry-over";
import { materializeWorkPlanTemplatesForToday } from "@/lib/attendance/work-plan-templates";
import { formatDuration, formatISTTime } from "@/lib/attendance/timer";
import { attendanceDayBounds, reconcileDay, reconcileWorkedDays } from "@/lib/attendance/work-session";
import { shortReportText } from "@/lib/reports/short-text";
import { EXPECTED_WORK_MINUTES, ANOMALY_THRESHOLD_MINUTES, OFFICE_START_LABEL, OFFICE_END_LABEL, formatHM, compareToExpected, expectedWorkMinutesFromPunchIn, expectedWorkMinutesForPunchIn, istMinutesOfDay, type WorkHoursVerdict } from "@/lib/attendance/work-hours";
import {
  attendanceScore,
  leaveScore,
  workEfficiencyScore,
  businessImpactScoreSelf,
  compositeScore,
  growthPct,
} from "@/lib/performance/score";
import { PunchButtons } from "./punch-buttons";
import { TelegramConnectCard } from "./telegram-connect-card";
// 2026-10-01 — destination mode ("dm" | "group") for the punch alerts —
// env-driven, see telegram-notify.ts's telegramAttendanceMode().
import { telegramAttendanceMode, resolveTelegramBotUsername } from "@/lib/attendance/telegram-notify";
import { DailyReportForm } from "./daily-report-form";
import { RecentReportsList } from "./recent-reports-list";
// 2026-12-04d — submitted reports stay correctable/deletable for 48 hours,
// including the older ones only Report History lists.
import { SubmittedReportManage } from "./submitted-report-manage";
import { IncompleteWorkSection, type IncompleteLogRow } from "./incomplete-work-section";
import { MyRecurringWorkForm, type MyRecurringItemRow } from "./my-recurring-work-form";
import { AssignTaskForm } from "../tasks/assign-task-form";
import { TaskList, type TaskRow } from "../tasks/task-list";
import { AssignedByMeList, type AssignedTaskRow } from "../tasks/assigned-by-me-list";
import { DailyReportSubmit } from "./daily-report-submit";
import { DesktopDraftsPanel, type DesktopDraftRow } from "./desktop-drafts-panel";
import { DailyWorkSummaryPanel } from "./daily-work-summary-panel";
import { WorkBlocksPanel } from "./work-blocks-panel";
import { WorkDoneReportPanel } from "./work-done-report-panel";
import { getDailyWorkSummary, getDraftsForEmployee, materializeDesktopDraftsForDate, regenerateDrafts } from "@/lib/desktop-tracker/service";
import { buildDesktopTrackerDownloadLinks, DESKTOP_TRACKER_OFFICE_SERVER_URL } from "@/lib/desktop-tracker/download-links";
import { DesktopTrackerCard } from "./desktop-tracker-card";
import { getWorkBlocksForEmployee, getWorkReportForEmployee, rebuildWorkBlocksForDay } from "@/lib/work-tracer/service";

const CATEGORY_BADGE: Record<DayCategory, string> = {
  Present: "bg-green-100 text-green-700",
  Late: "bg-amber-100 text-amber-700",
  "Half Day": "bg-amber-100 text-amber-700",
  Leave: "bg-sky-100 text-sky-700",
  "Leave Pending": "bg-amber-50 text-amber-700",
  Absent: "bg-red-100 text-red-700",
  Holiday: "bg-purple-100 text-purple-700",
  "Week Off": "bg-slate-100 text-slate-500",
  Future: "bg-slate-50 text-slate-300",
};

// 2026-08-11: "PERSENT/APSENT SELLERY STRACTURE HOLYDAY ... LOGIN KARTE HI
// PERSENT LAG JAYE ... EK REPORT KA SYSTEM BHI BANANA HAI". Attendance is
// auto-punched at login/logout (see src/lib/attendance/punch.ts + the login
// action + LogoutButton) — this page is the employee's own view: today's
// status with a manual backup button, this month's day-by-day record, and
// the Daily Work Report (auto-sync as you type, see daily-report-form.tsx).
export default async function AttendancePage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const employee = await requireCapability("attendance_punch");
  const supabase = await createClient();
  const today = todayIST();
  const [year, month] = today.split("-").map(Number);
  // 2026-08-12 (round 6): "submit ki report submit dikha raha hai lekin
  // admin panal me nahi dikh rahi, logout kar ke vaps login kar rahe to
  // vo report hat ja rahi" — ROOT CAUSE: same class of bug as the task
  // list (round 5). upsertDailyLog/submitDailyLog write via the
  // SERVICE ROLE client (bypasses RLS), but this page was reading
  // daily_work_logs via the anon/session client (subject to RLS) — a
  // fresh reload (a real logout+login, not just stale client cache) hits
  // whatever RLS state daily_work_logs actually has, and if it doesn't
  // have a working allow-policy the read silently comes back empty even
  // though the row is really there. Reading daily_work_logs via the
  // service-role client sidesteps that entirely — safe here because
  // every query below already scopes to .eq("employee_id", employee.id)
  // (own data only).
  const dwlSupabase = createServiceRoleClient();
  const downloadLinks = buildDesktopTrackerDownloadLinks(process.env.NEXT_PUBLIC_SUPABASE_URL);
  const brkSupabase = createServiceRoleClientUnchecked();
  const dayStartMs = Date.parse(`${today}T00:00:00+05:30`);
  const monthStartStr = `${year}-${String(month).padStart(2, "0")}-01`;
  const monthStartIso = new Date(Date.parse(`${monthStartStr}T00:00:00+05:30`)).toISOString();
  // 2026-12-23 (speed) — these used to run one after another (13 serial
  // database round-trips before the page had its data). The independent
  // reads and today's prep writes now run in one batch, and the reads that
  // need those writes run in one batch right after them.
  const prepWrites = Promise.all([
    // 2026-12-16 — rebuild today's tracker drafts from the latest synced events
    // BEFORE reading them, so the report rows open with the newest time and
    // websites instead of waiting for the next tracker sync/refresh.
    regenerateDrafts(employee.id, employee.currentCompanyId, today).catch((error) =>
      console.error("[desktop] page-load draft rebuild failed:", error)
    ),
    // 2026-12-17 — rebuild unified work blocks for today from the latest synced
    // events. Missing migration degrades to an empty list, never breaks the page.
    rebuildWorkBlocksForDay(employee.id, employee.currentCompanyId, today).catch((error) =>
      console.error("[work-tracer] page-load block rebuild failed:", error)
    ),
    // Carry forward still-pending "Next Day Carry On" rows before reading today.
    carryOverPendingDailyLogs(dwlSupabase, employee.id, today).catch((error) =>
      console.error("[daily-work] page-load carry-over failed:", error)
    ),
    // Daily Work Planner templates: materialize today's missing fixed items.
    materializeWorkPlanTemplatesForToday(dwlSupabase, employee.id, employee.currentCompanyId, employee.roleName, today).catch(
      (error) => console.error("[daily-work] page-load template materialize failed:", error)
    ),
  ]);
  // 2026-12-09a — today's confirmation of the automatic report. Read through
  // the unchecked client so a database where 2026-12-09a is not applied yet
  // shows "not submitted" instead of failing the whole page.
  // 2026-12-19 — show the employee install card only while this employee has
  // no active registered tracker computer.
  const [todayReportRes, trackerRes] = await Promise.all([
    createServiceRoleClientUnchecked()
      .from("employee_daily_report_submissions")
      .select("status, employee_remarks, review_note")
      .eq("employee_id", employee.id)
      .eq("report_date", today)
      .maybeSingle(),
    createServiceRoleClientUnchecked()
      .from("desktop_devices")
      .select("status")
      .eq("employee_id", employee.id)
      .then((r) => (r.error ? { data: [] as { status: string }[], error: r.error } : r)),
    prepWrites,
  ]);
  const todayReportSubmission = todayReportRes.data;
  const myTrackerDevices = trackerRes.data;
  const hasActiveTrackerDevice = (myTrackerDevices ?? []).some((d) => d.status === "active");
  // 2026-12-16 — Windows Work Tracker drafts are added as normal draft rows
  // in the Daily Work Report below (Work Type, Description, Time Consumed
  // auto-filled). Never breaks this page: errors are caught and logged.
  await materializeDesktopDraftsForDate(employee.id, employee.currentCompanyId, today).catch((error) =>
    console.error("[desktop] page-load draft materialize failed:", error)
  );
  // 2026-12-04a (Phase 5) — today's sessions and breaks, read through the
  // unchecked service-role client (neither table is in the generated Database
  // types yet) and ALWAYS scoped to this employee. The worked figure is
  // derived here, never read from a stored column: sessions minus breaks,
  // with a crashed tab ending at its last heartbeat.
  // 2026-12-04b — read the whole month's sessions and breaks in the same
  // pass: the per-day verdicts in "My Performance" are derived from THESE
  // rows, never from the typed "Time Consumed" on the Daily Work Report.
  const [
    workBlocks,
    workReport,
    draftsRaw,
    { data: mySessions },
    { data: myBreaks },
    { data: openBreak },
    { data: myMonthAttendance },
    { data: dayPunchRow },
    dailyWorkSummary,
  ] = await Promise.all([
    getWorkBlocksForEmployee(employee.id, today).catch(() => []),
    // 2026-12-17c — product-wise work report: desktop blocks + OMS Daily Work
    // Report core fields + assigned tasks, merged by SKU.
    getWorkReportForEmployee(employee.id, employee.currentCompanyId, today).catch(() => null),
    // 2026-12-15 — today's Windows Work Tracker drafts. Empty when the desktop
    // tracker migration is not applied yet; a missing table never breaks this page.
    getDraftsForEmployee(employee.id, today, today).catch(() => []),
    brkSupabase
      .from("employee_work_sessions")
      .select("started_at, last_seen_at, ended_at")
      .eq("employee_id", employee.id)
      .gte("started_at", monthStartIso)
      .order("started_at", { ascending: false }),
    brkSupabase
      .from("attendance_breaks")
      .select("started_at, ended_at")
      .eq("employee_id", employee.id)
      .gte("started_at", monthStartIso),
    brkSupabase
      .from("attendance_breaks")
      .select("id, started_at")
      .eq("employee_id", employee.id)
      .is("ended_at", null)
      .maybeSingle(),
    // 2026-12-05 — every day this month gets the SAME day bounds as today's
    // card: without these, an overnight session is clipped into the next day
    // from midnight and the month's per-day figures disagree with the card.
    supabase
      .from("attendance")
      .select("attendance_date, punch_in, punch_out")
      .eq("employee_id", employee.id)
      .gte("attendance_date", monthStartStr)
      .lte("attendance_date", today),
    // 2026-12-05 — the day's own boundary, from today's attendance row. A
    // session left open overnight is clipped into today from midnight otherwise,
    // which is what showed "Today 11h 35m" for a tab opened yesterday; work
    // also stops at the punch out. Only the two timestamps are read here.
    supabase
      .from("attendance")
      .select("punch_in, punch_out")
      .eq("employee_id", employee.id)
      .eq("attendance_date", today)
      .maybeSingle(),
    // 2026-12-16 — full-day total per website and per folder, one line each.
    getDailyWorkSummary(employee.id, today),
  ]);
  const desktopDrafts: DesktopDraftRow[] = (draftsRaw ?? []).map((d) => ({
    id: d.id,
    title: d.title,
    generated_description: d.generated_description,
    employee_description: d.employee_description,
    suggested_duration_minutes: d.suggested_duration_minutes,
    status: d.status,
  }));
  const sessionRows = (mySessions ?? []) as {
    started_at: string;
    last_seen_at: string;
    ended_at: string | null;
  }[];
  const breakRows = (myBreaks ?? []) as { started_at: string; ended_at: string | null }[];
  const todaysDayBounds = attendanceDayBounds({
    dayStartMs,
    dayEndMs: dayStartMs + 24 * 60 * 60 * 1000,
    punchIn: dayPunchRow?.punch_in ?? null,
    punchOut: dayPunchRow?.punch_out ?? null,
  });
  const workedToday = reconcileDay({
    sessions: sessionRows.map((s) => ({
      startedAt: s.started_at,
      lastSeenAt: s.last_seen_at,
      endedAt: s.ended_at,
    })),
    breaks: breakRows.map((b) => ({ startedAt: b.started_at, endedAt: b.ended_at })),
    // No clock is read during render (react-hooks/purity): an OPEN break is
    // clipped to the session spans anyway, so the day's end is the honest cap
    // and the figure is identical to one taken at "now".
    nowMs: todaysDayBounds.to,
    dayStartMs: todaysDayBounds.from,
    dayEndMs: todaysDayBounds.to,
  });
  // 2026-12-04b — every day this month that saw a session, from the SAME rows
  // and the SAME arithmetic as `workedToday` above, so a day's verdict can
  // never come from one source while the card next to it comes from another.
  const monthBoundsByDate = new Map<string, { from: number; to: number }>();
  // 2026-12-05 — each day's own punch in, so the month grades a late
  // arrival against the window they were actually present for, exactly like
  // today's card above.
  const monthPunchInByDate = new Map<string, string | null>();
  for (const row of myMonthAttendance ?? []) {
    const rowDayStart = Date.parse(`${row.attendance_date}T00:00:00+05:30`);
    if (!Number.isFinite(rowDayStart)) continue;
    monthPunchInByDate.set(row.attendance_date, row.punch_in);
    monthBoundsByDate.set(
      row.attendance_date,
      attendanceDayBounds({
        dayStartMs: rowDayStart,
        dayEndMs: rowDayStart + 24 * 60 * 60 * 1000,
        punchIn: row.punch_in,
        punchOut: row.punch_out,
      })
    );
  }
  const monthWorkedByDay = reconcileWorkedDays({
    sessions: sessionRows.map((s) => ({
      startedAt: s.started_at,
      lastSeenAt: s.last_seen_at,
      endedAt: s.ended_at,
    })),
    breaks: breakRows.map((b) => ({ startedAt: b.started_at, endedAt: b.ended_at })),
    nowMs: dayStartMs + 24 * 60 * 60 * 1000,
    dates: datesInMonth(year, month).filter((d) => d >= monthStartStr && d <= today),
    dayBoundsByDate: monthBoundsByDate,
  });
  const monthStart = `${year}-${String(month).padStart(2, "0")}-01`;
  const sp = await searchParams;
  // 2026-09-02: "purane submited reports dekhne ka option ho" — replaced
  // the old single-date lookback with a proper From/To range picker,
  // mirroring the exact pattern Admin's own Employee Performance view
  // already uses (attendance/admin/page.tsx's perfFrom/perfTo) — same
  // component shape, same validation, so the two pages never drift apart
  // on what a "date range" control looks like. Defaults to the last 30
  // days rather than requiring a pick first.
  const histFromDefault = addDaysToDateStr(today, -29);
  const histFrom = typeof sp.histFrom === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sp.histFrom) ? sp.histFrom : histFromDefault;
  const histTo = typeof sp.histTo === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sp.histTo) ? sp.histTo : today;
  // 2026-09-02: "agar employee back date me report submit kare to iska koi
  // option nahi hai" — the Daily Work Report form now lets an employee add/
  // edit an entry for any of the last 7 days (today included), not just
  // today. See actions.ts's own server-side validateLogDate for the
  // authoritative check — this is just the matching read-side window.
  const minBackdate = addDaysToDateStr(today, -6);
  // 2026-09-02: "My Performance" self-view — scoped to the current
  // calendar month, same as the "This Month So Far" attendance summary
  // directly above it on this page, so the two numbers are always talking
  // about the same period without a second month picker. See
  // src/lib/performance/score.ts for the shared formula both this
  // self-view and the admin/MD ranking view call into.
  const prevMonth = month === 1 ? { y: year - 1, m: 12 } : { y: year, m: month - 1 };
  const prevMonthStart = `${prevMonth.y}-${String(prevMonth.m).padStart(2, "0")}-01`;
  const prevMonthEnd = `${prevMonth.y}-${String(prevMonth.m).padStart(2, "0")}-${String(daysInMonth(prevMonth.y, prevMonth.m)).padStart(2, "0")}`;

  // 2026-12-23 (speed) — the carry-over, plan-template materialize, tracker
  // draft materialize and daily summary reads moved into the two batches at
  // the top of this page (same order: writes first, then reads).

  // 2026-12-12 — the Leave Approval page and this page now agree: an approved
  // leave day is a Leave day here (never Absent) and the daily report form is
  // not offered on it. Read once, used by both the calendar and today's card.
  const monthEndDate = `${year}-${String(month).padStart(2, "0")}-${String(daysInMonth(year, month)).padStart(2, "0")}`;

  const [{ data: todayRow }, { data: monthRows }, { data: company }, { data: holidays }, { data: emp }, { data: recentLogs }, { data: historyLogs }, { data: windowLogs }, { data: myRecurringItems }, { data: approvedLeaves }] =
    await Promise.all([
      supabase.from("attendance").select("*").eq("employee_id", employee.id).eq("attendance_date", today).maybeSingle(),
      supabase
        .from("attendance")
        .select("attendance_date, status")
        .eq("employee_id", employee.id)
        .gte("attendance_date", monthStart)
        .lte("attendance_date", today),
      supabase.from("companies").select("weekly_off_days").eq("id", employee.currentCompanyId).single(),
      supabase
        .from("holidays")
        .select("holiday_date, name")
        .or(`company_id.eq.${employee.currentCompanyId},company_id.is.null`)
        .gte("holiday_date", monthStart)
        // 2026-09-19 — was a hardcoded "-31" day-of-month. Every month that
        // doesn't have 31 days (Feb, Apr, Jun, Sep, Nov) turned this into an
        // impossible calendar date (e.g. "2026-09-31"), which Postgres
        // rejects outright — confirmed live via edge_logs: this exact query
        // was 400ing on every single /dashboard/attendance page load this
        // September. The whole holidays fetch failed silently (this page's
        // `?? []` fallback swallowed the error), so every Holiday this
        // month was mis-categorized. Same bug class already fixed in
        // salary/actions.ts, salary/page.tsx, and attendance/admin/page.tsx
        // (see that file's own comment) via the real daysInMonth() helper
        // (already imported at the top of this file) — this was the one
        // remaining call site still using the old hardcoded day.
        .lte("holiday_date", `${year}-${String(month).padStart(2, "0")}-${String(daysInMonth(year, month)).padStart(2, "0")}`),
      tolerateMissingColumnRead((withLeaving) =>
        supabase
          .from("employees")
          .select(`date_of_joining${withLeaving ? ", date_of_leaving" : ""}, telegram_chat_id`)
          .eq("id", employee.id)
          .single()
          .returns<EmployeeRow>()
      ),
      // 2026-12-04d — a deleted report disappears from every list; the
      // deleted_at column only exists once db/2026-12-04d is run, so the read
      // retries without the filter on a database that hasn't got it yet.
      tolerateMissingColumnRead((withDeletedFilter) => {
        const q = dwlSupabase
          .from("daily_work_logs")
          .select("id, log_date, category, description, target_qty, qty_done, work_status, remark_sku, updated_at, time_spent_seconds, estimated_time_minutes, carried_from_log_id, submitted_at, priority, carried_to_date, source_template_id")
          .eq("employee_id", employee.id)
          .order("log_date", { ascending: false })
          .order("updated_at", { ascending: false })
          .limit(30);
        return withDeletedFilter ? q.is("deleted_at", null) : q;
      }),
      // 2026-08-12 (round 6), extended 2026-09-02 into a real date-range
      // picker: "purane submited reports dekhne ka option ho" — every
      // submitted report between histFrom/histTo (default: last 30 days),
      // not limited to the last-30-ROWS window `recentLogs` covers (which
      // truncates by row count, not by date, so a busy month could hide
      // older days even within the same range).
      tolerateMissingColumnRead((withDeletedFilter) => {
        const q = dwlSupabase
          .from("daily_work_logs")
          .select("id, log_date, category, description, target_qty, qty_done, work_status, remark_sku, updated_at, time_spent_seconds, estimated_time_minutes, carried_from_log_id, submitted_at, priority, carried_to_date")
          .eq("employee_id", employee.id)
          .gte("log_date", histFrom)
          .lte("log_date", histTo)
          .not("submitted_at", "is", null)
          .order("log_date", { ascending: false })
          .order("submitted_at", { ascending: true });
        return withDeletedFilter ? q.is("deleted_at", null) : q;
      }),
      // 2026-09-02: the editable window for the Daily Work Report form
      // itself — today plus the last 6 days (backdate), so a not-yet-
      // submitted or already-submitted row from within that window still
      // shows up (and is still editable, if not yet submitted) after a
      // refresh. Separate from `recentLogs` above (which is a flat
      // most-recent-30 feed used for other things) so this is never
      // silently truncated by that unrelated limit.
      tolerateMissingColumnRead((withDeletedFilter) => {
        const q = dwlSupabase
          .from("daily_work_logs")
          .select("id, log_date, category, description, target_qty, qty_done, work_status, remark_sku, updated_at, time_spent_seconds, estimated_time_minutes, carried_from_log_id, submitted_at, priority, carried_to_date, source_template_id")
          .eq("employee_id", employee.id)
          .gte("log_date", minBackdate)
          .lte("log_date", today)
          .order("log_date", { ascending: false })
          .order("updated_at", { ascending: false });
        return withDeletedFilter ? q.is("deleted_at", null) : q;
      }),
      // 2026-09-04 — Daily Work Planner: the employee's OWN personal
      // recurring items (scope='employee'), for MyRecurringWorkForm below.
      // Active AND inactive (inactive ones still show, greyed out, so the
      // employee can Reactivate rather than re-typing it).
      dwlSupabase
        .from("work_plan_templates")
        .select("id, category, description, target_qty, sort_order, active")
        .eq("scope", "employee")
        .eq("employee_id", employee.id)
        .order("sort_order"),
      // Approved leave plus Pending requests for this month — a Pending
      // request never blocks a report, it only labels the day Leave Pending.
      supabase
        .from("leave_requests")
        .select("id, from_date, to_date, status, reason")
        .eq("employee_id", employee.id)
        .in("status", ["Approved", "Pending"])
        .lte("from_date", monthEndDate)
        .gte("to_date", monthStart),
    ]);

  const attendanceByDate = new Map((monthRows ?? []).map((r) => [r.attendance_date, { status: r.status }]));
  const holidayDates = new Set((holidays ?? []).map((h) => h.holiday_date));
  const weeklyOffDays = (company?.weekly_off_days as number[] | undefined) ?? [0];
  const approvedLeavesList = (approvedLeaves ?? []).filter((lv) => lv.status === "Approved");
  const pendingLeaveRequests = (approvedLeaves ?? []).filter((lv) => lv.status === "Pending");
  // Approved leave days of this month, filled in BEFORE categorizing, so a
  // leave day with no attendance row shows as Leave instead of Absent. A real
  // attendance row (someone who punched in on leave) still wins.
  const leaveDates = new Set<string>();
  for (const lv of approvedLeavesList) {
    for (let d = lv.from_date; d <= lv.to_date && d <= monthEndDate; d = addDaysToDateStr(d, 1)) {
      if (d >= monthStart) leaveDates.add(d);
    }
  }
  for (const d of leaveDates) {
    if (!attendanceByDate.has(d) && d <= today) attendanceByDate.set(d, { status: "Leave" });
  }
  const pendingLeaveDates = new Set<string>();
  for (const lv of pendingLeaveRequests) {
    for (let d = lv.from_date; d <= lv.to_date && d <= monthEndDate; d = addDaysToDateStr(d, 1)) {
      if (d >= monthStart && d <= today) pendingLeaveDates.add(d);
    }
  }
  const days = categorizeMonth({
    year,
    month,
    weeklyOffDays,
    holidayDates,
    attendanceByDate,
    todayStr: today,
    joinDate: emp?.date_of_joining ?? null,
    leaveDate: emp?.date_of_leaving ?? null,
    pendingLeaveDates,
  });

  const summary = summarizeCategories(days);
  const holidayNameByDate = new Map((holidays ?? []).map((h) => [h.holiday_date, h.name]));

  // 2026-12-12 — "leave par ho to report bharne ka koi option nahi ho ...
  // calendar ke according Sunday ko login hota hai to report dalne ka option
  // ho, nahi to report me Sunday show dikhaye".
  //   leave → the day is Leave, no report at all (even after a punch);
  //   weekly off / holiday → no report UNLESS the employee actually punched
  //   in today, which is exactly "Sunday ko login kiya to report dal sakta
  //   hai"; otherwise the day is marked Week Off / Holiday.
  const todaysLeave = approvedLeavesList.find((l) => l.from_date <= today && l.to_date >= today) ?? null;
  const todaysPendingLeave = pendingLeaveRequests.find((l) => l.from_date <= today && l.to_date >= today) ?? null;
  const punchedToday = !!todayRow?.punch_in;
  const todayIsHoliday = holidayDates.has(today);
  const todayIsWeeklyOff = weeklyOffDays.includes(istDayOfWeek(today));
  const reportBlocked: "leave" | "off" | null = todaysLeave
    ? "leave"
    : (todayIsWeeklyOff || todayIsHoliday) && !punchedToday
      ? "off"
      : null;
  const todayStatusLabel = todaysLeave
    ? "On approved leave"
    : todayRow?.status ??
      (todayIsHoliday ? "Holiday" : todayIsWeeklyOff ? "Weekly off" : todaysPendingLeave ? "Leave Pending" : "Not punched in yet");

  // Kept scoped to TODAY only for every stat below (Today's Work total,
  // Incomplete Work, My Recent Reports) — unaffected by the backdate
  // window added 2026-09-02, which only widens what the FORM itself shows/
  // edits (see `windowLogs` above, passed separately to DailyReportForm).
  const todaysLogs = (windowLogs ?? []).filter((l) => l.log_date === today);
  // 2026-08-11 (round 3): "submit karte hi khud ke kaam me add ho jaye" —
  // My Recent Reports only lists rows that were actually submitted, not
  // half-typed drafts. DailyReportForm below still gets the full
  // todaysLogs (drafts + submitted) so it can render both card types.
  const submittedTodaysLogs = todaysLogs.filter((l) => l.submitted_at !== null);

  // 2026-08-12 (round 6): "jo time bachta hai utna time report me dikhe ki
  // kitna ghante kaam kiya or kitna karna chahiye tha, agar koi kam kar
  // raha hai to uska bhi pata chal jayega" — sum of everything logged
  // today (draft + submitted, since a still-open row already reflects
  // real time spent) against the 8h15m office-hours-minus-breaks target.
  // 2026-12-04b — derived, not typed: today's worked time is the same
  // sessions-minus-breaks figure shown as "Worked today" above. The Daily Work
  // Report's own "Time Consumed" is what the employee entered; the two are no
  // longer mixed into one verdict (that mix is what let one day show two
  // numbers — see work-session.ts's reconcileWorkedDays).
  const todaysConsumedMinutes = Math.round(workedToday.workedSeconds / 60);
  // 2026-12-04c — Task Time: sum of time_spent_seconds from submitted
  // daily_work_logs entries for today. This is what the employee REPORTED
  // doing, separate from session time (actual time at work).
  const submittedTodayEntries = submittedTodaysLogs.filter((l) =>
    l.time_spent_seconds != null && l.time_spent_seconds > 0
  );
  const todaysTaskTimeSeconds = submittedTodayEntries.reduce((sum, l) => sum + (l.time_spent_seconds ?? 0), 0);
  const todaysTaskTimeMinutes = Math.round(todaysTaskTimeSeconds / 60);
  // 2026-12-05 — "puri report bhar raha hai to time short kyu pad raha": the
  // day is graded on what the employee REPORTED whenever they submitted a
  // report, and on session evidence only when they reported nothing. A full
  // 8h 25m report used to read "2h 28m short" only because the tab saw
  // 5h 47m; the two metrics stay separate and are never added.
  const todaysGradedMinutes = todaysTaskTimeMinutes > 0 ? todaysTaskTimeMinutes : todaysConsumedMinutes;
  // 2026-12-05 — the expected target starts at the employee's own punch in
  // (not always 9:30 AM), so a late arrival is graded only on the window they
  // were actually present for.
  const todaysPunchInMinutes = todayRow?.punch_in ? istMinutesOfDay(todayRow.punch_in) : null;
  const todaysExpectedMinutes =
    todaysPunchInMinutes == null ? EXPECTED_WORK_MINUTES : expectedWorkMinutesFromPunchIn(todaysPunchInMinutes);
  const todaysExpectedStartLabel = todaysPunchInMinutes == null ? OFFICE_START_LABEL : formatISTTime(todayRow?.punch_in ?? null);
  // Centralized day status: approved leave / weekly off / holiday / pending
  // leave never produce a short-hour penalty.
  const todayDayStatus = computeDayStatus({
    date: today,
    todayStr: today,
    weeklyOffDays,
    holidayName: todayIsHoliday ? holidayNameByDate.get(today) ?? "" : null,
    isApprovedLeave: !!todaysLeave,
    isPendingLeave: !!todaysPendingLeave,
    attendanceStatus: todayRow?.status ?? null,
    workedMinutes: todaysGradedMinutes,
    expectedMinutes: todaysExpectedMinutes,
  });
  const todayIsOffType = ["on_leave", "weekly_off", "holiday", "leave_pending"].includes(todayDayStatus.key);
  const effectiveTodayExpected = todayIsOffType ? 0 : todaysExpectedMinutes;
  const todaysWorkHours = compareToExpected(todaysGradedMinutes, effectiveTodayExpected);

  // 2026-09-01 — "Today's Work -> Carry Forward": Incomplete Work is
  // exactly the subset of today's (never-submitted, since Submit requires
  // Completed) draft rows still marked "Not Started" (this table's
  // existing "Pending" value) or "In Progress" — see
  // incomplete-work-section.tsx.
  const incompleteLogs: IncompleteLogRow[] = todaysLogs
    .filter((l) => l.work_status === "Pending" || l.work_status === "In Progress")
    .map((l) => ({
      id: l.id,
      category: l.category,
      description: l.description,
      workStatus: l.work_status as string,
      priority: l.priority || "Medium",
      estimatedTimeMinutes: l.estimated_time_minutes,
      timeSpentSeconds: l.time_spent_seconds,
    }));

  // 2026-09-04 — Daily Work Planner: the employee's own personal recurring
  // items, for MyRecurringWorkForm.
  const myRecurringItemRows: MyRecurringItemRow[] = (myRecurringItems ?? []).map((t) => ({
    id: t.id,
    category: t.category,
    description: t.description,
    targetQty: t.target_qty,
    sortOrder: t.sort_order,
    active: t.active,
  }));

  // 2026-09-02: "My Performance" self-view — own numbers only, this month.
  // Attendance/leave reuse the SAME `summary` shown in "This Month So Far"
  // just above (never a second, disagreeing count). Work efficiency uses the
  // SAME derived worked time as the "Today's Work" card above: every day this
  // month that saw a session, grouped per day into minutes ->
  // compareToExpected verdict (see monthWorkedByDay above), never the typed
  // "Time Consumed" on a report.
  const monthVerdicts: WorkHoursVerdict[] = Array.from(monthWorkedByDay.entries())
    .filter(([date, day]) => {
      if (day.workedSeconds <= 0) return false;
      if (weeklyOffDays.includes(istDayOfWeek(date))) return false;
      if (holidayDates.has(date)) return false;
      if (leaveDates.has(date)) return false;
      return true;
    })
    .map(([date, day]) =>
      compareToExpected(Math.round(day.workedSeconds / 60), expectedWorkMinutesForPunchIn(monthPunchInByDate.get(date) ?? null)).verdict
    );
  const workingDaysThisMonth = summary.Present + summary.Late + summary["Half Day"];

  // Order value/growth — order-entry/sales staff only (see score.ts header
  // for why: `orders.entry_by_employee_id` is the only per-employee order
  // linkage the app has today). Self-view only ever uses the "Self" scoring
  // variant — never compared to any other employee's numbers.
  const hasOrderEntry = employee.capabilities.includes("order_entry");
  let myOrderValueThisMonth = 0;
  let myOrderGrowthPct: number | null = null;
  let myOrderCountThisMonth = 0;
  if (hasOrderEntry) {
    const [{ data: ordersThisMonth }, { data: ordersPrevMonth }] = await Promise.all([
      supabase.from("orders").select("order_value_usd").eq("entry_by_employee_id", employee.id).gte("order_date", monthStart).lte("order_date", today),
      supabase.from("orders").select("order_value_usd").eq("entry_by_employee_id", employee.id).gte("order_date", prevMonthStart).lte("order_date", prevMonthEnd),
    ]);
    myOrderCountThisMonth = (ordersThisMonth ?? []).length;
    myOrderValueThisMonth = (ordersThisMonth ?? []).reduce((sum, o) => sum + (o.order_value_usd ?? 0), 0);
    const prevValue = (ordersPrevMonth ?? []).reduce((sum, o) => sum + (o.order_value_usd ?? 0), 0);
    myOrderGrowthPct = growthPct(myOrderValueThisMonth, prevValue);
  }

  const myAttendanceScore = attendanceScore(summary);
  const myLeaveScore = leaveScore(summary.Leave);
  const myWorkEfficiencyScore = workEfficiencyScore(monthVerdicts, workingDaysThisMonth);
  const myBusinessImpactScore = hasOrderEntry ? businessImpactScoreSelf(myOrderGrowthPct) : undefined;
  const myCompositeScore = compositeScore({
    attendance: myAttendanceScore,
    leave: myLeaveScore,
    workEfficiency: myWorkEfficiencyScore,
    businessImpact: myBusinessImpactScore,
  });

  // 2026-09-02 (round 3): "jis employe ko jo store allot hai uske according
  // banadena tha" — Cost (store ad spend) vs. Value (store's order value),
  // using the existing Store Access assignment (Admin > Employees > Store
  // Access — the `employee_store_access` table), NOT `entry_by_employee_id`
  // above. Deliberately a SEPARATE panel from "My Performance", and
  // deliberately NOT folded into myCompositeScore: employee_store_access's
  // original purpose is Ad Spend module scoping, not an order-entry
  // linkage, and reusing it for a formula input the owner hasn't confirmed
  // yet would be guessing. Shown as its own informational panel instead,
  // for ANY employee with >=1 store assigned via Store Access, regardless
  // of role. Cost/value are for the WHOLE store (every order in it, not
  // just ones this employee personally entered) — the owner's own framing
  // ("jis employe ko jo store allot hai") is store-level, not order-level.
  // Clarified with the owner before building (AskUserQuestion, 2026-09-02):
  // separate panel (not folded into the existing score), store assignment
  // done by the owner via the existing Store Access UI (no new UI here),
  // and a store shared by >1 employee shows its FULL cost to each of them
  // with a "shared" note rather than guessing a split.
  const { data: myStoreAccess } = await supabase.from("employee_store_access").select("store_id").eq("employee_id", employee.id);
  const myStoreIds = Array.from(new Set((myStoreAccess ?? []).map((r) => r.store_id)));
  type MyStoreCostRow = { storeId: string; storeName: string; cost: number; value: number; sharedWithCount: number };
  let myStoreCostRows: MyStoreCostRow[] = [];
  if (myStoreIds.length > 0) {
    const [{ data: myStores }, { data: myStoreSpend }, { data: myStoreOrders }, { data: allAccessForMyStores }] = await Promise.all([
      supabase.from("stores").select("id, name").in("id", myStoreIds),
      supabase.from("store_ad_spend").select("store_id, spend_usd").in("store_id", myStoreIds).gte("spend_date", monthStart).lte("spend_date", today),
      supabase.from("orders").select("store_id, order_value_usd").in("store_id", myStoreIds).gte("order_date", monthStart).lte("order_date", today),
      supabase.from("employee_store_access").select("store_id").in("store_id", myStoreIds),
    ]);
    const storeNameById = new Map((myStores ?? []).map((s) => [s.id, s.name as string]));
    const costByStore = new Map<string, number>();
    for (const r of myStoreSpend ?? []) costByStore.set(r.store_id, (costByStore.get(r.store_id) ?? 0) + (r.spend_usd ?? 0));
    const valueByStore = new Map<string, number>();
    for (const r of myStoreOrders ?? []) valueByStore.set(r.store_id, (valueByStore.get(r.store_id) ?? 0) + (r.order_value_usd ?? 0));
    const accessCountByStore = new Map<string, number>();
    for (const r of allAccessForMyStores ?? []) accessCountByStore.set(r.store_id, (accessCountByStore.get(r.store_id) ?? 0) + 1);
    myStoreCostRows = myStoreIds.map((id) => ({
      storeId: id,
      storeName: storeNameById.get(id) ?? "Unknown store",
      cost: costByStore.get(id) ?? 0,
      value: valueByStore.get(id) ?? 0,
      sharedWithCount: Math.max(0, (accessCountByStore.get(id) ?? 1) - 1),
    }));
  }

  // 2026-08-11 (round 3): "task vala option isi page par show hona chahiye
  // usko alag se kyu banaya hai" — Task Assignment now renders directly on
  // this page instead of its own /dashboard/tasks route, gated on the same
  // task_management capability every role already has (see
  // db/schema.sql). Fetch is skipped entirely for anyone without it.
  const hasTaskManagement = employee.capabilities.includes("task_management");
  let myTaskRows: TaskRow[] = [];
  let assignedByMeRows: AssignedTaskRow[] = [];
  let taskEmployees: { id: string; name: string; companyName: string }[] = [];
  let taskWebsites: string[] = [];

  if (hasTaskManagement) {
    // 2026-08-11 (round 5): "sahil ne ajay ko task diya lekin dikh nahi
    // raha" — ROOT CAUSE FOUND: assignTask()'s INSERT runs on the SERVICE
    // ROLE client (bypasses RLS entirely), but these reads were running on
    // the anon/session client (`supabase`, subject to RLS). `tasks` is a
    // newer table than the last confirmed run of db/2026-08-08-enable-rls.sql
    // — if that blanket allow-policy was never re-applied to `tasks`,
    // RLS silently filters out every row for the `authenticated` role, so
    // the insert succeeds ("✓ Task assigned.") but every read of it comes
    // back empty, on BOTH the assigner's and assignee's page. Switched to
    // the service-role client for the `tasks` table specifically — safe
    // because this whole block is already gated on hasTaskManagement, and
    // each query still has its own explicit .eq("assigned_to/by_employee_id")
    // scoping, so bypassing RLS here doesn't widen what anyone can see.
    const taskSupabase = createServiceRoleClient();
    // 2026-08-11 (round 4): "KOI BHI KISI KO ASSIGN KAR SAKTA HAI PHIR
    // COMPANY CHAHE KOI BHI HO" — the Assign-To dropdown is explicitly NOT
    // scoped to employee.companyIds anymore: every active employee across
    // ALL 3 companies is selectable, regardless of which company(s) the
    // assigner themselves has access to. assignTask()'s own server-side
    // check was relaxed to match (see tasks/actions.ts).
    const [{ data: taskEmployeesData }, { data: allCompanies }, { data: stores }, { data: myTasks }, { data: assignedByMe }] = await Promise.all([
      supabase.from("employees").select("id, name, company_id").eq("active", true).order("name"),
      supabase.from("companies").select("id, name"),
      supabase.from("stores").select("name").in("company_id", employee.companyIds).eq("active", true).order("name"),
      // 2026-12-04c — a soft-deleted task is hidden everywhere but its
      // history. Tolerated until db/2026-12-04c is run: a missing column must
      // degrade this feature only, never empty the list (missing-column.ts).
      tolerateMissingColumnRead((withDeletedAt) => {
        const query = taskSupabase
          .from("tasks")
          .select("id, website, category, priority, deadline, status, description, created_at, timer_started_at, time_spent_seconds, first_started_at, last_paused_at, assigned_by_employee_id, break_seconds")
          .eq("assigned_to_employee_id", employee.id);
        // 2026-10-09 — base order only; TaskList re-sorts into the
        // assignment-order priority list (carried-forward first, earliest
        // assigned on top, Done last — see tasks/priority-order.ts).
        return (withDeletedAt ? query.is("deleted_at", null) : query).order("created_at", { ascending: true });
      }),
      tolerateMissingColumnRead((withDeletedAt) => {
        const query = taskSupabase
          .from("tasks")
          .select("id, category, priority, status, description, deadline, time_spent_seconds, timer_started_at, assigned_to_employee_id, created_at")
          .eq("assigned_by_employee_id", employee.id);
        return (withDeletedAt ? query.is("deleted_at", null) : query)
          .order("created_at", { ascending: false })
          .limit(50);
      }),
    ]);

    const employeeName = new Map((taskEmployeesData ?? []).map((e) => [e.id, e.name]));
    const companyName = new Map((allCompanies ?? []).map((c) => [c.id, c.name]));
    taskEmployees = (taskEmployeesData ?? [])
      .filter((e) => e.id !== employee.id)
      .map((e) => ({ id: e.id, name: e.name, companyName: companyName.get(e.company_id) ?? "—" }));
    taskWebsites = Array.from(new Set((stores ?? []).map((s) => s.name)));

    // 2026-09-09 — today's (IST) committed task_daily_time_log seconds per
    // task, for the "how much did I do on THIS task today" figure — a
    // separate concern from tasks.time_spent_seconds (the lifetime total).
    // Genuinely dependent on myTasks' ids resolving first, so this is a
    // second, sequential query rather than folded into the Promise.all
    // above (matches this codebase's own "Promise.all only for independent
    // queries" convention).
    const myTaskIds = (myTasks ?? []).map((t) => t.id);
    const todaySecondsByTaskId = new Map<string, number>();
    if (myTaskIds.length) {
      const { data: todayRows } = await taskSupabase
        .from("task_daily_time_log")
        .select("task_id, seconds_spent")
        .in("task_id", myTaskIds)
        .eq("log_date", todayIST());
      for (const r of todayRows ?? []) todaySecondsByTaskId.set(r.task_id, r.seconds_spent);
    }

    // Phase 5 (2026-12-02g) — is any of MY tasks on an open break right now?
    // At most one open row per task (unique index), and the page needs it to
    // show "On break" instead of silently overstating worked time.
    const breakStartedByTaskId = new Map<string, string>();
    if (myTaskIds.length) {
      // task_breaks is Phase 5 (db/2026-12-02g) and not in the generated
      // Database type yet — the unchecked client keeps this honest instead of
      // widening the type for one query (same pattern as Inventory).
      const { data: openBreaks } = await createServiceRoleClientUnchecked()
        .from("task_breaks")
        .select("task_id, started_at")
        .in("task_id", myTaskIds)
        .is("ended_at", null);
      for (const b of openBreaks ?? []) breakStartedByTaskId.set(b.task_id, b.started_at);
    }

    // assignTask() allows cross-company assignment, so fetch any
    // referenced employee id that isn't already covered — same pattern as
    // the old standalone /dashboard/tasks page. (Now largely redundant
    // since taskEmployeesData above already covers every active employee
    // company-wide, but kept as a defensive fallback for an inactive or
    // since-deleted employee that a task still references.)
    const missingIds = Array.from(
      new Set([
        ...(myTasks ?? []).map((t) => t.assigned_by_employee_id),
        ...(assignedByMe ?? []).map((t) => t.assigned_to_employee_id),
      ])
    ).filter((id) => !employeeName.has(id));
    if (missingIds.length) {
      const { data: extraEmployees } = await supabase.from("employees").select("id, name").in("id", missingIds);
      for (const e of extraEmployees ?? []) employeeName.set(e.id, e.name);
    }

    myTaskRows = (myTasks ?? []).map((t) => ({
      id: t.id,
      website: t.website,
      category: t.category,
      priority: t.priority,
      deadline: t.deadline,
      status: t.status,
      description: t.description,
      created_at: t.created_at,
      assignedByName: employeeName.get(t.assigned_by_employee_id) ?? "—",
      timerStartedAt: t.timer_started_at,
      timeSpentSeconds: t.time_spent_seconds,
      firstStartedAt: t.first_started_at,
      lastPausedAt: t.last_paused_at,
      todaySeconds: todaySecondsByTaskId.get(t.id) ?? 0,
      breakSeconds: t.break_seconds ?? 0,
      breakStartedAt: breakStartedByTaskId.get(t.id) ?? null,
    }));

    assignedByMeRows = (assignedByMe ?? []).map((t) => ({
      id: t.id,
      category: t.category,
      priority: t.priority,
      status: t.status,
      description: t.description,
      deadline: t.deadline,
      assignedToName: employeeName.get(t.assigned_to_employee_id) ?? "—",
      timeSpentSeconds: t.time_spent_seconds,
      timerStartedAt: t.timer_started_at,
      createdAt: t.created_at,
    }));
  }

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-slate-900">🕒 Attendance, Tasks &amp; Daily Report</h1>
      </div>

      {!hasActiveTrackerDevice && (
        <DesktopTrackerCard links={downloadLinks} serverUrl={DESKTOP_TRACKER_OFFICE_SERVER_URL} />
      )}

      <div className="mb-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-3 text-sm font-semibold text-slate-700">Today — {today}</h2>
          <div className="mb-3 flex flex-wrap gap-4 text-sm">
            <div>
              <div className="text-xs text-slate-400">Punch In</div>
              <div className="font-medium text-slate-900">
                {todayRow?.punch_in ? new Date(todayRow.punch_in).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" }) : "—"}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-400">Punch Out</div>
              <div className="font-medium text-slate-900">
                {todayRow?.punch_out ? new Date(todayRow.punch_out).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" }) : "—"}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-400">Status</div>
              <div className={`font-medium ${todaysLeave ? "text-sky-700" : todayStatusLabel === "Absent" ? "text-red-600" : "text-slate-900"}`}>
                {todayStatusLabel}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-400">Worked today</div>
              <div className="font-medium text-slate-900">
                {workedToday.status === "No sessions" ? "—" : formatDuration(workedToday.workedSeconds)}
              </div>
            </div>
          </div>
          {workedToday.status !== "No sessions" && (
            <p className="mb-3 text-xs text-slate-400">
              {formatDuration(workedToday.sessionSeconds)} in sessions − {formatDuration(workedToday.breakSeconds)} breaks
              {workedToday.recoveredSessions > 0 &&
                ` · ${workedToday.recoveredSessions} session(s) without a logout — counted only to their last heartbeat`}
            </p>
          )}
          <PunchButtons
            punchedIn={!!todayRow?.punch_in}
            punchedOut={!!todayRow?.punch_out}
            onBreak={!!openBreak}
          />
          {reportBlocked === null && <DailyWorkSummaryPanel summary={dailyWorkSummary} />}
          {reportBlocked === null && workReport && workReport.entries.length > 0 && <WorkDoneReportPanel report={workReport} />}
          {reportBlocked === null && <WorkBlocksPanel blocks={workBlocks} date={today} />}
          {reportBlocked === null && <DesktopDraftsPanel drafts={desktopDrafts} />}
          {reportBlocked === null ? (
            <DailyReportSubmit
              date={todayIST()}
              status={todayReportSubmission?.status ?? null}
              remarks={todayReportSubmission?.employee_remarks ?? null}
              reviewNote={todayReportSubmission?.review_note ?? null}
            />
          ) : (
            <p className="mt-3 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900">
              {reportBlocked === "leave"
                ? `You are on approved leave today${todaysLeave?.reason ? ` (${todaysLeave.reason})` : ""}. No daily report is needed — today is marked Leave.`
                : `Today is ${todayIsHoliday ? "a holiday" : "your weekly off"}. No daily report is needed — today is marked ${todayIsHoliday ? "Holiday" : "Week Off"}. If you work today, punch in and the report becomes available.`}
            </p>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-3 text-sm font-semibold text-slate-700">This Month So Far</h2>
          <div className="flex flex-wrap gap-2 text-xs">
            {(["Present", "Late", "Half Day", "Leave", "Absent", "Holiday", "Week Off"] as DayCategory[]).map((cat) => (
              <span key={cat} className={`rounded-full px-2.5 py-1 font-medium ${CATEGORY_BADGE[cat]}`}>
                {cat}: {summary[cat]}
              </span>
            ))}
            <span className="rounded-full bg-sky-50 px-2.5 py-1 font-medium text-sky-700">
              Leave Pending: {pendingLeaveRequests.length}
            </span>
          </div>
        </div>
      </div>

      {/* 2026-09-30 — punch confirmations now go to a personal Telegram DM
          (WhatsApp is off for this flow); employee self-serve connect +
          Test — see telegram-connect-card.tsx / attendance actions. */}
      <div className="mb-6">
        <TelegramConnectCard
          employeeId={employee.id}
          connected={!!emp?.telegram_chat_id}
          botUsername={await resolveTelegramBotUsername()}
          botTokenSet={!!process.env.TELEGRAM_BOT_TOKEN}
          mode={telegramAttendanceMode()}
        />
      </div>

      <div className="mb-6 rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="mb-3 text-sm font-semibold text-slate-700">Day by Day — {today.slice(0, 7)}</h2>
        <div className="flex flex-wrap gap-1.5">
          {days.map((d) => (
            <div
              key={d.date}
              title={holidayNameByDate.get(d.date) ?? d.category}
              className={`flex h-9 w-9 flex-col items-center justify-center rounded text-[10px] font-medium ${CATEGORY_BADGE[d.category]}`}
            >
              {d.date.slice(8, 10)}
            </div>
          ))}
        </div>
      </div>

      {/* 2026-12-04d — three separate metrics, never blindly added:
          TASK TIME = what the employee reported in submitted Daily Work
          Reports (daily_work_logs.time_spent_seconds). SESSION TIME =
          punch in − punch out, minus breaks (employee_work_sessions −
          attendance_breaks). OFFICIAL WORKING TIME = what the company
          counts — per current policy that is SESSION TIME, so task time is
          shown beside it, never added on top. Estimates are never counted.
          This is what made 4 Dec 2026 look short: 8h 20m of reported task
          time never appeared anywhere, only the 4h 20m session. */}
      <div className="mb-6 flex flex-wrap items-center gap-4 rounded-xl border border-slate-200 bg-white p-4">
        <div>
          <div className="text-xs text-slate-400">Completed Task Time</div>
          <div className="text-lg font-semibold text-slate-900">{formatHM(todaysTaskTimeMinutes)}</div>
          <div className="text-[11px] text-slate-400">
            From {submittedTodayEntries.length} submitted {submittedTodayEntries.length === 1 ? "report" : "reports"} — what you said you did
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-400">Actual Work Session Time</div>
          <div className="text-lg font-semibold text-slate-900">{formatHM(todaysConsumedMinutes)}</div>
          <div className="text-[11px] text-slate-400">Punch in to punch out, minus breaks</div>
        </div>
        <div>
          <div className="text-xs text-slate-400">Official Working Time</div>
          <div className="text-lg font-semibold text-slate-900">{formatHM(todaysGradedMinutes)}</div>
          <div className="text-[11px] text-slate-400">Reported task time when you submitted a report, else session time — never added on top</div>
        </div>
        <span
          className={`ml-auto rounded-full px-3 py-1 text-xs font-semibold ${
            todayIsOffType
              ? "bg-sky-100 text-sky-700"
              : todaysWorkHours.verdict === "anomaly"
                ? "bg-red-600 text-white"
                : todaysWorkHours.verdict === "short"
                  ? "bg-red-100 text-red-700"
                  : todaysWorkHours.verdict === "on-track"
                    ? "bg-amber-100 text-amber-700"
                    : "bg-green-100 text-green-700"
          }`}
        >
          {todayIsOffType
            ? `${todayDayStatus.label}${todaysGradedMinutes > 0 ? ` · ${formatHM(todaysGradedMinutes)} worked` : ""}`
            : todaysWorkHours.verdict === "anomaly"
              ? `🚨 ${formatHM(todaysGradedMinutes)} — looks wrong, check entries`
              : todaysWorkHours.verdict === "short"
                ? `⚠ ${formatHM(Math.abs(todaysWorkHours.deltaMinutes))} short`
                : todaysWorkHours.verdict === "on-track"
                  ? "On Track"
                  : `+${formatHM(todaysWorkHours.deltaMinutes)} ahead`}
        </span>
        <div className="mt-1 flex w-full flex-wrap items-center gap-x-6 gap-y-1 border-t border-slate-100 pt-3 text-xs text-slate-600">
          <span>
            Expected working time: <strong>{formatHM(effectiveTodayExpected)}</strong>{" "}
            {todayIsOffType
              ? `(${todayDayStatus.label} — no expected hours)`
              : `(from ${todaysExpectedStartLabel} punch in to ${OFFICE_END_LABEL}, minus lunch & tea)`}
          </span>
          {!todayIsOffType && (
            <span>
              {todaysWorkHours.deltaMinutes >= 0 ? "Overtime" : "Shortfall"}:{" "}
              <strong>{formatHM(Math.abs(todaysWorkHours.deltaMinutes))}</strong> (official vs expected)
            </span>
          )}
          {!todayIsOffType && (
            <span className="text-slate-500">
              Task vs session gap: <strong>{formatHM(Math.abs(todaysTaskTimeMinutes - todaysConsumedMinutes))}</strong>
              {todaysTaskTimeMinutes > todaysConsumedMinutes
                ? " — more reported than actual time at work, check entries"
                : todaysTaskTimeMinutes < todaysConsumedMinutes
                  ? " — less reported than actual time at work, finish those reports"
                  : " — matches"}
            </span>
          )}
        </div>
      </div>
      {!todayIsOffType && todaysWorkHours.verdict === "anomaly" && (
        <div className="-mt-3 mb-6 rounded-xl border border-red-300 bg-red-50 px-4 py-2 text-xs text-red-800">
          🚨 Today&apos;s worked time ({formatHM(todaysGradedMinutes)}) is more than {formatHM(ANOMALY_THRESHOLD_MINUTES)} — that&apos;s past a normal
          full day. This usually means a session or a break was left running — please check today&apos;s Punch/Break entries below. A tab
          with no activity for 10 minutes stops counting at its last heartbeat, so punch out when you stop working.
        </div>
      )}

      {/* 2026-09-01 — "Today's Work -> Carry Forward": placed right above
          the add-task form below, so anything still open surfaces before
          the employee starts adding more work for the day. */}
      <div className="mb-6">
        <IncompleteWorkSection logs={incompleteLogs} />
      </div>

      {/* 2026-09-04 — Daily Work Planner: personal recurring items, on top
          of whatever fixed role template Admin/HR already set up for this
          employee's role (see admin/work-plan-templates-panel.tsx). Both
          layers auto-appear in Today's Work every day (badged "🗂️
          Template" below) without re-typing them — collapsed by default
          since most days nobody needs to touch this list, only set it up
          once. */}
      <details className="mb-6 rounded-xl border border-slate-200 bg-white">
        <summary className="cursor-pointer select-none px-4 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50">
          🗂️ My Fixed / Recurring Work Items {myRecurringItemRows.filter((r) => r.active).length > 0 && `(${myRecurringItemRows.filter((r) => r.active).length} active)`}
        </summary>
        <div className="p-4 pt-0">
          <p className="mb-3 text-xs text-slate-500">
            Anything you add here shows up automatically in Today&apos;s Work every day, so you don&apos;t have to re-type it. This is on top of any fixed items your role already has (set up by Admin) — both apply together.
          </p>
          <MyRecurringWorkForm items={myRecurringItemRows} />
        </div>
      </details>

      <div className="mb-3">
        <h2 className="text-sm font-semibold text-slate-700">📝 Daily Work Report</h2>
        <p className="mt-1 text-xs text-slate-500">
          Auto-saves as you type — safe to refresh, nothing typed is lost. Logout also flushes any pending change.
        </p>
      </div>
      {/* 2026-12-12 — an approved leave day, or a weekly off / holiday with no
          punch, has no report to fill. Working on that day (a punch) brings the
          form straight back. */}
      {reportBlocked === null ? (
        <DailyReportForm editableLogs={windowLogs ?? []} recentLogs={recentLogs ?? []} today={today} minDate={minBackdate} />
      ) : (
        <div className="rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900">
          <p className="font-semibold">
            {reportBlocked === "leave"
              ? `Leave approved — no daily report for ${today}`
              : `${todayIsHoliday ? "Holiday" : "Weekly off"} — no daily report for ${today}`}
          </p>
          <p className="mt-1 text-xs">
            {reportBlocked === "leave"
              ? "Your approved leave covers this day, so it is marked Leave in the month, not Absent. The report form comes back on your next working day."
              : "The calendar marks this day Week Off / Holiday. The report form opens automatically if you punch in today."}
          </p>
        </div>
      )}

      <div className="mt-6">
        <RecentReportsList logs={submittedTodaysLogs} />
      </div>

      {/* 2026-08-12 (round 6), extended 2026-09-02 into a real date-range
          picker: "purane submited reports dekhne ka option ho" — browse
          any past window of submitted reports, not just one date at a
          time (defaults to the last 30 days). Same From/To pattern as
          Admin's own Employee Performance picker below on the admin page. */}
      <div className="mt-6 rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="mb-3 text-sm font-semibold text-slate-700">📅 Report History</h2>
        <form method="get" className="mb-3 flex flex-wrap items-end gap-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-500">From</label>
            <input type="date" name="histFrom" defaultValue={histFrom} max={today} className={dateInputClass} />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-500">To</label>
            <input type="date" name="histTo" defaultValue={histTo} max={today} className={dateInputClass} />
          </div>
          <button type="submit" className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-600">
            View
          </button>
        </form>
        {(historyLogs ?? []).length === 0 ? (
          <p className="text-xs text-slate-400">No submitted reports between {histFrom} and {histTo}.</p>
        ) : (
          <div className="max-h-96 space-y-1.5 overflow-y-auto">
            {(historyLogs ?? []).map((l) => (
              <div key={l.id} className="rounded border border-slate-100 px-2.5 py-1.5 text-xs">
                <span className="font-medium text-slate-800">{l.log_date}</span>
                <span className="ml-2 text-slate-400">[{l.category ?? "—"}]</span>
                <span className="ml-2 rounded-full bg-slate-100 px-2 py-0.5 text-slate-500">{l.work_status ?? "—"}</span>
                <span className="ml-2 text-amber-700">Consumed {formatDuration(l.time_spent_seconds)}</span>
                {/* 2026-12-02 — the report stays a list of one-liners; the full
                    text is on the task and in the stored row (title shows it). */}
                <p className="mt-0.5 text-slate-600" title={l.description ?? undefined}>
                  {shortReportText(l.description)}
                </p>
                <div className="mt-1">
                  <SubmittedReportManage
                    report={{
                      id: l.id,
                      submittedAt: l.submitted_at,
                      category: l.category,
                      description: l.description ?? "",
                      targetQty: l.target_qty ?? null,
                      qtyDone: l.qty_done ?? null,
                      workStatus: l.work_status,
                      remarkSku: l.remark_sku ?? null,
                      estimatedTimeMinutes: l.estimated_time_minutes ?? null,
                      timeSpentSeconds: l.time_spent_seconds,
                      priority: l.priority ?? "Medium",
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2026-09-02: "employe ko khud ki performance report dikhne lag
          jaye ki vo kaisa kaam kar raha hai progress kesi hai" — own
          numbers only, this month. No comparison to any other employee
          anywhere on this card — see src/lib/performance/score.ts header
          for the formula and that design choice. */}
      <div className="mt-6 rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="mb-1 text-sm font-semibold text-slate-700">📈 My Performance — {today.slice(0, 7)}</h2>
        <p className="mb-3 text-xs text-slate-500">
          Your own numbers this month only — never compared to anyone else. A simple weighted score
          out of 100 (attendance/punctuality, leave, work-report efficiency{hasOrderEntry ? ", and order value/growth" : ""}) — see the breakdown below.
        </p>
        <div className="mb-4 flex flex-wrap items-center gap-4">
          <div className="flex h-16 w-16 flex-none items-center justify-center rounded-full border-4 border-amber-400 text-lg font-bold text-slate-900">
            {myCompositeScore}
          </div>
          <div className="flex flex-wrap gap-4">
            <Stat label="Attendance" value={`${myAttendanceScore}/100`} />
            <Stat label="Leave" value={`${myLeaveScore}/100`} />
            <Stat label="Work Efficiency" value={`${myWorkEfficiencyScore}/100`} />
            {hasOrderEntry && <Stat label="Order Value Growth" value={`${myBusinessImpactScore}/100`} />}
          </div>
        </div>
        <div className="flex flex-wrap gap-2 text-xs text-slate-500">
          <span className="rounded-full bg-slate-100 px-2.5 py-1">
            {summary.Present} Present · {summary.Late} Late · {summary["Half Day"]} Half Day · {summary.Leave} Leave · {summary.Absent} Absent
          </span>
          <span className="rounded-full bg-slate-100 px-2.5 py-1">{monthVerdicts.length} reports submitted this month</span>
          {hasOrderEntry && (
            <span className="rounded-full bg-slate-100 px-2.5 py-1">
              {myOrderCountThisMonth} orders · ${myOrderValueThisMonth.toFixed(0)} this month
              {myOrderGrowthPct !== null && (
                <>
                  {" "}
                  ({myOrderGrowthPct >= 0 ? "+" : ""}
                  {myOrderGrowthPct.toFixed(0)}% vs last month)
                </>
              )}
            </span>
          )}
        </div>
      </div>

      {/* 2026-09-02 (round 3): "jis employe ko jo store allot hai uske
          according banadena tha" — cost vs. value for whichever store(s)
          Admin has assigned this employee via Store Access. Only renders
          if at least one store is assigned; see the data-fetch comment
          above for why this is a separate panel from "My Performance". */}
      {myStoreCostRows.length > 0 && (
        <div className="mt-6 rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-1 text-sm font-semibold text-slate-700">💰 My Store — Cost vs Order Value ({today.slice(0, 7)})</h2>
          <p className="mb-3 text-xs text-slate-500">
            Ad spend vs. order value for the store(s) assigned to you (Admin &gt; Employees &gt; Store Access), this month.
          </p>
          <div className="flex flex-col gap-3">
            {myStoreCostRows.map((r) => (
              <div key={r.storeId} className="rounded-lg bg-slate-50 p-3">
                <div className="mb-1.5 flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-slate-800">{r.storeName}</span>
                  {r.sharedWithCount > 0 && (
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-700">
                      Shared with {r.sharedWithCount} other employee{r.sharedWithCount > 1 ? "s" : ""} — full store cost/value shown, not split
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap gap-4 text-xs text-slate-600">
                  <span>Ad Spend: ${r.cost.toFixed(0)}</span>
                  <span>Order Value: ${r.value.toFixed(0)}</span>
                  <span>
                    {r.cost > 0
                      ? `${(r.value / r.cost).toFixed(2)}x value per $ spent`
                      : r.value > 0
                        ? "No ad spend logged this month"
                        : "No ad spend or orders logged this month"}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {hasTaskManagement && (
        <div className="mt-6">
          <div className="mb-3">
            <h2 className="text-sm font-semibold text-slate-700">📋 Tasks</h2>
            <p className="mt-1 text-xs text-slate-500">Assign work to anyone, and track your own tasks with a live timer.</p>
          </div>

          <div className="mb-6 rounded-xl border border-slate-200 bg-white p-4">
            <h3 className="mb-3 text-sm font-semibold text-slate-700">Assign a Task</h3>
            <AssignTaskForm employees={taskEmployees} websites={taskWebsites} />
          </div>

          <div className="mb-6">
            <h3 className="mb-3 text-sm font-semibold text-slate-700">My Tasks</h3>
            <TaskList tasks={myTaskRows} />
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <h3 className="mb-3 text-sm font-semibold text-slate-700">Tasks I Assigned</h3>
            <AssignedByMeList tasks={assignedByMeRows} />
          </div>
        </div>
      )}
    </div>
  );
}

const dateInputClass =
  "rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500";

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs text-slate-400">{label}</div>
      <div className="text-sm font-semibold text-slate-900">{value}</div>
    </div>
  );
}
