import test from "node:test";
import assert from "node:assert/strict";
import { categorizeMonth, computeMonthlyPayroll, summarizeCategories } from "./payroll";
import { dayCategoryLabel, leaveRequestAttendanceNote } from "./day-status";

test("pending leave on a working day is Leave Pending, not Absent", () => {
  const days = categorizeMonth({
    year: 2026,
    month: 12,
    weeklyOffDays: [0],
    holidayDates: new Set(),
    attendanceByDate: new Map(),
    todayStr: "2026-12-15",
    pendingLeaveDates: new Set(["2026-12-10"]),
  });
  assert.equal(days.find((d) => d.date === "2026-12-10")?.category, "Leave Pending");
  assert.equal(days.find((d) => d.date === "2026-12-11")?.category, "Absent");
});

test("rejected leave is not passed in, so normal attendance rules apply (Absent)", () => {
  const days = categorizeMonth({
    year: 2026,
    month: 12,
    weeklyOffDays: [0],
    holidayDates: new Set(),
    attendanceByDate: new Map(),
    todayStr: "2026-12-15",
  });
  assert.equal(days.find((d) => d.date === "2026-12-10")?.category, "Absent");
});

test("pending leave never overrides actual attendance or a Sunday", () => {
  const days = categorizeMonth({
    year: 2026,
    month: 12,
    weeklyOffDays: [0],
    holidayDates: new Set(),
    attendanceByDate: new Map([["2026-12-10", { status: "Present" }]]),
    todayStr: "2026-12-15",
    pendingLeaveDates: new Set(["2026-12-10", "2026-12-13"]),
  });
  assert.equal(days.find((d) => d.date === "2026-12-10")?.category, "Present");
  assert.equal(days.find((d) => d.date === "2026-12-13")?.category, "Week Off");
});

test("pending leave is neither Leave nor Absent in payroll counts", () => {
  const days = categorizeMonth({
    year: 2026,
    month: 12,
    weeklyOffDays: [0],
    holidayDates: new Set(),
    attendanceByDate: new Map(),
    todayStr: "2026-12-15",
    pendingLeaveDates: new Set(["2026-12-10"]),
  });
  const counts = summarizeCategories(days);
  assert.equal(counts["Leave Pending"], 1);
  assert.equal(counts.Leave, 0);
  assert.equal(counts.Absent > 0, true);
  const payroll = computeMonthlyPayroll({
    monthlySalary: 30000,
    allowedLeavesPerMonth: 1,
    daysInThisMonth: 31,
    days,
  });
  assert.equal(payroll.counts["Leave Pending"], 1);
});

test("dayCategoryLabel gives the shared display labels", () => {
  assert.equal(dayCategoryLabel("Leave", "2026-12-10"), "On Leave");
  assert.equal(dayCategoryLabel("Week Off", "2026-12-13"), "Sunday / Weekly Off");
  assert.equal(dayCategoryLabel("Week Off", "2026-12-12"), "Weekly Off");
  assert.equal(dayCategoryLabel("Leave Pending", "2026-12-10"), "Leave Pending");
});

test("leaveRequestAttendanceNote previews pending, approved, rejected and cancelled", () => {
  const base = { weeklyOffDays: [0], holidayDates: new Set<string>() };
  // 2026-12-10 Thu .. 2026-12-13 Sun -> 3 working days + 1 Sunday skipped.
  assert.match(
    leaveRequestAttendanceNote({ ...base, status: "Pending", fromDate: "2026-12-10", toDate: "2026-12-13" }),
    /If approved: On Leave for 3 day\(s\), 1 weekly off\/holiday day\(s\) skipped/
  );
  assert.match(
    leaveRequestAttendanceNote({ ...base, status: "Approved", fromDate: "2026-12-10", toDate: "2026-12-13" }),
    /Attendance: On Leave for 4 day\(s\)/
  );
  assert.match(
    leaveRequestAttendanceNote({ ...base, status: "Rejected", fromDate: "2026-12-10", toDate: "2026-12-13" }),
    /Normal attendance rules apply/
  );
  assert.match(
    leaveRequestAttendanceNote({ ...base, status: "Cancelled", fromDate: "2026-12-10", toDate: "2026-12-13" }),
    /no leave marked/
  );
});
