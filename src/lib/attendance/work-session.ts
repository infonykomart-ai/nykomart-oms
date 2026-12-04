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

/** Heartbeat cadence the browser sends while the tab is visible. */
export const HEARTBEAT_SECONDS = 60;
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
