"use client";

import { useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useRouter } from "next/navigation";
import { punchOutOnLogout } from "@/app/dashboard/attendance/actions";
import { getTodayReportLeaveStatus, submitTodayReportForLeave } from "@/app/dashboard/attendance/daily-report-actions";
import { LeaveReportDialog } from "./leave-report-dialog";

export function LogoutButton() {
  const router = useRouter();
  const supabase = createClient();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [busy, setBusy] = useState<"submit" | "leave" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function doLogout() {
    // 2026-08-11: "LOGOUT KARTE HI PUNCH OUT" — while the session is
    // still valid, before signing out. Best-effort: logout proceeds
    // regardless of what this does (see punchOutOnLogout's own
    // comment) — attendance must never trap someone in a signed-in
    // state just because a write failed.
    //
    // 2026-12-04a (Phase 5) — close today's work session too, while the
    // cookie is still valid. Same best-effort contract as the punch: a
    // failed beacon must never keep someone signed in. The server only
    // records reason 'logout' here, and closes any missed session at its
    // last heartbeat instead.
    try {
      const key = sessionStorage.getItem("oms.activity.session") ?? "";
      if (key) {
        navigator.sendBeacon?.(
          "/api/attendance/session",
          new Blob([JSON.stringify({ event: "end", sessionKey: key })], { type: "application/json" })
        );
      }
    } catch {
      /* storage/sendBeacon unavailable — the idle sweep closes it instead */
    }
    await punchOutOnLogout().catch(() => {});
    await supabase.auth.signOut();
    router.push("/login");
    router.refresh();
  }

  return (
    <>
      <button
        onClick={async () => {
          // 2026-10-01: "SAAM KO ... LOGOUT KARNE KA OPTION AAJE JIS SE PUNCH
          // OUT HO JAYE; AGAR LOGOUT NAHI KARE TO PUNCH OUT NAHI HOYE" —
          // when today's punch is still open, ask FIRST (explicit evening
          // punch-out option); cancelling logs out WITHOUT punching out.
          // 2026-12-16 — if today's report is not submitted yet, show a
          // Submit report option FIRST (evening or half-day logout).
          const status = await getTodayReportLeaveStatus().catch(() => null);
          if (status?.needsReport) {
            setError(null);
            setDialogOpen(true);
            return;
          }
          if (
            status?.openPunch &&
            !window.confirm(
              "Today's Punch In is still open.\nLogging out will record your Punch Out with the current time.\n\nContinue?"
            )
          ) {
            return;
          }
          await doLogout();
        }}
        className="oms-icon-btn rounded-lg border border-[var(--oms-surface-border)] px-3 py-1.5 text-sm font-medium text-[var(--oms-text-muted)] hover:text-[var(--oms-text)]"
      >
        Logout
      </button>
      <LeaveReportDialog
        open={dialogOpen}
        leaveAction="Logout"
        busy={busy}
        error={error}
        onCancel={() => setDialogOpen(false)}
        onLeaveOnly={async () => {
          setBusy("leave");
          setDialogOpen(false);
          setBusy(null);
          await doLogout();
        }}
        onSubmitAndLeave={async () => {
          setBusy("submit");
          setError(null);
          const res = await submitTodayReportForLeave().catch(() => ({ error: "Could not submit the report." }));
          if (res.error) {
            setError(res.error);
            setBusy(null);
            return;
          }
          setDialogOpen(false);
          setBusy(null);
          await doLogout();
        }}
      />
    </>
  );
}
