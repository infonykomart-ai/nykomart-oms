"use client";

// Shown before Logout or Punch Out when today's report is not submitted yet.
// The employee can submit the report first, leave without submitting, or go
// back. Leaving is never blocked: both choices always work.
export function LeaveReportDialog({
  open,
  leaveAction,
  busy,
  error,
  onSubmitAndLeave,
  onLeaveOnly,
  onCancel,
}: {
  open: boolean;
  leaveAction: "Logout" | "Punch Out";
  busy: "submit" | "leave" | null;
  error: string | null;
  onSubmitAndLeave: () => void;
  onLeaveOnly: () => void;
  onCancel: () => void;
}) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-md rounded-xl bg-white p-4 shadow-xl">
        <h3 className="text-sm font-semibold text-slate-900">Today&apos;s report is not submitted yet</h3>
        <p className="mt-1 text-xs text-slate-600">
          Submit your Daily Work Report first, or continue {leaveAction.toLowerCase()} without submitting. Your
          tracker time and website/folder summary are already in the report rows.
        </p>
        {error && <p className="mt-2 rounded-md bg-red-50 px-2 py-1 text-xs text-red-700">{error}</p>}
        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy !== null}
            onClick={onSubmitAndLeave}
            className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            {busy === "submit" ? "Submitting..." : `Submit report & ${leaveAction}`}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={onLeaveOnly}
            className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
          >
            {busy === "leave" ? "Please wait..." : `${leaveAction} without submitting`}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={onCancel}
            className="ml-auto rounded-lg px-3 py-1.5 text-xs font-medium text-slate-500 hover:text-slate-800 disabled:opacity-60"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
