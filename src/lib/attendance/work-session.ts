// 2026-12-04a (Phase 5) — worked time from SESSIONS minus BREAKS.
//
// The Phase 1 plan's Phase 5 gate: "20 login/logout/break/leave scenarios
// reproduce the specified attendance values, including missing logout recovery
// and multi-tab". That gate is about arithmetic, so the arithmetic lives here,
// pure and testable, instead of in a page:
//
//   * a day is the UNION of that employee's session spans, never their sum —
//     two tabs open at once are two session rows and ONE stretch of work, so
//     adding the rows would credit the same hour twice;
//   * an open session ends at its LAST heartbeat, never at "now" — a crashed
//     tab's silence after the last heartbeat is not work;
//   * breaks are unioned the same way and subtracted from the session total,
//     floored at 0 (a break that outlasts its session reads 0, not negative);
//   * an approved leave day is 0 worked seconds — leave is not work and no
//     duration is invented for it.
//
// Seconds are recomputed from the timestamps here (and in the SQL functions);
// never trusted from a client.

/**
 * Heartbeat cadence the browser sends while the tab is visible.
 *
 * 2026-12-10 — was 60s. Every heartbeat is a full serverless request (auth
 * lookup + one RPC), and the free Vercel plan hit its 4-hour Fluid Active CPU
 * limit with ~23 tabs open all day. 180s keeps worked time accurate to three
 * minutes while cutting that traffic to a third.
 */
export const HEARTBEAT_SECONDS = 180;
/** Silence after which an open session is closed at its last heartbeat. */
export const IDLE_SECONDS = 900;
/** A session with no heartbeat for this long is shown as "not seen". */
export const SESSION_STALE_SECONDS = 3 * HEARTBEAT_SECONDS;

export type WorkSession = {
  startedAt: string;
  lastSeenAt: string;
  endedAt: string | null;
};

export type AttendanceBreak = {
  startedAt: string;
  endedAt: string | null;
};

export type Span = { start: number; end: number };

function time(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** The session's real end: the stored end, else its last heartbeat. */
export function sessionEndMs(session: WorkSession): number {
  const start = time(session.startedAt);
  if (start === null) return 0;
  const seen = Math.max(start, time(session.lastSeenAt) ?? start);
  const ended = time(session.endedAt);
  return ended === null ? seen : Math.max(start, ended);
}

/** The session's start, or null when the timestamp is unusable. */
export function sessionStartMs(session: WorkSession): number | null {
  return time(session.startedAt);
}

/**
 * An open session nobody has touched for SESSION_STALE_SECONDS is stale: it is
 * closed at its last heartbeat by close_stale_work_sessions(), never extended.
 */
export function isSessionStale(
  session: WorkSession,
  nowMs: number,
  staleSeconds: number = SESSION_STALE_SECONDS
): boolean {
  if (session.endedAt) return false;
  const seen = time(session.lastSeenAt);
  if (seen === null) return true;
  return nowMs - seen > staleSeconds * 1000;
}

/** Union of spans, sorted and merged — overlapping minutes count once. */
export function mergeSpans(spans: Span[]): Span[] {
  const valid = spans
    .filter((span) => Number.isFinite(span.start) && Number.isFinite(span.end) && span.end > span.start)
    .sort((a, b) => a.start - b.start);

  const merged: Span[] = [];
  for (const span of valid) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ start: span.start, end: span.end });
    }
  }
  return merged;
}

/** Total seconds in merged spans — always recomputed, never summed twice. */
export function spanSeconds(spans: Span[]): number {
  return mergeSpans(spans).reduce(
    (total, span) => total + Math.floor((span.end - span.start) / 1000),
    0
  );
}

/**
 * The part of `spans` that falls INSIDE `windows` — break time only exists
 * inside a session: the hours after a tab's last heartbeat are not its break.
 */
export function intersectSpans(spans: Span[], windows: Span[]): Span[] {
  const outer = mergeSpans(spans);
  const inner = mergeSpans(windows);
  const overlap: Span[] = [];
  for (const span of outer) {
    for (const window of inner) {
      const start = Math.max(span.start, window.start);
      const end = Math.min(span.end, window.end);
      if (end > start) overlap.push({ start, end });
    }
  }
  return mergeSpans(overlap);
}

/**
 * The employee's own declared boundary: work only exists between the punch in
 * and the punch out. A session left open overnight (or one that outlives the
 * punch out) must not be credited before the punch in or after the punch out —
 * that is what made "Today" read 11h 35m for a tab open since yesterday, and
 * it is clipped here rather than trusted from the stored span.
 */
export function attendanceDayBounds(input: {
  dayStartMs: number;
  dayEndMs: number;
  punchIn?: string | null;
  punchOut?: string | null;
}): { from: number; to: number } {
  const { dayStartMs, dayEndMs } = input;
  const from = Math.min(
    Math.max(time(input.punchIn ?? null) ?? dayStartMs, dayStartMs),
    dayEndMs
  );
  const to = Math.max(
    Math.min(time(input.punchOut ?? null) ?? dayEndMs, dayEndMs),
    from
  );
  return { from, to };
}

