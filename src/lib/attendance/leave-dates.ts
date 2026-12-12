// 2026-12-12 — "LEAVE PAR HONE PAR VO BHI MARK SHOW HOYE": one place that
// turns approved leave requests into the per-employee set of dates they cover.
// The day engine (categorizeMonth) only knows attendance rows, so these dates
// are what make an approved leave day read Leave instead of Absent — in the
// admin Daily Report and in the team month table, both of which used to expand
// the same ranges by hand.
import { addDaysToDateStr } from "./ist-date";

export type ApprovedLeaveRange = {
  employee_id: string;
  from_date: string;
  to_date: string;
};

/** Hard stop so a bad row (to_date far away) cannot loop forever. */
const MAX_LEAVE_DAYS = 400;

/**
 * Expand approved leave ranges into only the dates inside [rangeStart, rangeEnd].
 * A range that ends before the window, or starts after it, adds nothing.
 */
export function expandApprovedLeaveDates(
  leaves: ApprovedLeaveRange[],
  rangeStart: string,
  rangeEnd: string
): Map<string, Set<string>> {
  const byEmployee = new Map<string, Set<string>>();
  for (const leave of leaves) {
    const dates = byEmployee.get(leave.employee_id) ?? new Set<string>();
    let day = leave.from_date;
    for (let guard = 0; day <= leave.to_date && guard < MAX_LEAVE_DAYS; guard++, day = addDaysToDateStr(day, 1)) {
      if (day >= rangeStart && day <= rangeEnd) dates.add(day);
    }
    byEmployee.set(leave.employee_id, dates);
  }
  return byEmployee;
}
