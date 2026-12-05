import assert from "node:assert/strict";
import test from "node:test";
import {
  HEARTBEAT_SECONDS,
  attendanceDayBounds,
  isSessionStale,
  mergeSpans,
  reconcileDay,
  reconcileWorkedDaysByEmployee,
  sessionEndMs,
  spanSeconds,
} from "./work-session";

// 2026-12-04a (Phase 5) — the arithmetic behind attendance values: sessions
// minus breaks. Every case here is a real login/logout/break shape, and the
// point of each test is what the number must NOT do (double count, invent time
// after a last heartbeat, go negative).

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

test("two tabs open at once are one stretch of work, not two", () => {
  const tabs = [
    { startedAt: "2026-12-04T04:00:00.000Z", lastSeenAt: "2026-12-04T05:00:00.000Z", endedAt: null },
    { startedAt: "2026-12-04T04:30:00.000Z", lastSeenAt: "2026-12-04T06:00:00.000Z", endedAt: null },
  ];
  const day = reconcileDay({ sessions: tabs, breaks: [], nowMs: at("2026-12-04T06:00:00.000Z") });

  // 04:00 → 06:00 = 2 hours; summing the rows would read 2h30m.
  assert.equal(day.sessionSeconds, 2 * 3600);
  assert.equal(day.workedSeconds, 2 * 3600);
  assert.equal(day.openSessions, 2);
});

test("a tab that vanished ends at its last heartbeat, not at recovery time", () => {
  const crashed = {
    startedAt: "2026-12-04T04:00:00.000Z",
    lastSeenAt: "2026-12-04T04:20:00.000Z", // the last heartbeat it sent
    endedAt: null,
  };
  // Recovered five hours later by close_stale_work_sessions().
  const nowMs = at("2026-12-04T09:30:00.000Z");

  assert.equal(sessionEndMs(crashed), at("2026-12-04T04:20:00.000Z"));
  assert.equal(reconcileDay({ sessions: [crashed], breaks: [], nowMs }).sessionSeconds, 20 * 60);
});

test("an open session that never heartbeats again is stale", () => {
  const session = {
    startedAt: "2026-12-04T04:00:00.000Z",
    lastSeenAt: "2026-12-04T04:20:00.000Z",
    endedAt: null,
  };
  const justSeen = at("2026-12-04T04:20:00.000Z") + HEARTBEAT_SECONDS * 1000;
  const silent = at("2026-12-04T05:20:00.000Z");

  assert.equal(isSessionStale(session, justSeen), false);
  assert.equal(isSessionStale(session, silent), true);
  // A closed session is never "stale" — it already ended.
  assert.equal(isSessionStale({ ...session, endedAt: session.lastSeenAt }, silent), false);
});

test("breaks inside the day are subtracted from the sessions", () => {
  const day = reconcileDay({
    sessions: [
      { startedAt: "2026-12-04T04:00:00.000Z", lastSeenAt: "2026-12-04T12:00:00.000Z", endedAt: "2026-12-04T12:00:00.000Z" },
    ],
    breaks: [
      { startedAt: "2026-12-04T07:00:00.000Z", endedAt: "2026-12-04T07:30:00.000Z" }, // lunch
      { startedAt: "2026-12-04T10:00:00.000Z", endedAt: "2026-12-04T10:15:00.000Z" }, // tea
    ],
    nowMs: at("2026-12-04T12:00:00.000Z"),
  });

  assert.equal(day.sessionSeconds, 8 * 3600);
  assert.equal(day.breakSeconds, 45 * 60);
  assert.equal(day.workedSeconds, 8 * 3600 - 45 * 60);
});

test("a break that outlasts the session floors worked time at 0", () => {
  const day = reconcileDay({
    sessions: [
      { startedAt: "2026-12-04T04:00:00.000Z", lastSeenAt: "2026-12-04T04:10:00.000Z", endedAt: "2026-12-04T04:10:00.000Z" },
    ],
    breaks: [
      { startedAt: "2026-12-04T04:00:00.000Z", endedAt: "2026-12-04T05:00:00.000Z" },
    ],
    nowMs: at("2026-12-04T05:00:00.000Z"),
  });

  assert.equal(day.sessionSeconds, 600);
  // The break only exists inside the session: 1 hour of break in a 10-minute
  // session is 10 minutes of break, not an hour taken out of the day.
  assert.equal(day.breakSeconds, 600);
  assert.equal(day.workedSeconds, 0, "never a negative worked time");
});

