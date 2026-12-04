import assert from "node:assert/strict";
import test from "node:test";
import { reconcileDay, type AttendanceBreak, type WorkSession } from "./work-session";
import { employeeActivityQuery, normalizeActivityQuery, sameActivityQuery } from "@/lib/activity/scope";

// 2026-12-04 (Phase 8) — the scenario gate, end to end over the pure layer
// that produces every attendance value: sessions → breaks → worked time, plus
// the scoping rule that decides whose rows those are.
//
// Honest scope: these are the 20 login/logout/break/leave/midnight/idle
// scenarios the Phase 1 plan lists, run through the real functions the
// database and the screens use. They prove the arithmetic; they do not press
// a button in a browser.
const IST = "+05:30";
const iso = (local: string) => new Date(`${local}${IST}`).toISOString();
const ms = (local: string) => Date.parse(`${local}${IST}`);
const dayWindow = (date: string) => ({
  dayStartMs: ms(`${date}T00:00:00.000`),
  dayEndMs: ms(`${date}T00:00:00.000`) + 24 * 60 * 60 * 1000,
});

const session = (login: string, lastSeen: string, logout: string | null = null): WorkSession => ({
  startedAt: iso(login),
  lastSeenAt: iso(lastSeen),
  endedAt: logout ? iso(logout) : null,
});

const brk = (start: string, end: string | null = null): AttendanceBreak => ({
  startedAt: iso(start),
  endedAt: end ? iso(end) : null,
});

const day = (date: string, sessions: WorkSession[], breaks: AttendanceBreak[], extra = {}) =>
  reconcileDay({
    sessions,
    breaks,
    nowMs: ms(`${date}T23:59:00.000`),
    ...dayWindow(date),
    ...extra,
  });

test("1. login 10:00 → logout 18:00 is 8h of work", () => {
  const result = day("2026-12-04", [session("2026-12-04T10:00:00", "2026-12-04T18:00:00", "2026-12-04T18:00:00")], []);
  assert.equal(result.workedSeconds, 8 * 3600);
  assert.equal(result.status, "Worked");
});

test("2. two tabs open together count once", () => {
  const result = day(
    "2026-12-04",
    [
      session("2026-12-04T10:00:00", "2026-12-04T14:00:00", "2026-12-04T14:00:00"),
      session("2026-12-04T10:30:00", "2026-12-04T18:00:00", "2026-12-04T18:00:00"),
    ],
    []
  );
  assert.equal(result.workedSeconds, 8 * 3600, "10:00 → 18:00, not 7h30m added twice");
});

test("3. a tab closed without logout ends at its last heartbeat", () => {
  // Last heartbeat 12:00; the sweep runs at 20:00 and must not credit the
  // eight silent hours.
  const result = day("2026-12-04", [session("2026-12-04T10:00:00", "2026-12-04T12:00:00")], []);
  assert.equal(result.workedSeconds, 2 * 3600);
  assert.equal(result.recoveredSessions, 1);
});

test("4. a reload reusing the same session key is one session", () => {
  const result = day(
    "2026-12-04",
    [
      session("2026-12-04T10:00:00", "2026-12-04T12:00:00", "2026-12-04T12:00:00"),
      // Same tab after a reload: new row, same key in production (unique
      // index), so the identical stored span is merged, never doubled.
      session("2026-12-04T10:00:00", "2026-12-04T12:00:00", "2026-12-04T12:00:00"),
    ],
    []
  );
  assert.equal(result.workedSeconds, 2 * 3600);
});

test("5. a lunch break is subtracted from the session", () => {
  const result = day(
    "2026-12-04",
    [session("2026-12-04T10:00:00", "2026-12-04T18:00:00", "2026-12-04T18:00:00")],
    [brk("2026-12-04T13:00:00", "2026-12-04T13:30:00")]
  );
  assert.equal(result.sessionSeconds, 8 * 3600);
  assert.equal(result.breakSeconds, 30 * 60);
  assert.equal(result.workedSeconds, 8 * 3600 - 30 * 60);
});

test("6. a break still open counts inside the session only", () => {
  // Still open at 23:59, but the tab's last heartbeat was 18:00 — the break is
  // 13:00 → 18:00, and the five silent hours are not break time either.
  const result = day(
    "2026-12-04",
    [session("2026-12-04T10:00:00", "2026-12-04T18:00:00")],
    [brk("2026-12-04T13:00:00")]
  );
  assert.equal(result.openBreaks, 1);
  assert.equal(result.breakSeconds, 5 * 3600);
  assert.equal(result.workedSeconds, 3 * 3600);
});

test("7. punching out closes a forgotten break", () => {
  // Break opened at 13:00 and never resumed; the day ends at 18:00, so the
  // break is 5h — never 13:00 → 23:59.
  const result = day(
    "2026-12-04",
    [session("2026-12-04T10:00:00", "2026-12-04T18:00:00", "2026-12-04T18:00:00")],
    [brk("2026-12-04T13:00:00", "2026-12-04T18:00:00")]
  );
  assert.equal(result.breakSeconds, 5 * 3600);
  assert.equal(result.workedSeconds, 3 * 3600);
});

test("8. a break longer than the session is 0 worked, not negative", () => {
  const result = day(
    "2026-12-04",
    [session("2026-12-04T10:00:00", "2026-12-04T11:00:00", "2026-12-04T11:00:00")],
    [brk("2026-12-04T10:00:00", "2026-12-04T12:00:00")]
  );
  assert.equal(result.sessionSeconds, 3600);
  assert.equal(result.workedSeconds, 0);
});

