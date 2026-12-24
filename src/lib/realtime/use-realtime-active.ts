"use client";

// 2026-12-24 (load) — a hidden tab or an embedded preview iframe should not
// keep Supabase Realtime channels open. It costs connections and broadcast
// work on every channel while nobody is looking at the tab. Components call
// this hook and skip their subscription while it returns false; they
// subscribe again when the tab becomes visible.
import { useEffect, useState } from "react";

export function useRealtimeActive(enabled = true): boolean {
  const [visible, setVisible] = useState(() =>
    typeof document === "undefined" ? true : !document.hidden
  );

  useEffect(() => {
    if (!enabled) return;
    const onVisibility = () => setVisible(!document.hidden);
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [enabled]);

  return enabled && visible;
}
