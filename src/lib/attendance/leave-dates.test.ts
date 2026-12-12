import assert from "node:assert/strict";
import test from "node:test";
import { expandApprovedLeaveDates } from "./leave-dates";
import { buildRangeReport } from "./range-report";
import type { ReportEmployee } from "./monthly-report";

// 2026-12-12 — approved leave must read Leave (never Absent) and a Sunday must
// stay Week Off, in the same day engine the admin reports use.

test("approved leave ranges expand to only the dates inside the window", () => {
  const dates = expandApprovedLeaveDates(
    [{ employee_id: "e1", from_date: "2026-12-01", to_date: "2026-12-10" }],
    "2026-12-08",
    "2026-12-09"
  );
  assert.deepEqual(Array.from(dates.get("e1") ?? []).sort(), ["2026-12-08", "2026-12-09"]);
});

test("a leave outside the window adds no dates", () => {
  const dates = expandApprovedLeaveDates(
    [{ employee_id: "e1", from_date: "2026-11-01", to_date: "2026-11-03" }],
    "2026-12-08",
    "2026-12-09"
  );
  assert.equal(dates.get("e1")?.size ?? 0, 0);
});

const employee: ReportEmployee = {
  id: "e1",
  name: "Test Employee",
  employee_code: "EMP-1",
  company_id: "c1",
  company_name: "Test Co",
  date_of_joining: "2026-01-01",
  date_of_leaving: null,
  department: null,
};

function performanceRow(approvedLeaveDates: Map<string, Set<string>>) {
  // Mon 2026-12-07 … Sun 2026-12-13; Sunday (0) is the weekly off.
  const { rows } = buildRangeReport({
    reportKey: "performance",
    startDate: "2026-12-07",
    endDate: "2026-12-13",
    employees: [employee],
    attendanceRows: [],
    holidayDatesByCompany: new Map(),
    weeklyOffDaysByCompany: new Map([["c1", [0]]]),
    todayStr: "2026-12-13",
    approvedLeaveDatesByEmployee: approvedLeaveDates,
  });
  return rows[0];
}

test("an approved leave day is Leave; the Sunday is Week Off", () => {
  const noLeave = performanceRow(new Map());
  // Without the leave dates the same two days are simply Absent.
  assert.equal(noLeave.absent, 6);
  assert.equal(noLeave.week_off, 1);

  const leave = performanceRow(
    expandApprovedLeaveDates(
      [{ employee_id: "e1", from_date: "2026-12-08", to_date: "2026-12-09" }],
      "2026-12-07",
      "2026-12-13"
    )
  );
  assert.equal(leave.leave, 2);
  assert.equal(leave.absent, 4);
  assert.equal(leave.week_off, 1);
});