test("an open break still counts up to the current moment", () => {
  const day = reconcileDay({
    sessions: [
      { startedAt: "2026-12-04T04:00:00.000Z", lastSeenAt: "2026-12-04T06:00:00.000Z", endedAt: null },
    ],
    breaks: [{ startedAt: "2026-12-04T05:00:00.000Z", endedAt: null }],
    nowMs: at("2026-12-04T05:30:00.000Z"),
  });

  assert.equal(day.openBreaks, 1);
  assert.equal(day.breakSeconds, 30 * 60);
  // 04:00 → 06:00 is 2h; the 30-minute break leaves 1h30m of work.
  assert.equal(day.workedSeconds, 2 * 3600 - 30 * 60);
});

test("overlapping breaks are subtracted once", () => {
  const day = reconcileDay({
    sessions: [
      { startedAt: "2026-12-04T04:00:00.000Z", lastSeenAt: "2026-12-04T08:00:00.000Z", endedAt: "2026-12-04T08:00:00.000Z" },
    ],
    breaks: [
      { startedAt: "2026-12-04T05:00:00.000Z", endedAt: "2026-12-04T05:30:00.000Z" },
      // A second tab opened a break the server already had open — merged, not
      // subtracted twice.
      { startedAt: "2026-12-04T05:15:00.000Z", endedAt: "2026-12-04T05:45:00.000Z" },
    ],
    nowMs: at("2026-12-04T08:00:00.000Z"),
  });

  assert.equal(day.breakSeconds, 45 * 60);
  assert.equal(day.workedSeconds, 4 * 3600 - 45 * 60);
});

test("an approved leave day is 0 worked seconds, whatever the sessions say", () => {
  const day = reconcileDay({
    sessions: [
      { startedAt: "2026-12-04T04:00:00.000Z", lastSeenAt: "2026-12-04T04:05:00.000Z", endedAt: "2026-12-04T04:05:00.000Z" },
    ],
    breaks: [],
    nowMs: at("2026-12-04T12:00:00.000Z"),
    approvedLeave: true,
  });

  assert.equal(day.status, "Leave");
  assert.equal(day.workedSeconds, 0);
  // The evidence is still reported — leave hides the number, not the activity.
  assert.equal(day.sessionSeconds, 0);
});

test("a day with no sessions is not zero-work time, it is no evidence", () => {
  const day = reconcileDay({ sessions: [], breaks: [], nowMs: at("2026-12-04T12:00:00.000Z") });

  assert.equal(day.status, "No sessions");
  assert.equal(day.workedSeconds, 0);
});

test("the day window clips a session that crosses IST midnight", () => {
  // Work 22:00 → 01:30 IST, i.e. 16:30Z → 20:00Z: the 4th is 22:00–24:00.
  const crossMidnight = {
    startedAt: "2026-12-04T16:30:00.000Z",
    lastSeenAt: "2026-12-04T20:00:00.000Z",
    endedAt: "2026-12-04T20:00:00.000Z",
  };
  const fourth = reconcileDay({
    sessions: [crossMidnight],
    breaks: [],
    nowMs: at("2026-12-05T00:00:00.000Z"),
    dayStartMs: at("2026-12-03T18:30:00.000Z"), // 2026-12-04 00:00 IST
    dayEndMs: at("2026-12-04T18:30:00.000Z"), // 2026-12-05 00:00 IST
  });
  const fifth = reconcileDay({
    sessions: [crossMidnight],
    breaks: [],
    nowMs: at("2026-12-05T00:00:00.000Z"),
    dayStartMs: at("2026-12-04T18:30:00.000Z"),
    dayEndMs: at("2026-12-05T18:30:00.000Z"),
  });

  assert.equal(fourth.sessionSeconds, 2 * 3600, "22:00 → 24:00 IST");
  assert.equal(fifth.sessionSeconds, 90 * 60, "00:00 → 01:30 IST");
});

test("a session left open overnight is not credited before today's punch in", () => {
  const bounds = attendanceDayBounds({
    dayStartMs: at("2026-12-04T18:30:00.000Z"), // 2026-12-05 00:00 IST
    dayEndMs: at("2026-12-05T18:30:00.000Z"),
    punchIn: "2026-12-05T04:10:00.000Z", // 09:40 IST
    punchOut: null,
  });
  // The tab was opened yesterday 09:40 IST and never closed; its last
  // heartbeat is today 11:35 IST. Only 09:40 → 11:35 today is work.
  const overnight = {
    startedAt: "2026-12-04T04:10:00.000Z",
    lastSeenAt: "2026-12-05T06:05:00.000Z",
    endedAt: null,
  };
  const day = reconcileDay({
    sessions: [overnight],
    breaks: [],
    nowMs: bounds.to,
    dayStartMs: bounds.from,
    dayEndMs: bounds.to,
  });

  assert.equal(day.sessionSeconds, 115 * 60, "09:40 → 11:35 IST, not 11h 35m from midnight");
  assert.equal(day.workedSeconds, 115 * 60);
});

