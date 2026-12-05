"use client";

// 2026-12-04d — the ✏️ Correct / 🗑 Delete / 🕘 History controls on a
// SUBMITTED Daily Work Report row (My Recent Reports, Report History).
//
// The window is enforced by the database (update_submitted_daily_log /
// delete_submitted_daily_log, 48 hours from submitted_at); this panel only
// hides the buttons once the window is visibly over and shows the server's
// refusal when it disagrees. The 48 hours measured for hiding come from the
// row's own submitted_at, never from "today".
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  deleteSubmittedDailyLog,
  getSubmittedLogEdits,
  updateSubmittedDailyLog,
  type SubmittedLogEditHistoryRow,
} from "./actions";
import { canCorrectSubmittedReport } from "./report-window";
import { CARRIED_FORWARD_STATUS, DAILY_WORK_CATEGORIES, DAILY_WORK_STATUSES } from "./work-categories";
import { formatISTTime } from "@/lib/attendance/timer";

const PRIORITIES = ["Low", "Medium", "High", "Urgent"];

// 2026-12-05 — read once when this client module loads, never during render:
// react-hooks/purity rejects a clock read in the component body, and this only
// decides whether to OFFER the buttons (the database still refuses a stale
// edit and the refusal is shown).
const NOW_AT_LOAD_MS = Date.now();

export type SubmittedReportRow = {
  id: string;
  submittedAt: string | null;
  category: string | null;
  description: string;
  targetQty: string | null;
  qtyDone: string | null;
  workStatus: string | null;
  remarkSku: string | null;
  estimatedTimeMinutes: number | null;
  timeSpentSeconds: number;
  priority: string;
};

function minutesParts(totalMinutes: number): { h: string; m: string } {
  return {
    h: totalMinutes >= 60 ? String(Math.floor(totalMinutes / 60)) : "",
    m: totalMinutes % 60 ? String(totalMinutes % 60) : "",
  };
}

