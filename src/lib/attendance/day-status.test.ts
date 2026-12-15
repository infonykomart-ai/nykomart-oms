import test from "node:test";
import assert from "node:assert/strict";
import { computeDayStatus } from "./day-status";

const base = { todayStr: "2026-12-15", weeklyOffDays: [0], expectedMinutes: 495 };

test("Sunday without attendance is Sunday / Weekly Off, expected 0, not Short", () => {
  const s = computeDayStatus({ ...base, date: "2026-12-13" });
  assert.equal(s.key, "weekly_off");
  assert.equal(s.label, "Sunday / Weekly Off");
  assert.equal(s.expectedMinutes, 0);
  assert.equal(s.shortMinutes, 0);
});

test("Sunday with work keeps the day type and records hours without short hours", () => {
  const s = computeDayStatus({ ...base, date: "2026-12-06", attendanceStatus: "Present", workedMinutes: 300 });
  assert.equal(s.key, "weekly_off");
  assert.equal(s.expectedMinutes, 0);
  assert.equal(s.shortMinutes, 0);
  assert.equal(s.countsAsWorkingDay, true);
});

test("approved leave wins over weekly off and holiday", () => {
  const s = computeDayStatus({
    ...base,
    date: "2026-12-13",
    isApprovedLeave: true,
    approvedLeaveTypeName: "Paid Leave (PL)",
  });
  assert.equal(s.key, "on_leave");
  assert.equal(s.label, "On Leave — Paid Leave (PL)");
  assert.equal(s.expectedMinutes, 0);
});

test("approved leave never shows Short or Absent", () => {
  const s = computeDayStatus({
    ...base,
    date: "2026-12-10",
    isApprovedLeave: true,
    workedMinutes: 0,
    expectedMinutes: 495,
  });
  assert.equal(s.key, "on_leave");
  assert.equal(s.shortMinutes, 0);
});

test("holiday without attendance is Holiday with zero expected", () => {
  const s = computeDayStatus({ ...base, date: "2026-12-14", holidayName: "Founders Day" });
  assert.equal(s.key, "holiday");
  assert.equal(s.label, "Holiday — Founders Day");
  assert.equal(s.expectedMinutes, 0);
});

test("pending leave labels a no-attendance day Leave Pending", () => {
  const s = computeDayStatus({ ...base, date: "2026-12-11", isPendingLeave: true });
  assert.equal(s.key, "leave_pending");
  assert.equal(s.label, "Leave Pending");
  assert.equal(s.shortMinutes, 0);
});

test("pending leave never overrides actual attendance", () => {
  const s = computeDayStatus({
    ...base,
    date: "2026-12-11",
    isPendingLeave: true,
    attendanceStatus: "Present",
    workedMinutes: 490,
  });
  assert.equal(s.key, "on_track");
});

test("a rejected/normal day with no attendance and no leave is Absent", () => {
  const s = computeDayStatus({ ...base, date: "2026-12-11" });
  assert.equal(s.key, "absent");
});

test("normal working days map to On Track, Extra Time and Short", () => {
  assert.equal(
    computeDayStatus({ ...base, date: "2026-12-11", attendanceStatus: "Present", workedMinutes: 485, expectedMinutes: 486 }).key,
    "on_track"
  );
  assert.equal(
    computeDayStatus({ ...base, date: "2026-12-11", attendanceStatus: "Present", workedMinutes: 500, expectedMinutes: 495 }).key,
    "extra_time"
  );
  const short = computeDayStatus({ ...base, date: "2026-12-11", attendanceStatus: "Present", workedMinutes: 100, expectedMinutes: 495 });
  assert.equal(short.key, "short");
  assert.equal(short.shortMinutes, 395);
});

test("today with no attendance yet is Not marked yet, not Absent", () => {
  const s = computeDayStatus({ ...base, date: "2026-12-15" });
  assert.equal(s.key, "not_marked");
});

test("custom weekly off weekday is respected dynamically", () => {
  // 2026-12-12 is a Saturday.
  const s = computeDayStatus({ ...base, date: "2026-12-12", weeklyOffDays: [6] });
  assert.equal(s.key, "weekly_off");
  assert.equal(s.label, "Weekly Off");
});

test("future dates are Future", () => {
  const s = computeDayStatus({ ...base, date: "2026-12-20" });
  assert.equal(s.key, "future");
});