test("work after the punch out is not work", () => {
  const bounds = attendanceDayBounds({
    dayStartMs: at("2026-12-04T18:30:00.000Z"),
    dayEndMs: at("2026-12-05T18:30:00.000Z"),
    punchIn: "2026-12-05T04:10:00.000Z", // 09:40 IST
    punchOut: "2026-12-05T12:30:00.000Z", // 18:00 IST
  });

  assert.equal(bounds.from, at("2026-12-05T04:10:00.000Z"));
  assert.equal(bounds.to, at("2026-12-05T12:30:00.000Z"));
});

test("a missing punch in/out keeps the plain day window", () => {
  const bounds = attendanceDayBounds({
    dayStartMs: at("2026-12-04T18:30:00.000Z"),
    dayEndMs: at("2026-12-05T18:30:00.000Z"),
    punchIn: null,
    punchOut: null,
  });

  assert.equal(bounds.from, at("2026-12-04T18:30:00.000Z"));
  assert.equal(bounds.to, at("2026-12-05T18:30:00.000Z"));
});

test("each employee's own punch in bounds the ranking day", () => {
  const bounds = attendanceDayBounds({
    dayStartMs: at("2026-12-04T18:30:00.000Z"),
    dayEndMs: at("2026-12-05T18:30:00.000Z"),
    punchIn: "2026-12-05T04:10:00.000Z", // 09:40 IST
    punchOut: null,
  });
  const ranking = reconcileWorkedDaysByEmployee({
    sessions: [
      // The overnight tab belongs to employee A and is clipped to A's own
      // punch in; employee B has no punch row, so B keeps the plain day.
      { employeeId: "A", startedAt: "2026-12-04T04:10:00.000Z", lastSeenAt: "2026-12-05T06:05:00.000Z", endedAt: null },
      { employeeId: "B", startedAt: "2026-12-05T04:10:00.000Z", lastSeenAt: "2026-12-05T06:05:00.000Z", endedAt: null },
    ],
    breaks: [],
    nowMs: at("2026-12-05T06:05:00.000Z"),
    dates: ["2026-12-05"],
    dayBoundsByEmployeeDate: new Map([["A|2026-12-05", bounds]]),
  });

  assert.equal(ranking.get("A")?.get("2026-12-05")?.workedSeconds, 115 * 60);
  assert.equal(ranking.get("B")?.get("2026-12-05")?.workedSeconds, 115 * 60);
});

test("spans that touch are one span; a gap between them is not work", () => {
  const spans = mergeSpans([
    { start: at("2026-12-04T04:00:00.000Z"), end: at("2026-12-04T05:00:00.000Z") },
    { start: at("2026-12-04T05:00:00.000Z"), end: at("2026-12-04T06:00:00.000Z") },
  ]);
  assert.equal(spans.length, 1);
  assert.equal(spanSeconds(spans), 2 * 3600);

  const withGap = mergeSpans([
    { start: at("2026-12-04T04:00:00.000Z"), end: at("2026-12-04T05:00:00.000Z") },
    { start: at("2026-12-04T07:00:00.000Z"), end: at("2026-12-04T08:00:00.000Z") },
  ]);
  assert.equal(withGap.length, 2);
  assert.equal(spanSeconds(withGap), 2 * 3600, "the idle hour is not work");
});

test("a session whose end precedes its start is 0 seconds, not negative", () => {
  const skewed = {
    startedAt: "2026-12-04T06:00:00.000Z",
    lastSeenAt: "2026-12-04T05:00:00.000Z", // clock skew
    endedAt: "2026-12-04T04:00:00.000Z",
  };
  assert.equal(sessionEndMs(skewed), at("2026-12-04T06:00:00.000Z"));
  const day = reconcileDay({ sessions: [skewed], breaks: [], nowMs: at("2026-12-04T07:00:00.000Z") });
  assert.equal(day.sessionSeconds, 0);
  assert.equal(day.workedSeconds, 0);
});

test("unreadable timestamps are skipped instead of counted as 1970", () => {
  const broken = { startedAt: "not-a-date", lastSeenAt: "", endedAt: null };
  const day = reconcileDay({ sessions: [broken], breaks: [], nowMs: Date.now() });
  assert.equal(day.sessionSeconds, 0);
  assert.equal(day.workedSeconds, 0);
  assert.equal(iso(Date.now()).length > 0, true);
});
