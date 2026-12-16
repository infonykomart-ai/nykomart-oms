"use server";

// 2026-12-09a — employee confirmation of the automatic daily report.
// The automatic counts stay derived; this action stores ONLY the employee's
// remarks and the submit state, through the submit_employee_daily_report()
// RPC (one transaction with the review trail).
import { requireCapability, getAuthedEmployee } from "@/lib/auth/require-capability";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { addDaysToDateStr, todayIST } from "@/lib/attendance/ist-date";
import {
  materializeDesktopDraftsForDate,
  regenerateDrafts,
  submitTrackerDailyLogs,
} from "@/lib/desktop-tracker/service";

export type SubmitDailyReportState = {
  error: string | null;
  success: boolean;
  message: string;
};

// A "use server" file may export only async functions, so the empty state
// lives in the client component, not here.

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

export async function submitMyDailyReport(
  _prev: SubmitDailyReportState,
  formData: FormData
): Promise<SubmitDailyReportState> {
  const employee = await requireCapability("attendance_punch");
  const date = String(formData.get("report_date") ?? "").trim();
  const remarks = String(formData.get("remarks") ?? "").trim().slice(0, 2000);

  if (!DATE_SHAPE.test(date)) return { error: "Choose a valid date.", success: false, message: "" };
  const today = todayIST();
  if (date > today) return { error: "You cannot submit a report for a future date.", success: false, message: "" };
  if (date < addDaysToDateStr(today, -31)) {
    return { error: "Reports older than 31 days are closed. Ask an admin for a correction.", success: false, message: "" };
  }

  // 2026-12-16 — Windows Work Tracker drafts are real draft rows in the
  // Daily Work Report (see materializeDesktopDraftsForDate), with time
  // consumed already filled. Pressing Submit report here also finalizes
  // those tracker rows so they show in the employee's submitted reports.
  // The existing submit_employee_daily_report RPC/formula is unchanged.
  await submitTrackerDailyLogs(employee.id, date).catch((e) => console.error("[desktop] submit tracker rows failed:", e));
  const combinedRemarks = remarks.slice(0, 2000);
  const supabase = createServiceRoleClientUnchecked();
  const { error } = await supabase.rpc("submit_employee_daily_report", {
    p_employee_id: employee.id,
    p_company_id: employee.currentCompanyId,
    p_report_date: date,
    p_remarks: combinedRemarks || null,
  });

  if (error) {
    // The table may not be applied yet. Say that plainly instead of pretending.
    if (/does not exist|schema cache/i.test(error.message)) {
      return { error: "Daily report submission is not set up yet. Ask an admin to run 2026-12-09a.", success: false, message: "" };
    }
    return { error: error.message, success: false, message: "" };
  }

  // 2026-12-11 — the client refreshes the page itself (daily-report-submit.tsx).
  // Revalidating here made the Submit button wait for the whole attendance page
  // to render again before it could show "submitted".
  return { error: null, success: true, message: `Report for ${date} submitted.` };
}

export type TodayLeaveReportStatus = {
  openPunch: boolean;
  reportSubmitted: boolean;
  pendingRows: number;
  activeDrafts: number;
  /** True when there is report work to submit before Logout / Punch Out. */
  needsReport: boolean;
};

/**
 * Read-only check used by Logout and Punch Out. When today's report is not
 * submitted yet, the employee first gets a Submit report option (half-day or
 * evening logout). A failed read never blocks leaving.
 */
export async function getTodayReportLeaveStatus(): Promise<TodayLeaveReportStatus> {
  const empty: TodayLeaveReportStatus = {
    openPunch: false,
    reportSubmitted: true,
    pendingRows: 0,
    activeDrafts: 0,
    needsReport: false,
  };
  try {
    const employee = await getAuthedEmployee();
    const today = todayIST();
    const supabase = createServiceRoleClientUnchecked();
    const [punchRes, submissionRes, pendingRes, draftRes] = await Promise.all([
      supabase
        .from("attendance")
        .select("punch_out")
        .eq("employee_id", employee.id)
        .eq("attendance_date", today)
        .maybeSingle(),
      supabase
        .from("employee_daily_report_submissions")
        .select("status")
        .eq("employee_id", employee.id)
        .eq("report_date", today)
        .maybeSingle(),
      supabase
        .from("daily_work_logs")
        .select("id", { count: "exact", head: true })
        .eq("employee_id", employee.id)
        .eq("log_date", today)
        .is("submitted_at", null),
      supabase
        .from("employee_desktop_work_drafts")
        .select("id", { count: "exact", head: true })
        .eq("employee_id", employee.id)
        .eq("report_date", today)
        .neq("status", "excluded"),
    ]);
    const status = submissionRes.data?.status ?? null;
    const reportSubmitted = status === "submitted" || status === "approved";
    const pendingRows = pendingRes.count ?? 0;
    const activeDrafts = draftRes.count ?? 0;
    return {
      openPunch: !!punchRes.data && !punchRes.data.punch_out,
      reportSubmitted,
      pendingRows,
      activeDrafts,
      needsReport: !reportSubmitted && (pendingRows > 0 || activeDrafts > 0),
    };
  } catch {
    return empty;
  }
}

/**
 * Submits today's report right before Logout or Punch Out. Builds the tracker
 * rows from the latest synced events first, then uses the same report RPC as
 * the Submit report button.
 */
export async function submitTodayReportForLeave(): Promise<{ error: string | null }> {
  try {
    const employee = await requireCapability("attendance_punch");
    const today = todayIST();
    const supabase = createServiceRoleClientUnchecked();
    await regenerateDrafts(employee.id, employee.currentCompanyId, today).catch((error) =>
      console.error("[desktop] leave draft rebuild failed:", error)
    );
    await materializeDesktopDraftsForDate(employee.id, employee.currentCompanyId, today);
    await submitTrackerDailyLogs(employee.id, today);
    const { error } = await supabase.rpc("submit_employee_daily_report", {
      p_employee_id: employee.id,
      p_company_id: employee.currentCompanyId,
      p_report_date: today,
      p_remarks: null,
    });
    if (error) {
      if (/does not exist|schema cache/i.test(error.message)) {
        return { error: "Daily report submission is not set up yet. Ask an admin to run 2026-12-09a." };
      }
      return { error: error.message };
    }
    return { error: null };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Could not submit the report." };
  }
}
