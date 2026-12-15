"use server";

// 2026-12-09a — employee confirmation of the automatic daily report.
// The automatic counts stay derived; this action stores ONLY the employee's
// remarks and the submit state, through the submit_employee_daily_report()
// RPC (one transaction with the review trail).
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { addDaysToDateStr, todayIST } from "@/lib/attendance/ist-date";
import { getDraftReportLines } from "@/lib/desktop-tracker/service";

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

  // 2026-12-15 — Windows Work Tracker lines are appended to the employee's
  // own remarks ONLY when the employee submits with the existing Submit
  // button. The existing submit_employee_daily_report RPC/formula is not
  // changed; draft lines are included automatically and only a line the
  // employee explicitly excluded is left out (see getDraftReportLines).
  const desktopLines = await getDraftReportLines(employee.id, date).catch(() => []);
  const desktopNote = desktopLines.length
    ? `Desktop work tracker:\n${desktopLines.join("\n")}`
    : "";
  const combinedRemarks = [remarks, desktopNote].filter(Boolean).join("\n\n").slice(0, 2000);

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
