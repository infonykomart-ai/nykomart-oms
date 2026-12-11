"use client";

// 2026-12-09a — the employee's one-box confirmation of the automatic report.
// The numbers above are generated; this box only adds remarks and the submit
// state, so a typed number can never replace a recorded one.
import { useActionState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { submitMyDailyReport } from "./daily-report-actions";

const EMPTY_SUBMIT_STATE = { error: null, success: false, message: "" };

const STATUS_LABEL: Record<string, { text: string; className: string }> = {
  draft: { text: "Draft", className: "bg-slate-100 text-slate-600" },
  submitted: { text: "Submitted", className: "bg-sky-100 text-sky-700" },
  approved: { text: "Approved", className: "bg-emerald-100 text-emerald-700" },
  returned: { text: "Returned — please resubmit", className: "bg-amber-100 text-amber-800" },
};

export function DailyReportSubmit({
  date,
  status,
  remarks,
  reviewNote,
}: {
  date: string;
  status: string | null;
  remarks: string | null;
  reviewNote: string | null;
}) {
  const [state, formAction, pending] = useActionState(submitMyDailyReport, EMPTY_SUBMIT_STATE);
  const router = useRouter();
  // 2026-12-11 — the save action no longer revalidates the page (that made the
  // button wait 10s+ for the whole page to render). The message appears as soon
  // as the row is stored; this one refresh brings the Submitted badge in.
  useEffect(() => {
    if (state.success) router.refresh();
  }, [state, router]);
  const badge = (state.success ? STATUS_LABEL.submitted : null) ?? (status ? STATUS_LABEL[status] : null);

  return (
    <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-slate-800">Confirm today&apos;s work report</div>
          <p className="mt-0.5 text-xs text-slate-500">
            The counts are generated from recorded OMS actions. Your remarks are stored separately.
          </p>
        </div>
        {badge && <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${badge.className}`}>{badge.text}</span>}
      </div>

      {reviewNote && (
        <p className="mt-2 rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-800">Admin note: {reviewNote}</p>
      )}

      <form action={formAction} className="mt-3 space-y-2">
        <input type="hidden" name="report_date" value={date} />
        <textarea
          name="remarks"
          defaultValue={remarks ?? ""}
          rows={2}
          maxLength={2000}
          placeholder="Work done outside OMS, or a note for the admin (optional)"
          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-slate-500"
        />
        <div className="flex items-center gap-3">
          <button
            type="submit"
            disabled={pending}
            className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            {pending ? "Submitting…" : status === "submitted" ? "Update submission" : "Submit report"}
          </button>
          {state.error && <span className="text-xs text-red-600">{state.error}</span>}
          {state.success && <span className="text-xs text-emerald-600">{state.message}</span>}
        </div>
      </form>
    </div>
  );
}
