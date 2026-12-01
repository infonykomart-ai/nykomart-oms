"use client";

// 2026-12-02 — page views for the activity system (Phase 2).
//
// Mounted ONCE in dashboard/layout.tsx, so no page component has to know this
// exists: every route change under /dashboard sends one beacon with its path.
// Page views are stored separately from real work actions (event_source =
// 'page_view', verb = 'view') and are never counted as work output — the plan
// is explicit that a view is not an activity.
//
// Cheap by construction: one fetch per distinct pathname per tab, keepalive so
// a navigation mid-flight does not drop it, and no retries (a lost view is
// acceptable; a lost write is not).
import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";

const SESSION_STORAGE_KEY = "oms.activity.session";

function sessionKey(): string {
  try {
    const existing = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (existing) return existing;
    const fresh = crypto.randomUUID();
    sessionStorage.setItem(SESSION_STORAGE_KEY, fresh);
    return fresh;
  } catch {
    // Private mode / storage disabled — still track, just without tab keys.
    return "";
  }
}

export function PageViewTracker() {
  const pathname = usePathname();
  const lastSent = useRef<string | null>(null);

  useEffect(() => {
    if (!pathname || pathname === lastSent.current) return;
    lastSent.current = pathname;
    try {
      void fetch("/api/activity/view", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: pathname,
          sessionKey: sessionKey(),
          viewedAt: new Date().toISOString(),
        }),
        keepalive: true,
      }).catch(() => {
        /* a lost page view must never surface to the employee */
      });
    } catch {
      /* fetch unavailable — ignore */
    }
  }, [pathname]);

  return null;
}
