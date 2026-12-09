"use client";

// "My Tasks" — tasks assigned TO the signed-in employee, with the same
// live Start/Pause watch as the Daily Work Report (see
// src/lib/attendance/timer.ts), matching the legacy tool's per-task ▶
// Start / ⏸ Pause / ✔ Done buttons + live elapsed-time display.
import { useEffect, useState } from "react";
import { startTaskTimer, pauseTaskTimer, markTaskDone, cancelOwnTask, reopenOwnTask, startTaskBreak, endTaskBreak } from "./actions";
import { liveElapsedSeconds, liveElapsedSecondsForToday, liveWorkedSeconds, formatDuration, formatISTTime } from "@/lib/attendance/timer";
import { sortTasksByPriority, isCarriedForwardTask } from "./priority-order";
import { TaskManage } from "./task-manage";

export type TaskRow = {
  id: string;
  website: string | null;
  category: string | null;
  priority: string;
  deadline: string | null;
  status: string;
  description: string;
  created_at: string;
  assignedByName: string;
  timerStartedAt: string | null;
  timeSpentSeconds: number;
  firstStartedAt: string | null;
  lastPausedAt: string | null;
  // 2026-09-09: seconds already committed to today's (IST) breakdown row in
  // task_daily_time_log, as of the last Start/Pause/Done. The live "today so
  // far" figure shown in the UI is this plus whatever's accrued since, via
  // liveElapsedSecondsForToday() — mirrors how timeSpentSeconds (lifetime)
  // + liveElapsedSeconds() already works. Never touches the lifetime total.
  todaySeconds: number;
  /** Phase 5 (2026-12-02g) — closed break seconds on this task. */
  breakSeconds: number;
  /** Start of the OPEN break, or null when the employee is working. */
  breakStartedAt: string | null;
  /** 2026-12-09a — previous owners, newest first. Empty = never reassigned. */
  assignmentHistory?: { fromName: string; toName: string; changedAt: string }[];
};

const PRIORITY_BADGE: Record<string, string> = {
  Low: "bg-slate-100 text-slate-500",
  Medium: "bg-sky-100 text-sky-700",
  High: "bg-amber-100 text-amber-700",
  Urgent: "bg-red-100 text-red-700",
};
const STATUS_BADGE: Record<string, string> = {
  Pending: "bg-slate-100 text-slate-600",
  "In Progress": "bg-sky-100 text-sky-700",
  Done: "bg-green-100 text-green-700",
  // 2026-12-02c (Phase 4) — a cancelled task stays on the screen so it can be
  // reopened; it is no longer silently deleted.
  Cancelled: "bg-slate-200 text-slate-600",
};

