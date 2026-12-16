"use client";

import { useActionState, startTransition, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  manualPunchIn,
  manualPunchOut,
  manualBreakStart,
  manualBreakEnd,
  type SimpleActionState,
} from "./actions";
import { getTodayReportLeaveStatus, submitTodayReportForLeave } from "./daily-report-actions";
import { LeaveReportDialog } from "@/components/leave-report-dialog";

const initialState: SimpleActionState = { error: null, success: false };

// 2026-10-02 — TeamOffice parity: the punch buttons ask the browser for a
// one-shot geolocation fix (stored into attendance.punch_in/out_lat,lng →
// Location/GPS reports). Strictly best-effort by contract: denied
// permission, unsupported browser or a slow fix all resolve to null and
// the punch proceeds WITHOUT coordinates — GPS can never block a punch.
// maximumAge 60s lets a cached fix answer instantly (no prompt round-trip
// on every punch); timeout 5s caps the worst case.
async function geolocationBestEffort(): Promise<{ lat: number; lng: number } | null> {
  if (typeof navigator === "undefined" || !navigator.geolocation) return null;
  return new Promise((resolve) => {
    try {
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
        () => resolve(null),
        { enableHighAccuracy: false, timeout: 5000, maximumAge: 60_000 }
      );
    } catch {
      resolve(null);
    }
  });
}

export function PunchButtons({
  punchedIn,
  punchedOut,
  onBreak,
}: {
  punchedIn: boolean;
  punchedOut: boolean;
  onBreak: boolean;
}) {
  const router = useRouter();
  const [inState, inAction, inPending] = useActionState(manualPunchIn, initialState);
  const [outState, outAction, outPending] = useActionState(manualPunchOut, initialState);
  // 2026-12-04a (Phase 5) — Break / Resume work. The break is a stored
  // interval (attendance_breaks), not a paused punch: net working time is
  // sessions minus these intervals, computed on read.
  const [breakState, breakAction, breakPending] = useActionState(manualBreakStart, initialState);
  const [resumeState, resumeAction, resumePending] = useActionState(manualBreakEnd, initialState);
  // Which break button was pressed last, so Break/Resume can never both read
  // "done" at once (breakState.success stays true after a later Resume).
  const [lastBreakAction, setLastBreakAction] = useState<"break" | "resume" | null>(null);

  // 2026-12-11 — "buttons properly work nahi karte": every action used to
  // revalidate the whole Attendance page, a >10s render, so a click sat on
  // "Punching Out..."/"Saving..." for ten seconds and looked dead. The server
  // actions now only write; the button reads its own action result at once
  // (below) and this refresh brings the card's times up in the background.
  useEffect(() => {
    if (inState.success) router.refresh();
  }, [inState, router]);
  useEffect(() => {
    if (outState.success) router.refresh();
  }, [outState, router]);
  useEffect(() => {
    if (breakState.success) router.refresh();
  }, [breakState, router]);
  useEffect(() => {
    if (resumeState.success) router.refresh();
  }, [resumeState, router]);

  /** "Waiting for location fix" — shown between the click and the dispatch. */
  const [locating, setLocating] = useState<"in" | "out" | null>(null);
  // 2026-12-16 — before Punch Out (for example half day), show a Submit report
  // option first when today's report is not submitted yet.
  const [leaveDialogOpen, setLeaveDialogOpen] = useState(false);
  const [leaveBusy, setLeaveBusy] = useState<"submit" | "leave" | null>(null);
  const [leaveError, setLeaveError] = useState<string | null>(null);
  const isPunchedIn = punchedIn || inState.success;
  const isPunchedOut = punchedOut || outState.success;
  const isOnBreak =
    lastBreakAction === "break"
      ? breakState.success
      : lastBreakAction === "resume"
        ? !resumeState.success && onBreak
        : onBreak;

  async function fire(kind: "in" | "out") {
    setLocating(kind);
    try {
      const geo = await geolocationBestEffort();
      const fd = new FormData();
      if (geo) {
        fd.set("lat", String(geo.lat));
        fd.set("lng", String(geo.lng));
      }
      startTransition(() => (kind === "in" ? inAction : outAction)(fd));
    } finally {
      setLocating(null);
    }
  }

  async function requestPunchOut() {
    const status = await getTodayReportLeaveStatus().catch(() => null);
    if (status?.needsReport) {
      setLeaveError(null);
      setLeaveDialogOpen(true);
      return;
    }
    await fire("out");
  }

  function toggleBreak() {
    setLastBreakAction(isOnBreak ? "resume" : "break");
    const fd = new FormData();
    startTransition(() => (isOnBreak ? resumeAction : breakAction)(fd));
  }

  const breakBusy = breakPending || resumePending;

  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button"
        disabled={isPunchedIn || inPending || locating !== null}
        onClick={() => fire("in")}
        className="rounded-lg bg-green-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-green-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {locating === "in" ? "📍 Locating..." : inPending ? "Punching In..." : isPunchedIn ? "✓ Punched In" : "▶ Punch In"}
      </button>
      <button
        type="button"
        disabled={!isPunchedIn || isPunchedOut || outPending || locating !== null}
        onClick={requestPunchOut}
        className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {locating === "out" ? "📍 Locating..." : outPending ? "Punching Out..." : isPunchedOut ? "✓ Punched Out" : "■ Punch Out"}
      </button>
      {/* A break only exists inside an open working day: both ends of the
          day are refused by the server too, not just disabled here. */}
      <button
        type="button"
        disabled={!isPunchedIn || isPunchedOut || breakBusy}
        onClick={toggleBreak}
        className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-2 text-sm font-semibold text-amber-800 transition hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {breakBusy ? "Saving..." : isOnBreak ? "▶ Resume work" : "☕ Break"}
      </button>
      <LeaveReportDialog
        open={leaveDialogOpen}
        leaveAction="Punch Out"
        busy={leaveBusy}
        error={leaveError}
        onCancel={() => setLeaveDialogOpen(false)}
        onLeaveOnly={async () => {
          setLeaveBusy("leave");
          setLeaveDialogOpen(false);
          setLeaveBusy(null);
          await fire("out");
        }}
        onSubmitAndLeave={async () => {
          setLeaveBusy("submit");
          setLeaveError(null);
          const res = await submitTodayReportForLeave().catch(() => ({ error: "Could not submit the report." }));
          if (res.error) {
            setLeaveError(res.error);
            setLeaveBusy(null);
            return;
          }
          setLeaveDialogOpen(false);
          setLeaveBusy(null);
          await fire("out");
        }}
      />
      {inState.error && <p className="text-xs text-red-600">{inState.error}</p>}
      {outState.error && <p className="text-xs text-red-600">{outState.error}</p>}
      {breakState.error && <p className="text-xs text-red-600">{breakState.error}</p>}
      {resumeState.error && <p className="text-xs text-red-600">{resumeState.error}</p>}
    </div>
  );
}
