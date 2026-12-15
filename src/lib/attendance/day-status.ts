// 2026-12-15 — one centralized day-status rule for attendance screens.
// Priority (highest first): Approved Leave -> Weekly Off / Sunday -> Holiday
// -> Actual Attendance. Weekly off days come from the calendar (IST weekday),
// never from hardcoded dates.
import { addDaysToDateStr, istDayOfWeek } from "./ist-date";
import type { DayCategory } from "./payroll";

/**
 * Display label for a DayCategory. Keeps every report on the same wording:
 * Leave -> On Leave, Sunday Week Off -> Sunday / Weekly Off, pending leave ->
 * Leave Pending.
 */
export function dayCategoryLabel(category: DayCategory, date: string): string {
  if (category === "Leave") return "On Leave";
  if (category === "Week Off") return istDayOfWeek(date) === 0 ? "Sunday / Weekly Off" : "Weekly Off";
  if (category === "Leave Pending") return "Leave Pending";
  return category;
}

/**
 * One-line attendance impact preview for a leave request on the Leave
 * Approvals screen. Uses the same status engine as attendance reports, so a
 * pending request predicts exactly what approval will mark (weekly offs,
 * holidays and Sundays are skipped).
 */
export function leaveRequestAttendanceNote({
  status,
  fromDate,
  toDate,
  weeklyOffDays,
  holidayDates,
}: {
  status: string;
  fromDate: string;
  toDate: string;
  weeklyOffDays: number[];
  holidayDates: Set<string>;
}): string {
  if (status === "Rejected") return "Normal attendance rules apply — no leave marked.";
  if (status === "Cancelled") return "Leave cancelled — no leave marked.";
  let leaveDays = 0;
  let offDays = 0;
  let day = fromDate;
  for (let guard = 0; day <= toDate && guard < 400; guard++, day = addDaysToDateStr(day, 1)) {
    const result = computeDayStatus({
      date: day,
      todayStr: "9999-12-31",
      weeklyOffDays,
      holidayName: holidayDates.has(day) ? "Holiday" : null,
      isApprovedLeave: status === "Approved",
      isPendingLeave: status === "Pending",
    });
    if (result.key === "on_leave" || result.key === "leave_pending") leaveDays++;
    else if (result.key === "weekly_off" || result.key === "holiday") offDays++;
  }
  const skipped = offDays > 0 ? `, ${offDays} weekly off/holiday day(s) skipped` : "";
  if (status === "Approved") return `Attendance: On Leave for ${leaveDays} day(s)${skipped}.`;
  return `If approved: On Leave for ${leaveDays} day(s)${skipped} (currently Leave Pending).`;
}

export type DayStatusKey =
  | "on_leave"
  | "leave_pending"
  | "weekly_off"
  | "holiday"
  | "on_track"
  | "extra_time"
  | "short"
  | "absent"
  | "not_marked"
  | "future";

export type DayStatusResult = {
  key: DayStatusKey;
  label: string;
  /** Minutes below expected (0 for non-working day types). */
  shortMinutes: number;
  /** Minutes above expected (0 for non-working day types). */
  extraMinutes: number;
  /** Expected working minutes for this day (0 on leave / weekly off / holiday). */
  expectedMinutes: number;
  /** True only for normal working days or days actually worked. */
  countsAsWorkingDay: boolean;
};

export function computeDayStatus({
  date,
  todayStr,
  weeklyOffDays,
  holidayName,
  isApprovedLeave = false,
  approvedLeaveTypeName,
  isPendingLeave = false,
  attendanceStatus,
  workedMinutes = 0,
  expectedMinutes = 0,
}: {
  date: string;
  todayStr: string;
  weeklyOffDays: number[];
  holidayName?: string | null;
  isApprovedLeave?: boolean;
  approvedLeaveTypeName?: string | null;
  isPendingLeave?: boolean;
  attendanceStatus?: string | null;
  workedMinutes?: number;
  expectedMinutes?: number;
}): DayStatusResult {
  if (date > todayStr) {
    return { key: "future", label: "Future", shortMinutes: 0, extraMinutes: 0, expectedMinutes: 0, countsAsWorkingDay: false };
  }

  // 1. Approved leave (or an explicit manual Leave row) always wins.
  if (isApprovedLeave || attendanceStatus === "Leave") {
    const type = approvedLeaveTypeName ? ` — ${approvedLeaveTypeName}` : "";
    return {
      key: "on_leave",
      label: `On Leave${type}`,
      shortMinutes: 0,
      extraMinutes: 0,
      expectedMinutes: 0,
      countsAsWorkingDay: false,
    };
  }

  // 2. Weekly off / Sunday. A person who works on Sunday keeps the day type
  // and their actual hours, but no normal weekday short-hour calculation.
  if (weeklyOffDays.includes(istDayOfWeek(date))) {
    const worked = workedMinutes > 0 || attendanceStatus === "Present" || attendanceStatus === "Late" || attendanceStatus === "Half Day";
    return {
      key: "weekly_off",
      label: istDayOfWeek(date) === 0 ? "Sunday / Weekly Off" : "Weekly Off",
      shortMinutes: 0,
      extraMinutes: 0,
      expectedMinutes: 0,
      countsAsWorkingDay: worked,
    };
  }

  // 3. Holiday.
  if (holidayName || holidayName === "") {
    return {
      key: "holiday",
      label: holidayName ? `Holiday — ${holidayName}` : "Holiday",
      shortMinutes: 0,
      extraMinutes: 0,
      expectedMinutes: 0,
      countsAsWorkingDay: false,
    };
  }

  const worked =
    attendanceStatus === "Present" ||
    attendanceStatus === "Late" ||
    attendanceStatus === "Half Day" ||
    workedMinutes > 0;

  // 4. Actual attendance calculation on a normal working day.
  if (worked) {
    const delta = workedMinutes - expectedMinutes;
    if (delta > 0) {
      return { key: "extra_time", label: "Extra Time", shortMinutes: 0, extraMinutes: delta, expectedMinutes, countsAsWorkingDay: true };
    }
    if (delta < -30) {
      return { key: "short", label: "Short", shortMinutes: Math.abs(delta), extraMinutes: 0, expectedMinutes, countsAsWorkingDay: true };
    }
    return { key: "on_track", label: "On Track", shortMinutes: 0, extraMinutes: 0, expectedMinutes, countsAsWorkingDay: true };
  }

  if (attendanceStatus === "Absent") {
    return { key: "absent", label: "Absent", shortMinutes: 0, extraMinutes: 0, expectedMinutes, countsAsWorkingDay: false };
  }

  // Pending leave never overrides real attendance; it only labels a day with
  // no attendance as Leave Pending instead of Absent/Short.
  if (isPendingLeave) {
    return { key: "leave_pending", label: "Leave Pending", shortMinutes: 0, extraMinutes: 0, expectedMinutes: 0, countsAsWorkingDay: false };
  }

  if (date === todayStr) {
    return { key: "not_marked", label: "Not marked yet", shortMinutes: 0, extraMinutes: 0, expectedMinutes, countsAsWorkingDay: true };
  }

  return { key: "absent", label: "Absent", shortMinutes: 0, extraMinutes: 0, expectedMinutes, countsAsWorkingDay: false };
}