export function TaskList({ tasks }: { tasks: TaskRow[] }) {
  const [rows, setRows] = useState(tasks);
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    // Re-sync local rows whenever the server sends fresh tasks (e.g. after
    // a revalidatePath from another tab/device) — this component's own
    // Start/Pause handlers already update `rows` optimistically, this just
    // keeps it from going stale relative to the server.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRows(tasks);
  }, [tasks]);

  const anyRunning = rows.some((r) => r.timerStartedAt);
  useEffect(() => {
    if (!anyRunning) return;
    const interval = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [anyRunning]);

  function withPending<T>(id: string, fn: () => Promise<T>): Promise<T> {
    setPendingIds((prev) => new Set(prev).add(id));
    return fn().finally(() => setPendingIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    }));
  }

  async function handleStart(id: string) {
    const result = await withPending(id, () => startTaskTimer(id));
    if (!result.error) {
      setRows((prev) => prev.map((r) => (r.id === id ? { ...r, timerStartedAt: result.timerStartedAt, timeSpentSeconds: result.timeSpentSeconds, firstStartedAt: result.firstStartedAt, status: result.status ?? r.status, todaySeconds: result.todaySeconds, breakSeconds: result.breakSeconds ?? r.breakSeconds, breakStartedAt: null } : r)));
    }
  }
  async function handlePause(id: string) {
    const result = await withPending(id, () => pauseTaskTimer(id));
    if (!result.error) {
      // Stopping the timer closes an open break in the database, so the row is
      // updated to "not on a break" with the refreshed closed-break total.
      setRows((prev) => prev.map((r) => (r.id === id ? { ...r, timerStartedAt: result.timerStartedAt, timeSpentSeconds: result.timeSpentSeconds, lastPausedAt: result.lastPausedAt, todaySeconds: result.todaySeconds, breakSeconds: result.breakSeconds ?? r.breakSeconds, breakStartedAt: null } : r)));
    }
  }
  async function handleBreak(id: string) {
    const result = await withPending(id, () => startTaskBreak(id));
    if (result.error) {
      setActionError(result.error);
      return;
    }
    setActionError(null);
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, breakStartedAt: result.breakStartedAt, breakSeconds: result.breakSeconds } : r)));
  }
  async function handleResumeWork(id: string) {
    const result = await withPending(id, () => endTaskBreak(id));
    if (result.error) {
      setActionError(result.error);
      return;
    }
    setActionError(null);
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, breakStartedAt: null, breakSeconds: result.breakSeconds } : r)));
  }
  async function handleCancel(id: string) {
    const reason = window.prompt("Cancel this task — reason (optional)?");
    if (reason === null) return; // dismissed the prompt = change nothing
    const result = await withPending(id, () => cancelOwnTask(id, reason));
    if (result.error) {
      setActionError(result.error);
      return;
    }
    setActionError(null);
    setRows((prev) =>
      prev.map((r) =>
        r.id === id
          ? { ...r, status: result.status ?? "Cancelled", timerStartedAt: null, timeSpentSeconds: result.timeSpentSeconds, lastPausedAt: new Date().toISOString() }
          : r
      )
    );
  }
  async function handleReopen(id: string) {
    if (!window.confirm("Reopen this task? Its history stays on record.")) return;
    const result = await withPending(id, () => reopenOwnTask(id));
    if (result.error) {
      setActionError(result.error);
      return;
    }
    setActionError(null);
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, status: result.status ?? "Pending", timeSpentSeconds: result.timeSpentSeconds } : r)));
  }
  async function handleDone(id: string) {
    const result = await withPending(id, () => markTaskDone(id));
    if (!result.error) {
      setRows((prev) =>
        prev.map((r) =>
          r.id === id
            ? { ...r, status: "Done", timerStartedAt: result.timerStartedAt, timeSpentSeconds: result.timeSpentSeconds, lastPausedAt: result.lastPausedAt, todaySeconds: result.todaySeconds, breakSeconds: result.breakSeconds ?? r.breakSeconds, breakStartedAt: null }
            : r
        )
      );
    }
  }

  if (rows.length === 0) return <p className="text-xs text-slate-400">No tasks assigned to you.</p>;

  return (
    <div className="space-y-2">
      {actionError && <p className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{actionError}</p>}
      {/* 2026-10-09 — assignment-order priority list (see
          ./priority-order.ts): carried-forward incomplete tasks on top,
          then today's/not-yet-finished in assignment order (earliest
          first), Done at the bottom. */}
      {sortTasksByPriority(rows).map((t) => (
        <div key={t.id} className="rounded-xl border border-slate-200 bg-white p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {isCarriedForwardTask(t) && (
                  <span className="rounded-full bg-purple-100 px-2 py-0.5 font-medium text-purple-700" title="Not finished yesterday — carried forward, work on this first">
                    ↪ Carried forward
                  </span>
                )}
                <span className={`rounded-full px-2 py-0.5 font-medium ${PRIORITY_BADGE[t.priority] ?? "bg-slate-100 text-slate-500"}`}>{t.priority}</span>
                <span className={`rounded-full px-2 py-0.5 font-medium ${STATUS_BADGE[t.status] ?? "bg-slate-100 text-slate-500"}`}>{t.status}</span>
                {t.category && <span className="text-slate-400">[{t.category}]</span>}
                {t.website && <span className="text-slate-400">🌐 {t.website}</span>}
                {t.deadline && <span className="text-slate-400">Due {t.deadline}</span>}
              </div>
              <p className="mt-1 text-sm text-slate-800">{t.description}</p>
              <p className="mt-0.5 text-xs text-slate-400">From {t.assignedByName}</p>
              {t.assignmentHistory && t.assignmentHistory.length > 0 && (
                <details className="mt-1 text-xs text-slate-500">
                  <summary className="cursor-pointer font-medium text-slate-600">
                    Reassigned {t.assignmentHistory.length} time(s)
                  </summary>
                  <ul className="mt-1 space-y-0.5 border-l border-slate-200 pl-2">
                    {t.assignmentHistory.map((h, index) => (
                      <li key={`${h.changedAt}-${index}`}>
                        {h.fromName} → {h.toName} · {formatISTTime(h.changedAt)}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
            <div className="flex flex-col items-end gap-1 text-xs">
              <div className="flex items-baseline gap-2">
                <span className="rounded-md bg-sky-50 px-1.5 py-0.5 font-semibold text-sky-700">
                  Today {formatDuration(liveElapsedSecondsForToday({ timerStartedAt: t.timerStartedAt }, t.todaySeconds, nowMs))}
                </span>
                <span className="font-semibold text-amber-800" title="Total time spent on this task across all days">
                  Total {formatDuration(liveElapsedSeconds({ timeSpentSeconds: t.timeSpentSeconds, timerStartedAt: t.timerStartedAt }, nowMs))}
                </span>
                {/* 2026-12-02g (Phase 5) — worked time excludes every break, so
                    the report and this screen show the same number. */}
                <span
                  className="rounded-md bg-emerald-50 px-1.5 py-0.5 font-semibold text-emerald-700"
                  title={`Worked time — the task's total minus ${formatDuration(t.breakSeconds)} of breaks`}
                >
                  Worked {formatDuration(liveWorkedSeconds({ totalSeconds: liveElapsedSeconds({ timeSpentSeconds: t.timeSpentSeconds, timerStartedAt: t.timerStartedAt }, nowMs), breakSeconds: t.breakSeconds, breakStartedAt: t.breakStartedAt }, nowMs))}
                </span>
                {t.breakStartedAt && (
                  <span className="rounded-md bg-amber-100 px-1.5 py-0.5 font-semibold text-amber-800" title="On a break — the timer keeps running, the break is subtracted from worked time">
                    ☕ On break {formatDuration(liveElapsedSeconds({ timeSpentSeconds: 0, timerStartedAt: t.breakStartedAt }, nowMs))}
                  </span>
                )}
              </div>
              <div className="text-slate-400">
                {formatISTTime(t.firstStartedAt)} → {t.timerStartedAt ? "Running…" : formatISTTime(t.lastPausedAt)}
                {t.breakSeconds > 0 && <> · Breaks {formatDuration(t.breakSeconds)}</>}
              </div>
            </div>
          </div>
          {/* 2026-12-04c — edit/delete inside the 48-hour window, plus who
              changed this task and when (see ./task-manage.tsx). */}
          <TaskManage
            task={{
              id: t.id,
              createdAt: t.created_at,
              description: t.description,
              category: t.category,
              priority: t.priority,
              deadline: t.deadline,
              website: t.website,
            }}
          />
          {t.status === "Cancelled" && (
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={pendingIds.has(t.id)}
                onClick={() => handleReopen(t.id)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                ↻ Reopen
              </button>
            </div>
          )}
          {t.status !== "Done" && t.status !== "Cancelled" && (
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={!!t.timerStartedAt || pendingIds.has(t.id)}
                onClick={() => handleStart(t.id)}
                className="rounded-lg bg-green-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-green-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                ▶ Start
              </button>
              <button
                type="button"
                disabled={!t.timerStartedAt || pendingIds.has(t.id)}
                onClick={() => handlePause(t.id)}
                className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                ⏸ Pause
              </button>
              {/* Phase 5 — a break only makes sense inside a running session. */}
              {t.timerStartedAt && !t.breakStartedAt && (
                <button
                  type="button"
                  disabled={pendingIds.has(t.id)}
                  onClick={() => handleBreak(t.id)}
                  className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-600 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  ☕ Break
                </button>
              )}
              {t.breakStartedAt && (
                <button
                  type="button"
                  disabled={pendingIds.has(t.id)}
                  onClick={() => handleResumeWork(t.id)}
                  className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  ▶ Resume work
                </button>
              )}
              <button
                type="button"
                disabled={pendingIds.has(t.id)}
                onClick={() => handleDone(t.id)}
                className="rounded-lg bg-slate-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                ✔ Done
              </button>
              <button
                type="button"
                disabled={pendingIds.has(t.id)}
                onClick={() => handleCancel(t.id)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                ✕ Cancel
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
