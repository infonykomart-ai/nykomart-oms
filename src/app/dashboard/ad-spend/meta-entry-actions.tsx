"use client";

// 2026-12-11 — one row's approval buttons. Each click posts the entry id and
// the action; the server re-checks the capability and the current status, so
// a stale screen can never push an entry two steps forward.
import { useActionState, useState } from "react";
import { setEntryStatus, type MetaActionState } from "./meta-actions";
import { STATUS_LABEL, statusTone, type SpendStatus } from "@/lib/meta-ads/spend-rules";

const EMPTY: MetaActionState = { error: null, success: false, message: "" };

export function MetaEntryActions({
  entryId,
  status,
  canSubmit,
  canReview,
  canApprove,
}: {
  entryId: string;
  status: SpendStatus;
  canSubmit: boolean;
  canReview: boolean;
  canApprove: boolean;
}) {
  const [state, action, pending] = useActionState(setEntryStatus, EMPTY);
  const [note, setNote] = useState("");
  const [noteMode, setNoteMode] = useState<"reject" | "correction" | null>(null);

  const buttons: { action: string; label: string; tone: string }[] = [];
  if (canSubmit && (status === "DRAFT" || status === "REJECTED" || status === "CORRECTION_REQUIRED")) {
    buttons.push({ action: "submit", label: "Submit", tone: "bg-emerald-600 text-white hover:bg-emerald-700" });
  }
  if (canReview && status === "SUBMITTED") {
    buttons.push({ action: "review", label: "Start review", tone: "border border-indigo-300 text-indigo-700 hover:bg-indigo-50" });
  }
  if (canReview && (status === "SUBMITTED" || status === "UNDER_REVIEW")) {
    buttons.push({ action: "verify", label: "Verify", tone: "bg-sky-600 text-white hover:bg-sky-700" });
  }
  if (canApprove && status === "VERIFIED") {
    buttons.push({ action: "approve", label: "Approve", tone: "bg-emerald-600 text-white hover:bg-emerald-700" });
  }

  const canReject = canReview && ["SUBMITTED", "UNDER_REVIEW", "VERIFIED"].includes(status);

  return (
    <div className="flex flex-col items-end gap-1">
      <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusTone(status)}`}>
        {STATUS_LABEL[status]}
      </span>
      {buttons.length > 0 && (
        <form action={action} className="flex flex-wrap justify-end gap-1">
          <input type="hidden" name="entry_id" value={entryId} />
          <input type="hidden" name="note" value={note} />
          {buttons.map((b) => (
            <button
              key={b.action}
              name="entry_action"
              value={b.action}
              disabled={pending}
              className={`rounded-md px-2 py-1 text-[11px] font-semibold disabled:opacity-50 ${b.tone}`}
            >
              {pending ? "…" : b.label}
            </button>
          ))}
        </form>
      )}
      {canReject && (
        <details className="text-right">
          <summary className="cursor-pointer text-[11px] text-slate-500 hover:text-rose-600">Send back</summary>
          <form action={action} className="mt-1 flex flex-col items-end gap-1">
            <input type="hidden" name="entry_id" value={entryId} />
            <textarea
              name="note"
              required
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="What must be fixed?"
              className="w-48 rounded-md border border-slate-300 px-2 py-1 text-[11px]"
              rows={2}
            />
            <div className="flex gap-1">
              <button
                name="entry_action"
                value="correction"
                disabled={pending}
                onClick={() => setNoteMode("correction")}
                className="rounded-md border border-orange-300 px-2 py-1 text-[11px] font-semibold text-orange-800 hover:bg-orange-50"
              >
                Correction
              </button>
              <button
                name="entry_action"
                value="reject"
                disabled={pending}
                onClick={() => setNoteMode("reject")}
                className="rounded-md bg-rose-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-rose-700"
              >
                Reject
              </button>
            </div>
          </form>
        </details>
      )}
      {noteMode && <span className="sr-only">{noteMode}</span>}
      {state.error && <span className="max-w-48 text-right text-[11px] text-red-600">{state.error}</span>}
      {state.success && <span className="max-w-48 text-right text-[11px] text-emerald-700">{state.message}</span>}
    </div>
  );
}