test("9. a lunch and a tea break are both subtracted", () => {
  const result = day(
    "2026-12-04",
    [session("2026-12-04T10:00:00", "2026-12-04T18:00:00", "2026-12-04T18:00:00")],
    [brk("2026-12-04T13:00:00", "2026-12-04T13:30:00"), brk("2026-12-04T16:00:00", "2026-12-04T16:15:00")]
  );
  assert.equal(result.breakSeconds, 45 * 60);
  assert.equal(result.workedSeconds, 8 * 3600 - 45 * 60);
});

test("10. two tabs opening the same break subtract it once", () => {
  const result = day(
    "2026-12-04",
    [session("2026-12-04T10:00:00", "2026-12-04T18:00:00", "2026-12-04T18:00:00")],
    [
      brk("2026-12-04T13:00:00", "2026-12-04T13:30:00"),
      brk("2026-12-04T13:10:00", "2026-12-04T13:40:00"),
    ]
  );
  assert.equal(result.breakSeconds, 40 * 60, "13:00 → 13:40, once");
});

test("11. the idle gap between two logins is not work", () => {
  const result = day(
    "2026-12-04",
    [
      session("2026-12-04T10:00:00", "2026-12-04T12:00:00", "2026-12-04T12:00:00"),
      session("2026-12-04T15:00:00", "2026-12-04T18:00:00", "2026-12-04T18:00:00"),
    ],
    []
  );
  assert.equal(result.workedSeconds, 5 * 3600, "the three hours logged out are not work");
});

test("12. work across IST midnight belongs to both days, split", () => {
  const overnight = [session("2026-12-04T22:00:00", "2026-12-05T01:30:00", "2026-12-05T01:30:00")];
  const fourth = day("2026-12-04", overnight, []);
  const fifth = day("2026-12-05", overnight, []);
  assert.equal(fourth.workedSeconds, 2 * 3600);
  assert.equal(fifth.workedSeconds, 90 * 60);
});

test("13. an approved leave day is leave, never work", () => {
  const result = day(
    "2026-12-04",
    [session("2026-12-04T10:00:00", "2026-12-04T11:00:00", "2026-12-04T11:00:00")],
    [],
    { approvedLeave: true }
  );
  assert.equal(result.status, "Leave");
  assert.equal(result.workedSeconds, 0);
});

test("14. a late login counts only from the login moment", () => {
  const result = day("2026-12-04", [session("2026-12-04T11:15:00", "2026-12-04T18:00:00", "2026-12-04T18:00:00")], []);
  assert.equal(result.workedSeconds, 6 * 3600 + 45 * 60);
});

test("15. an early logout ends the day there", () => {
  const result = day("2026-12-04", [session("2026-12-04T09:00:00", "2026-12-04T14:00:00", "2026-12-04T14:00:00")], []);
  assert.equal(result.workedSeconds, 5 * 3600);
});

test("16. three tabs are still one stretch of work", () => {
  const result = day(
    "2026-12-04",
    [
      session("2026-12-04T10:00:00", "2026-12-04T12:00:00"),
      session("2026-12-04T11:00:00", "2026-12-04T16:00:00"),
      session("2026-12-04T15:00:00", "2026-12-04T18:00:00"),
    ],
    []
  );
  assert.equal(result.workedSeconds, 8 * 3600);
});

test("17. a clock-skewed session is 0 seconds, never negative", () => {
  const skewed = {
    startedAt: iso("2026-12-04T12:00:00"),
    lastSeenAt: iso("2026-12-04T11:00:00"),
    endedAt: iso("2026-12-04T10:00:00"),
  };
  const result = day("2026-12-04", [skewed], []);
  assert.equal(result.workedSeconds, 0);
});

test("18. a session with no heartbeat after its start is 0 seconds", () => {
  const silent = {
    startedAt: iso("2026-12-04T10:00:00"),
    lastSeenAt: iso("2026-12-04T10:00:00"),
    endedAt: null,
  };
  assert.equal(day("2026-12-04", [silent], []).workedSeconds, 0);
});

test("19. unreadable timestamps never become 1970 work", () => {
  const broken = { startedAt: "?", lastSeenAt: "?", endedAt: null };
  const result = day("2026-12-04", [broken], []);
  assert.equal(result.workedSeconds, 0);
  assert.equal(result.sessionSeconds, 0);
});

test("20. an employee sees one employee; the export is the screen", () => {
  const companies = ["c1", "c2"];
  const screen = normalizeActivityQuery(
    { from: "2026-12-01", to: "2026-12-04", module: "orders" },
    { companyIds: companies, today: "2026-12-04" }
  );
  const exported = normalizeActivityQuery(
    {
      from: "2026-12-01",
      to: "2026-12-04",
      module: "orders",
      // The URL cannot widen the scope or pick another employee.
      employee: undefined,
    },
    { companyIds: companies, today: "2026-12-04" }
  );
  const mine = employeeActivityQuery(
    { employee: "11111111-1111-1111-1111-111111111111" },
    { employeeId: "22222222-2222-2222-2222-222222222222", companyIds: companies, today: "2026-12-04" }
  );

  assert.equal(sameActivityQuery(screen, exported), true, "the file is the screen");
  assert.equal(mine.employeeId, "22222222-2222-2222-2222-222222222222", "own rows only");
  assert.deepEqual(mine.companyIds, companies);
});