export function SubmittedReportManage({ report }: { report: SubmittedReportRow }) {
  const router = useRouter();
  const consumed = minutesParts(Math.round((report.timeSpentSeconds ?? 0) / 60));
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<SubmittedLogEditHistoryRow[] | null>(null);
  const [fields, setFields] = useState({
    category: report.category ?? DAILY_WORK_CATEGORIES[0],
    description: report.description ?? "",
    targetQty: report.targetQty ?? "",
    qtyDone: report.qtyDone ?? "",
    workStatus: report.workStatus ?? "Completed",
    remarkSku: report.remarkSku ?? "",
    priority: report.priority || "Medium",
    estimatedHours: minutesParts(report.estimatedTimeMinutes ?? 0).h,
    estimatedMinutes: minutesParts(report.estimatedTimeMinutes ?? 0).m,
    consumedHours: consumed.h,
    consumedMinutes: consumed.m,
  });

  // Server-authoritative; this only decides whether to offer the buttons.
  if (!canCorrectSubmittedReport(report.submittedAt, NOW_AT_LOAD_MS)) return null;

  function set<K extends keyof typeof fields>(key: K, value: string) {
    setFields((prev) => ({ ...prev, [key]: value }));
  }

  async function handleSave() {
    setBusy(true);
    setError(null);
    const estimated = (parseInt(fields.estimatedHours, 10) || 0) * 60 + (parseInt(fields.estimatedMinutes, 10) || 0);
    const consumedTotal = (parseInt(fields.consumedHours, 10) || 0) * 60 + (parseInt(fields.consumedMinutes, 10) || 0);
    const result = await updateSubmittedDailyLog({
      id: report.id,
      category: fields.category,
      description: fields.description,
      targetQty: fields.targetQty,
      qtyDone: fields.qtyDone,
      workStatus: fields.workStatus,
      remarkSku: fields.remarkSku,
      estimatedTimeMinutes: estimated ? String(estimated) : "",
      timeSpentMinutes: consumedTotal ? String(consumedTotal) : "",
      priority: fields.priority,
    });
    setBusy(false);
    if (result.error) {
      setError(result.error);
      return;
    }
    setEditing(false);
    setHistory(null);
    router.refresh();
  }

  async function handleDelete() {
    const ok = window.confirm(
      "Delete this submitted report? It disappears from every list and from the performance figures, but its history stays on record."
    );
    if (!ok) return;
    setBusy(true);
    setError(null);
    const result = await deleteSubmittedDailyLog(report.id);
    setBusy(false);
    if (result.error) {
      setError(result.error);
      return;
    }
    router.refresh();
  }

  async function toggleHistory() {
    if (history) {
      setHistory(null);
      return;
    }
    const rows = await getSubmittedLogEdits(report.id);
    setHistory(rows);
  }

  return (
    <div className="flex flex-col gap-1 text-xs">
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => setEditing((v) => !v)}
          className="rounded border border-slate-300 px-2 py-0.5 text-slate-600 hover:bg-slate-50 disabled:opacity-50"
        >
          ✏️ Correct
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={handleDelete}
          className="rounded border border-rose-300 px-2 py-0.5 text-rose-600 hover:bg-rose-50 disabled:opacity-50"
        >
          🗑 Delete
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={toggleHistory}
          className="rounded border border-slate-300 px-2 py-0.5 text-slate-600 hover:bg-slate-50 disabled:opacity-50"
        >
          🕘 History
        </button>
        <span className="text-[11px] text-slate-400">Correctable 48h after submitting</span>
      </div>

      {error && <p className="rounded bg-red-50 px-2 py-1 text-red-800">{error}</p>}

      {editing && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-2">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <label className="text-[11px] text-slate-500">
              Work Type
              <select
                value={fields.category}
                onChange={(e) => set("category", e.target.value)}
                className="mt-0.5 block w-full rounded border border-slate-300 px-1.5 py-1 text-xs"
              >
                {DAILY_WORK_CATEGORIES.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </label>
            <label className="text-[11px] text-slate-500">
              Work Status
              <select
                value={fields.workStatus}
                onChange={(e) => set("workStatus", e.target.value)}
                className="mt-0.5 block w-full rounded border border-slate-300 px-1.5 py-1 text-xs"
              >
                {/* A Carried Forward row's status is terminal, not editable. */}
                {fields.workStatus === CARRIED_FORWARD_STATUS && <option>{CARRIED_FORWARD_STATUS}</option>}
                {DAILY_WORK_STATUSES.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            <label className="text-[11px] text-slate-500">
              Priority
              <select
                value={fields.priority}
                onChange={(e) => set("priority", e.target.value)}
                className="mt-0.5 block w-full rounded border border-slate-300 px-1.5 py-1 text-xs"
              >
                {PRIORITIES.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </label>
            <label className="text-[11px] text-slate-500">
              Target Qty
              <input
                value={fields.targetQty}
                onChange={(e) => set("targetQty", e.target.value)}
                className="mt-0.5 block w-full rounded border border-slate-300 px-1.5 py-1 text-xs"
              />
            </label>
            <label className="text-[11px] text-slate-500">
              Qty Done
              <input
                value={fields.qtyDone}
                onChange={(e) => set("qtyDone", e.target.value)}
                className="mt-0.5 block w-full rounded border border-slate-300 px-1.5 py-1 text-xs"
              />
            </label>
            <label className="text-[11px] text-slate-500">
              Remark / SKU
              <input
                value={fields.remarkSku}
                onChange={(e) => set("remarkSku", e.target.value)}
                className="mt-0.5 block w-full rounded border border-slate-300 px-1.5 py-1 text-xs"
              />
            </label>
            <div className="text-[11px] text-slate-500">
              Estimated Time
              <div className="mt-0.5 flex items-center gap-1">
                <input
                  type="number"
                  min={0}
                  max={24}
                  value={fields.estimatedHours}
                  onChange={(e) => set("estimatedHours", e.target.value)}
                  className="w-12 rounded border border-slate-300 px-1 py-1 text-xs"
                  placeholder="h"
                />
                <span>h</span>
                <input
                  type="number"
                  min={0}
                  max={59}
                  value={fields.estimatedMinutes}
                  onChange={(e) => set("estimatedMinutes", e.target.value)}
                  className="w-12 rounded border border-slate-300 px-1 py-1 text-xs"
                  placeholder="m"
                />
                <span>m</span>
              </div>
            </div>
            <div className="text-[11px] text-slate-500">
              Time Consumed
              <div className="mt-0.5 flex items-center gap-1">
                <input
                  type="number"
                  min={0}
                  max={24}
                  value={fields.consumedHours}
                  onChange={(e) => set("consumedHours", e.target.value)}
                  className="w-12 rounded border border-slate-300 px-1 py-1 text-xs"
                  placeholder="h"
                />
                <span>h</span>
                <input
                  type="number"
                  min={0}
                  max={59}
                  value={fields.consumedMinutes}
                  onChange={(e) => set("consumedMinutes", e.target.value)}
                  className="w-12 rounded border border-slate-300 px-1 py-1 text-xs"
                  placeholder="m"
                />
                <span>m</span>
              </div>
            </div>
          </div>
          <label className="mt-2 block text-[11px] text-slate-500">
            Description
            <textarea
              value={fields.description}
              onChange={(e) => set("description", e.target.value)}
              rows={2}
              className="mt-0.5 block w-full rounded border border-slate-300 px-1.5 py-1 text-xs"
            />
          </label>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              disabled={busy || !fields.description.trim()}
              onClick={handleSave}
              className="rounded bg-blue-600 px-3 py-1 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {busy ? "Saving…" : "Save correction"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setEditing(false)}
              className="rounded border border-slate-300 px-3 py-1 text-xs text-slate-600 hover:bg-slate-50"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {history && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-2">
          {history.length === 0 ? (
            <p className="text-[11px] text-slate-400">No corrections yet.</p>
          ) : (
            <ul className="space-y-0.5">
              {history.map((h) => (
                <li key={h.id} className="text-[11px] text-slate-600">
                  <span className="font-medium text-slate-800">{h.employeeName}</span>{" "}
                  {h.action === "delete" ? "deleted it" : `changed ${h.changedFields.join(", ")}`} ·{" "}
                  {h.changedAt ? formatISTTime(h.changedAt) : "—"}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
