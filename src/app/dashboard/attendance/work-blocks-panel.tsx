// 2026-12-17 — Unified Work Blocks. Auto-generated draft cards grouped from
// fragmented desktop activity by task context (SKU / portal / folder), with
// interval-based duration, unique SKU/output counts and one-click confirm.
import {
  addManualWorkAction,
  confirmWorkBlockAction,
  correctWorkBlockAction,
} from "./work-block-actions";
import { WORK_CATEGORIES, type WorkBlock } from "@/lib/work-tracer/types";

type PanelBlock = WorkBlock & { id?: string };

const STATUS_LABEL: Record<string, string> = {
  pending_confirmation: "Pending confirmation",
  draft: "Draft",
  confirmed: "Confirmed",
  corrected: "Corrected",
  manager_reviewed: "Manager reviewed",
  rejected: "Rejected",
  unassigned: "Low confidence — unassigned",
};

function minutesLabel(seconds: number): string {
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

export function WorkBlocksPanel({ blocks, date }: { blocks: PanelBlock[]; date: string }) {
  if (blocks.length === 0) {
    return (
      <div className="mt-4 rounded-lg border border-slate-200 bg-white p-3">
        <div className="text-sm font-semibold text-slate-800">Unified Work Blocks</div>
        <p className="mt-0.5 text-xs text-slate-500">
          No work blocks yet for {date}. They appear after desktop activity syncs. You can add offline work (meeting, manual task) below.
        </p>
        <ManualWorkForm date={date} />
      </div>
    );
  }
  const totalSeconds = blocks.reduce((sum, b) => sum + b.activeDurationSeconds, 0);
  const uniqueSkus = new Set(
    blocks.flatMap((b) => b.skus.map((s) => (s.masterSku || s.rawSku).toUpperCase()))
  ).size;
  return (
    <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50/40 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-slate-800">Unified Work Blocks</div>
          <p className="mt-0.5 text-xs text-slate-500">
            Related application, website and file activity is merged into one work card. Time is calculated from non-overlapping active intervals.
            Confirm each card; nothing is submitted automatically.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 text-[11px]">
          <span className="rounded-full bg-white px-2 py-0.5 text-slate-600">{blocks.length} blocks</span>
          <span className="rounded-full bg-white px-2 py-0.5 text-slate-600">{minutesLabel(totalSeconds)} active</span>
          <span className="rounded-full bg-white px-2 py-0.5 text-slate-600">{uniqueSkus} unique SKU</span>
        </div>
      </div>

      <div className="mt-3 space-y-2">
        {blocks.map((b) => {
          const confirmed = ["confirmed", "corrected", "manager_reviewed"].includes(b.reviewStatus);
          const uniqueSkus = Array.from(new Set(b.skus.map((s) => s.rawSku)));
          const uniqueOutputs = b.outputs.filter((o) => o.verifiedStatus !== "duplicate");
          return (
            <div key={b.id ?? b.blockKey} className="rounded-lg border border-slate-200 bg-white p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold text-slate-800">
                    {b.portal ? `${b.portal} — ${b.category}` : b.category}
                    {b.store ? <span className="font-normal text-slate-500"> · {b.store}</span> : null}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500">
                    {minutesLabel(b.activeDurationSeconds)} active · {uniqueSkus.length} unique SKU
                    {uniqueOutputs.length > 0 ? ` · ${uniqueOutputs.length} unique output ref` : ""} · confidence {Math.round(b.confidenceScore * 100)}%
                  </div>
                </div>
                <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${confirmed ? "bg-emerald-100 text-emerald-700" : b.reviewStatus === "rejected" ? "bg-red-50 text-red-600" : "bg-amber-100 text-amber-700"}`}>
                  {STATUS_LABEL[b.reviewStatus] ?? b.reviewStatus}
                </span>
              </div>

              <p className="mt-2 text-xs text-slate-700">{b.generatedSummary}</p>

              {uniqueSkus.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {uniqueSkus.slice(0, 12).map((sku) => (
                    <span key={sku} className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-700">{sku}</span>
                  ))}
                  {uniqueSkus.length > 12 && <span className="text-[10px] text-slate-500">+{uniqueSkus.length - 12} more</span>}
                </div>
              )}
              {b.outputs.some((o) => o.verifiedStatus === "duplicate") && (
                <p className="mt-1 text-[11px] text-amber-700">
                  Duplicate output reference detected; it is counted once and the activity is kept.
                </p>
              )}

              {b.id && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {!confirmed && (
                    <form action={confirmWorkBlockAction}>
                      <input type="hidden" name="blockId" value={b.id} />
                      <input type="hidden" name="action" value="confirm" />
                      <button type="submit" className="rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500">
                        Confirm
                      </button>
                    </form>
                  )}
                  {b.reviewStatus !== "rejected" && b.reviewStatus !== "unassigned" && (
                    <form action={confirmWorkBlockAction}>
                      <input type="hidden" name="blockId" value={b.id} />
                      <input type="hidden" name="action" value="unassign" />
                      <button type="submit" className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50">
                        Mark unassigned
                      </button>
                    </form>
                  )}
                  <details className="w-full">
                    <summary className="cursor-pointer text-xs font-medium text-slate-600">Edit / correct</summary>
                    <form action={correctWorkBlockAction} className="mt-2 grid gap-2 text-xs md:grid-cols-4">
                      <input type="hidden" name="blockId" value={b.id} />
                      <label>
                        Category
                        <select name="category" defaultValue={b.category} className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1">
                          {WORK_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                        </select>
                      </label>
                      <label>
                        Portal
                        <input name="portal" defaultValue={b.portal ?? ""} className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1" />
                      </label>
                      <label>
                        Store
                        <input name="store" defaultValue={b.store ?? ""} className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1" />
                      </label>
                      <label>
                        SKUs (comma separated)
                        <input name="skus" defaultValue={uniqueSkus.join(", ")} className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1" />
                      </label>
                      <label className="md:col-span-3">
                        Note
                        <input name="note" placeholder="Why was this corrected?" className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1" />
                      </label>
                      <div className="flex items-end">
                        <button type="submit" className="rounded-md bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800">
                          Save correction
                        </button>
                      </div>
                    </form>
                  </details>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <ManualWorkForm date={date} />
    </div>
  );
}

function ManualWorkForm({ date }: { date: string }) {
  return (
    <details className="mt-3 rounded-lg border border-slate-200 bg-white p-2">
      <summary className="cursor-pointer text-xs font-medium text-slate-600">+ Add offline work (meeting / manual task)</summary>
      <form action={addManualWorkAction} className="mt-2 grid gap-2 text-xs md:grid-cols-5">
        <input type="hidden" name="date" value={date} />
        <label className="md:col-span-2">
          What did you do?
          <input name="description" required placeholder="Meeting with RD Sir" className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1" />
        </label>
        <label>
          Category
          <select name="category" defaultValue="Meeting" className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1">
            {WORK_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        <label>
          Minutes
          <input name="durationMinutes" type="number" min={1} max={1440} required className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1" />
        </label>
        <div className="flex items-end">
          <button type="submit" className="rounded-md bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800">
            Add work
          </button>
        </div>
      </form>
    </details>
  );
}
