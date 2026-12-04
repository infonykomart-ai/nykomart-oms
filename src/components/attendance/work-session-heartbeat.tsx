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
import { useEffect } from "react";
import { HEARTBEAT_SECONDS } from "@/lib/attendance/work-session";

const SESSION_STORAGE_KEY = "oms.activity.session";

function sessionKey(): string {
  try {
    const existing = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (existing) return existing;
    const fresh = crypto.randomUUID();
    sessionStorage.setItem(SESSION_STORAGE_KEY, fresh);
    return fresh;
  } catch {
    // Private mode / storage disabled — no tab key, so no session is claimed.
    return "";
  }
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
    const key = sessionKey();
    if (!key) return;

    let stopped = false;
    const beat = () => {
      if (stopped || document.visibilityState !== "visible") return;
      send({ event: "heartbeat", sessionKey: key });
    };

    send({ event: "start", sessionKey: key });
    const timer = window.setInterval(beat, HEARTBEAT_SECONDS * 1000);

    // Coming back to a visible tab sends one immediate heartbeat, so the gap
    // while it was hidden stays a gap instead of being credited later.
    const onVisible = () => {
      if (document.visibilityState === "visible") beat();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return null;
}