/** Keep only the part of each span inside the window (an IST day). */
export function clipToWindow(spans: Span[], fromMs: number, toMs: number): Span[] {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return [];
  return mergeSpans(
    spans
      .map((span) => ({ start: Math.max(span.start, fromMs), end: Math.min(span.end, toMs) }))
      .filter((span) => span.end > span.start)
  );
}

/** Session spans, with each open session ending at its last heartbeat. */
export function sessionSpans(sessions: WorkSession[]): Span[] {
  const spans: Span[] = [];
  for (const session of sessions) {
    const start = sessionStartMs(session);
    if (start === null) continue;
    spans.push({ start, end: sessionEndMs(session) });
  }
  return mergeSpans(spans);
}

/** Break spans; an open break still counts up to `nowMs`. */
export function breakSpans(breaks: AttendanceBreak[], nowMs: number): Span[] {
  const spans: Span[] = [];
  for (const brk of breaks) {
    const start = time(brk.startedAt);
    if (start === null) continue;
    const ended = time(brk.endedAt);
    const end = ended === null ? Math.max(start, nowMs) : Math.max(start, ended);
    spans.push({ start, end });
  }
  return mergeSpans(spans);
}

export type ReconcileInput = {
  sessions: WorkSession[];
  breaks: AttendanceBreak[];
  nowMs: number;
  /** IST day window in epoch ms; everything is clipped to it when given. */
  dayStartMs?: number;
  dayEndMs?: number;
  /** Approved leave: the day is not work, whatever sessions exist. */
  approvedLeave?: boolean;
};

export type ReconciledDay = {
  /** Union of session spans, clipped to the day. */
  sessionSeconds: number;
  /** Union of break spans, clipped to the day. */
  breakSeconds: number;
  /** sessionSeconds − breakSeconds, floored at 0. */
  workedSeconds: number;
  /** Sessions that ended at their last heartbeat (no clean logout). */
  recoveredSessions: number;
  /** Sessions still open right now (they count up to their last heartbeat). */
  openSessions: number;
  openBreaks: number;
  status: "Leave" | "Worked" | "No sessions";
};

/**
 * The day's honest numbers. Never invents duration: a session with no
 * heartbeat after its start is 0 seconds long, and a break that outlasts the
 * sessions floors the worked time at 0 instead of going negative.
 */
export function reconcileDay(input: ReconcileInput): ReconciledDay {
  const sessions = input.sessions ?? [];
  const breaks = input.breaks ?? [];

  const recoveredSessions = sessions.filter(
    (session) => !session.endedAt && sessionEndMs(session) > (sessionStartMs(session) ?? 0)
  ).length;
  const openSessions = sessions.filter((session) => !session.endedAt).length;
  const openBreaks = breaks.filter((brk) => !brk.endedAt).length;

  if (input.approvedLeave) {
    return {
      sessionSeconds: 0,
      breakSeconds: 0,
      workedSeconds: 0,
      recoveredSessions,
      openSessions,
      openBreaks,
      status: "Leave",
    };
  }

  const window =
    input.dayStartMs !== undefined && input.dayEndMs !== undefined
      ? { from: input.dayStartMs, to: input.dayEndMs }
      : null;

  const sessionSpanList = window
    ? clipToWindow(sessionSpans(sessions), window.from, window.to)
    : sessionSpans(sessions);
  // A break is only ever break time INSIDE a session: an open break that runs
  // past the tab's last heartbeat contributes up to that heartbeat, never the
  // silent hours after it.
  const breaksInsideSessions = intersectSpans(breakSpans(breaks, input.nowMs), sessionSpanList);
  const breakSpanList = window
    ? clipToWindow(breaksInsideSessions, window.from, window.to)
    : breaksInsideSessions;

  const sessionSeconds = spanSeconds(sessionSpanList);
  const breakSeconds = spanSeconds(breakSpanList);
  const workedSeconds = Math.max(0, sessionSeconds - breakSeconds);

  return {
    sessionSeconds,
    breakSeconds,
    workedSeconds,
    recoveredSessions,
    openSessions,
    openBreaks,
    status: sessionSpanList.length === 0 ? "No sessions" : "Worked",
  };
}

