"use client";

// 2026-12-04c — per-task Edit / Delete inside the 48-hour window, plus who
// changed it and when.
//
// The window is shown from the task's OWN created_at (see edit-window.ts), so
// a back-dated task counts from its back date. The database enforces the same
// 48 hours; after it closes these buttons disappear but the history stays
// readable, so "kisne kab edit kiya" is never lost.
import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { canChangeTask, taskWindowRemainingMs } from "./edit-window";
import { deleteTask, getTaskEdits, updateTask, type TaskEditHistoryRow } from "./actions";
import { formatDuration } from "@/lib/attendance/timer";

const PRIORITIES = ["Low", "Medium", "High", "Urgent"];

export type ManageableTask = {
  id: string;
  createdAt: string;
  description: string;
  category: string | null;
  priority: string;
  deadline: string | null;
  website: string | null;
};

/** "04 Dec 2026, 7:42 PM" in IST — the same zone the rest of the app reads in. */
function istDateTime(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "—";
  return new Date(parsed).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const FIELD_LABEL: Record<string, string> = {
  description: "description",
  category: "category",
  priority: "priority",
  deadline: "deadline",
  website: "website",
};

export function TaskManage({ task }: { task: ManageableTask }) {
  const router = useRouter();
  // Read once on mount — no clock is read during render (react-hooks/purity).
  const [nowMs] = useState(() => Date.now());
  const [editing, setEditing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [edits, setEdits] = useState<TaskEditHistoryRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [form, setForm] = useState({
    description: task.description,
    category: task.category ?? "",
    priority: task.priority,
    deadline: task.deadline ?? "",
    website: task.website ?? "",
  });

  const editable = canChangeTask(task.createdAt, nowMs);
  const remainingMs = taskWindowRemainingMs(task.createdAt, nowMs);

  useEffect(() => {
    // Loaded only when asked (a page of tasks must not fire one request per
    // row), and only once per task — a save/delete clears it to reload.
    if (!showHistory || edits !== null) return;
    let cancelled = false;
    getTaskEdits(task.id)
      .then((rows) => {
        if (!cancelled) setEdits(rows);
      })
      .catch(() => {
        if (!cancelled) setEdits([]);
      });
    return () => {
      cancelled = true;
    };
  }, [showHistory, edits, task.id]);

  function handleSave() {
    startTransition(async () => {
      const result = await updateTask(task.id, form);
      if (result.error) {
        setError(result.error);
        return;
      }
      setError(null);
      setEditing(false);
      setEdits(null);
      router.refresh();
    });
  }

  function handleDelete() {
    if (!window.confirm("Delete this task? It disappears from every list; its edit history stays on record.")) return;
    startTransition(async () => {
      const result = await deleteTask(task.id);
      if (result.error) {
        setError(result.error);
        return;
      }
      setError(null);
      setEdits(null);
      router.refresh();
    });
  }

  return (
    <div className="mt-2 border-t border-slate-100 pt-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {editable && (
          <>
            <button
              type="button"
              disabled={pending}
              onClick={() => setEditing((value) => !value)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {editing ? "Close" : "✏️ Edit"}
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={handleDelete}
              className="rounded-lg border border-rose-200 bg-white px-2.5 py-1 font-semibold text-rose-600 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              🗑 Delete
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => setShowHistory((value) => !value)}
          className="text-slate-500 hover:underline"
        >
          🕘 History{edits && edits.length > 0 ? ` (${edits.length})` : ""}
        </button>
        <span className="text-slate-400">
          {editable
            ? `Editable for ${formatDuration(Math.round(remainingMs / 1000))} more (added ${istDateTime(task.createdAt)})`
            : `Edit/delete window closed (added ${istDateTime(task.createdAt)})`}
        </span>
      </div>

      {error && <p className="mt-2 rounded-lg bg-rose-50 px-2.5 py-1.5 text-rose-700">{error}</p>}

      {editing && editable && (
        <div className="mt-2 grid grid-cols-1 gap-2 rounded-lg border border-slate-200 bg-slate-50/60 p-2.5 sm:grid-cols-2">
          <label className="flex flex-col gap-1 sm:col-span-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Description</span>
            <textarea
              value={form.description}
              onChange={(event) => setForm((prev) => ({ ...prev, description: event.target.value }))}
              rows={2}
              className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-800"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Category</span>
            <input
              value={form.category}
              onChange={(event) => setForm((prev) => ({ ...prev, category: event.target.value }))}
              className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-800"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Priority</span>
            <select
              value={form.priority}
              onChange={(event) => setForm((prev) => ({ ...prev, priority: event.target.value }))}
              className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-800"
            >
              {PRIORITIES.map((priority) => (
                <option key={priority} value={priority}>
                  {priority}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Deadline</span>
            <input
              type="date"
              value={form.deadline}
              onChange={(event) => setForm((prev) => ({ ...prev, deadline: event.target.value }))}
              className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-800"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Website</span>
            <input
              value={form.website}
              onChange={(event) => setForm((prev) => ({ ...prev, website: event.target.value }))}
              className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-800"
            />
          </label>
          <div className="sm:col-span-2">
            <button
              type="button"
              disabled={pending}
              onClick={handleSave}
              className="rounded-lg bg-slate-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {pending ? "Saving…" : "Save changes"}
            </button>
          </div>
        </div>
      )}

      {showHistory && (
        <div className="mt-2 space-y-1">
          {edits === null ? (
            <p className="text-slate-400">Loading history…</p>
          ) : edits.length === 0 ? (
            <p className="text-slate-400">No edits yet — only the employee who added it, {istDateTime(task.createdAt)}.</p>
          ) : (
            edits.map((edit) => (
              <div key={edit.id} className="rounded border border-slate-100 px-2.5 py-1.5 text-slate-600">
                <span className="font-medium text-slate-800">{edit.employeeName}</span>{" "}
                {edit.action === "delete"
                  ? "deleted this task"
                  : `edited ${edit.changedFields.map((field) => FIELD_LABEL[field] ?? field).join(", ")}`}{" "}
                <span className="text-slate-400">· {istDateTime(edit.changedAt)}</span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
