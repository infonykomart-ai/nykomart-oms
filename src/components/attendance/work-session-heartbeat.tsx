"use client";

// 2026-12-04a (Phase 5) — the browser half of a work session.
//
// A session is a row per login per TAB (session_key is the same per-tab key the
// activity page-view tracker uses, so a view and a session describe the same
// tab). Mounted once in dashboard/layout.tsx, so no page needs its own code.
//
// Cheap by contract, exactly like the page-view beacon:
//   * start once per tab, then a heartbeat every HEARTBEAT_SECONDS while the
//     tab is VISIBLE (a hidden tab is not work, and must not keep a session
//     alive forever);
//   * a lost heartbeat is acceptable — the server closes the session at its
//     last heartbeat, so silence can never invent time;
//   * nothing on this path can block or surface an error to the employee.
//
// 2026-12-05 — "11h 35m ... jab employee ne koi report update nahi ki": a
// session's span is started_at → LAST heartbeat, so ONE heartbeat after a
// lunch break, a meeting or a sleeping laptop moved the end to "now" and the
// silent gap was credited as work (11h 35m for a day nobody worked past
// lunch). A heartbeat now only extends a session that was seen within
// ACTIVITY_GRACE_SECONDS: after a longer silence the tab claims a NEW session
// (and a restored tab never re-extends its previous one), so the old session
// still ends at its own last heartbeat and the gap stays a gap.
import { useEffect } from "react";
import { HEARTBEAT_SECONDS } from "@/lib/attendance/work-session";

const SESSION_KEY_STORAGE = "oms.activity.session";
const SESSION_SEEN_STORAGE = "oms.activity.session.seen";
/** No user input for this long is not evidence of work. */
const ACTIVITY_GRACE_MS = 10 * 60 * 1000;
/** Anything the employee does counts as "still here"; scrolling included. */
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

function readStored(key: string): string {
  try {
    return sessionStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeStored(key: string, value: string) {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // Private mode / storage disabled — the session just cannot persist.
  }
}

/** A brand new per-tab key, stored so a reload can reuse it. */
function newSession(): string {
  let key = "";
  try {
    key = crypto.randomUUID();
  } catch {
    return "";
  }
  writeStored(SESSION_KEY_STORAGE, key);
  writeStored(SESSION_SEEN_STORAGE, String(Date.now()));
  return key;
}

/**
 * The tab's session key. A stored key last seen longer ago than the grace
 * window is NOT reused: `start_work_session` would move its last heartbeat to
 * now and credit the gap the employee was away.
 */
function claimSession(): string {
  const stored = readStored(SESSION_KEY_STORAGE);
  const seen = Number(readStored(SESSION_SEEN_STORAGE) || 0);
  if (!stored || !Number.isFinite(seen) || Date.now() - seen > ACTIVITY_GRACE_MS) {
    return newSession();
  }
  return stored;
}

function send(payload: { event: "start" | "heartbeat" | "end"; sessionKey: string }) {
  try {
    void fetch("/api/attendance/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {
      /* a lost heartbeat is acceptable; the server never invents the gap */
    });
  } catch {
    /* fetch unavailable — ignore */
  }
}

export function WorkSessionHeartbeat() {
  useEffect(() => {
    let key = claimSession();
    if (!key) return;

    let stopped = false;
    let lastActivityMs = Date.now();

    const start = () => {
      writeStored(SESSION_SEEN_STORAGE, String(Date.now()));
      send({ event: "start", sessionKey: key });
    };

    /** After a silence: claim a new session, never re-extend the old one. */
    const rotate = () => {
      const fresh = newSession();
      if (!fresh) return;
      key = fresh;
      lastActivityMs = Date.now();
      send({ event: "start", sessionKey: key });
    };

    const beat = () => {
      if (stopped || document.visibilityState !== "visible") return;
      // Nobody has touched this tab for longer than the grace window: the
      // silence is not work, so no heartbeat is sent and the session keeps
      // ending at its last real one.
      if (Date.now() - lastActivityMs > ACTIVITY_GRACE_MS) return;
      writeStored(SESSION_SEEN_STORAGE, String(Date.now()));
      send({ event: "heartbeat", sessionKey: key });
    };

    const onActivity = () => {
      const idleMs = Date.now() - lastActivityMs;
      lastActivityMs = Date.now();
      if (idleMs > ACTIVITY_GRACE_MS) rotate();
    };

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      // Coming back after a long stretch away is a NEW session, not a replay
      // of the time that passed while the tab was in the background.
      if (Date.now() - lastActivityMs > ACTIVITY_GRACE_MS) rotate();
      else beat();
    };

    start();
    const timer = window.setInterval(beat, HEARTBEAT_SECONDS * 1000);

    for (const event of ACTIVITY_EVENTS) {
      window.addEventListener(event, onActivity, { passive: true });
    }
    // A scroll inside any scrollable container does not bubble to window, so
    // the capture phase is what catches it.
    document.addEventListener("scroll", onActivity, { capture: true, passive: true });
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      stopped = true;
      window.clearInterval(timer);
      for (const event of ACTIVITY_EVENTS) {
        window.removeEventListener(event, onActivity);
      }
      document.removeEventListener("scroll", onActivity, { capture: true });
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return null;
}