// 2026-12-04b — worked time per IST DAY from the raw rows.
//
// Phase 5's figures are derived (sessions minus breaks). The attendance page
// and the Admin performance panel used to judge a day by the "Time Consumed"
// the employee typed on the Daily Work Report, while the card next to it was
// derived — so one day could show two different numbers and two different
// verdicts. These wrap the SAME reconcileDay() arithmetic over the days a
// screen needs (a month, a From/To range) so no page re-derives the rule.
export type DayWorked = {
  sessionSeconds: number;
  breakSeconds: number;
  workedSeconds: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** The real instant that starts an IST calendar date ("YYYY-MM-DD"). */
export function istDayStartMs(date: string): number {
  return Date.parse(`${date}T00:00:00+05:30`);
}

function workedDaysFor(
  sessions: WorkSession[],
  breaks: AttendanceBreak[],
  dates: string[],
  nowMs: number,
  dayBoundsByDate?: Map<string, { from: number; to: number }>
): Map<string, DayWorked> {
  const days = new Map<string, DayWorked>();
  for (const date of dates) {
    const declared = dayBoundsByDate?.get(date) ?? null;
    const from = declared?.from ?? istDayStartMs(date);
    if (!Number.isFinite(from)) continue;
    const to = declared?.to ?? from + DAY_MS;
    const daySessions = sessions.filter((session) => {
      const start = sessionStartMs(session);
      return start !== null && start < to && sessionEndMs(session) > from;
    });
    const dayBreaks = breaks.filter((brk) => {
      const start = time(brk.startedAt);
      if (start === null) return false;
      const end = time(brk.endedAt) ?? Math.max(start, nowMs);
      return start < to && end > from;
    });
    const day = reconcileDay({
      sessions: daySessions,
      breaks: dayBreaks,
      nowMs,
      dayStartMs: from,
      dayEndMs: to,
    });
    days.set(date, {
      sessionSeconds: day.sessionSeconds,
      breakSeconds: day.breakSeconds,
      workedSeconds: day.workedSeconds,
    });
  }
  return days;
}

/** Worked figures per IST day for every date in `dates` that saw a session. */
export function reconcileWorkedDays(input: {
  sessions: WorkSession[];
  breaks: AttendanceBreak[];
  nowMs: number;
  /** Inclusive IST dates ("YYYY-MM-DD") to produce figures for. */
  dates: string[];
  /**
   * Optional per-date attendance bounds (see attendanceDayBounds): a session
   * before that day's punch in or after its punch out is not that day's work.
   */
  dayBoundsByDate?: Map<string, { from: number; to: number }>;
}): Map<string, DayWorked> {
  return workedDaysFor(
    input.sessions ?? [],
    input.breaks ?? [],
    input.dates ?? [],
    input.nowMs,
    input.dayBoundsByDate
  );
}

export type EmployeeWorkSession = WorkSession & { employeeId: string };
export type EmployeeAttendanceBreak = AttendanceBreak & { employeeId: string };

/** Worked figures per IST day, per employee — the team-wide performance view. */
export function reconcileWorkedDaysByEmployee(input: {
  sessions: EmployeeWorkSession[];
  breaks: EmployeeAttendanceBreak[];
  nowMs: number;
  /** Inclusive IST dates ("YYYY-MM-DD") to produce figures for. */
  dates: string[];
  /**
   * Per-employee, per-date attendance bounds keyed `"<employeeId>|<date>"` —
   * each employee has their own punch in/out, so one date's bounds cannot be
   * shared across the ranking.
   */
  dayBoundsByEmployeeDate?: Map<string, { from: number; to: number }>;
}): Map<string, Map<string, DayWorked>> {
  const sessionsByEmployee = new Map<string, WorkSession[]>();
  for (const session of input.sessions ?? []) {
    const list = sessionsByEmployee.get(session.employeeId) ?? [];
    list.push({
      startedAt: session.startedAt,
      lastSeenAt: session.lastSeenAt,
      endedAt: session.endedAt,
    });
    sessionsByEmployee.set(session.employeeId, list);
  }
  const breaksByEmployee = new Map<string, AttendanceBreak[]>();
  for (const brk of input.breaks ?? []) {
    const list = breaksByEmployee.get(brk.employeeId) ?? [];
    list.push({ startedAt: brk.startedAt, endedAt: brk.endedAt });
    breaksByEmployee.set(brk.employeeId, list);
  }

  const boundsByEmployee = new Map<string, Map<string, { from: number; to: number }>>();
  for (const [key, value] of input.dayBoundsByEmployeeDate ?? []) {
    const [employeeId, date] = key.split("|");
    if (!employeeId || !date) continue;
    const byDate = boundsByEmployee.get(employeeId) ?? new Map<string, { from: number; to: number }>();
    byDate.set(date, value);
    boundsByEmployee.set(employeeId, byDate);
  }

  const out = new Map<string, Map<string, DayWorked>>();
  const employeeIds = new Set([...sessionsByEmployee.keys(), ...breaksByEmployee.keys()]);
  for (const employeeId of employeeIds) {
    const days = workedDaysFor(
      sessionsByEmployee.get(employeeId) ?? [],
      breaksByEmployee.get(employeeId) ?? [],
      input.dates ?? [],
      input.nowMs,
      boundsByEmployee.get(employeeId)
    );
    if (days.size > 0) out.set(employeeId, days);
  }
  return out;
}
