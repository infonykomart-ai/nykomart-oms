"use client";

import { useState } from "react";
import { startTaskTimer, pauseTaskTimer, markTaskDone, startTaskBreak, endTaskBreak } from "./actions";
import { formatDuration, workedSeconds } from "@/lib/attendance/timer";
import { sortTasksByPriority, isCarriedForwardTask } from "./priority-order";
import { AssignTaskForm } from "./assign-task-form";
import { TaskManage } from "./task-manage";

// /dashboard/tasks Client component. Three blocks:
//   1. My Tasks — Start/Pause/Done watch, ordered by creation time
//      (earlier assigned = higher up), no priority visible to the employee.
//   2. Pending Work — compact per-employee open-work summary with the
//      per-day time surfaced into the Daily Work Report block.
//   3. Daily Work Report — today's task time is surfaced via
//      task_daily_time_log and shown pre-filled so the employee reads it
//      as the record of how much time each task took today.
export function TaskRouteClient({
  tasks,
  todaySecondsByTaskId,
  assigners,
  assignTaskEmployees,
  taskWebsites,
}: {
  tasks: {
    id: string;
    assigned_by_employee_id: string;
    assigned_to_employee_id: string;
    website: string | null;
    category: string | null;
    priority: string;
    deadline: string | null;
    status: string;
    description: string;
    created_at: string;
    timerStartedAt: string | null;
    timeSpentSeconds: number;
    firstStartedAt: string | null;
    lastPausedAt: string | null;
    /** Phase 5 (2026-12-02g) — closed break seconds on the task. */
    breakSeconds: number;
    /** Start of the OPEN break, or null when working. */
    breakStartedAt: string | null;
    /** 2026-12-09a — previous owners, newest first. Empty = never reassigned. */
    assignmentHistory?: { fromName: string; toName: string; changedAt: string }[];
  }[];
  todaySecondsByTaskId: Map<string, number>;
  assigners: Map<string, string>;
  // 2026-10-10: the Assign Task form below was imported but never rendered
  // (dead "Assign Task" button in the empty state, unused-import warning).
  // Same two props its Attendance-page twin takes.
  assignTaskEmployees: { id: string; name: string; companyName: string }[];
  taskWebsites: string[];
}) {
  const [myTasks, setMyTasks] = useState(tasks);
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set());

  async function withPending(id: string, run: () => Promise<void>) {
    setPendingIds((prev) => new Set(prev).add(id));
    try {
      await run();
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }

  async function handleStart(id: string) {
    await withPending(id, async () => {
      const result = await startTaskTimer(id);
      if (!result.error) {
        setMyTasks((prev) =>
          prev.map((t) =>
            t.id === id
              ? { ...t, timerStartedAt: result.timerStartedAt, timeSpentSeconds: result.timeSpentSeconds, firstStartedAt: result.firstStartedAt, status: result.status ?? t.status, breakSeconds: result.breakSeconds ?? t.breakSeconds, breakStartedAt: null }
              : t
          )
        );
      }
    });
  }

  async function handlePause(id: string) {
    await withPending(id, async () => {
      const result = await pauseTaskTimer(id);
      if (!result.error) {
        setMyTasks((prev) =>
          prev.map((t) =>
            t.id === id
              ? { ...t, timerStartedAt: result.timerStartedAt, timeSpentSeconds: result.timeSpentSeconds, lastPausedAt: result.lastPausedAt, status: result.status ?? t.status, breakSeconds: result.breakSeconds ?? t.breakSeconds, breakStartedAt: null }
              : t
          )
        );
      }
    });
  }

  async function handleDone(id: string) {
    await withPending(id, async () => {
      const result = await markTaskDone(id);
      if (!result.error) {
        setMyTasks((prev) =>
          prev.map((t) =>
            t.id === id
              ? { ...t, status: "Done", timerStartedAt: result.timerStartedAt, timeSpentSeconds: result.timeSpentSeconds, lastPausedAt: result.lastPausedAt, breakSeconds: result.breakSeconds ?? t.breakSeconds, breakStartedAt: null }
              : t
          )
        );
      }
    });
  }

  // Phase 5 — ☕ Break / ▶ Resume work. A break runs inside the session; the
  // server keeps the interval and returns the refreshed closed-break total.
  async function handleBreak(id: string) {
    await withPending(id, async () => {
      const result = await startTaskBreak(id);
      if (!result.error) {
        setMyTasks((prev) => prev.map((t) => (t.id === id ? { ...t, breakStartedAt: result.breakStartedAt, breakSeconds: result.breakSeconds } : t)));
      }
    });
  }

  async function handleResumeWork(id: string) {
    await withPending(id, async () => {
      const result = await endTaskBreak(id);
      if (!result.error) {
        setMyTasks((prev) => prev.map((t) => (t.id === id ? { ...t, breakStartedAt: null, breakSeconds: result.breakSeconds } : t)));
      }
    });
  }

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-slate-900">Task Work</h1>
        <p className="mt-1 text-sm text-slate-500">
          My assigned tasks, the timer that runs while I work, and today&apos;s
          pending work with the minutes already committed to today&apos;s Daily
          Work Report.
        </p>
      </div>

      {/* ── My Tasks ── */}
      <section aria-label="My tasks">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-700">My Tasks</h2>
          <span className="text-xs text-slate-400">Carried-forward tasks first, then earliest assigned on top</span>
        </div>
        {myTasks.length === 0 ? (
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-500">
            No tasks assigned to you yet — assign one below (to yourself or
            a teammate) and it will show up here with the timer.
          </p>
        ) : (
          <div className="space-y-2">
            {/* 2026-10-09 — shared priority ordering (see ./priority-order.ts):
                carried-forward incomplete tasks on top, then by assignment
                order (earliest first), Done at the bottom. */}
            {sortTasksByPriority(myTasks).map((t) => (
              <div key={t.id} className="rounded-xl border border-slate-200 bg-white p-3">
                <div className="flex items-start justify-between gap-2">
                  {/* 2026-10-10: heading was the raw task UUID — meant nothing
                      to the employee. Description is the real title; the
                      assigner (the previously-unused `assigners` map) shows
                      below it. */}
                  <h3 className="min-w-0 flex-1 text-sm font-semibold text-slate-900">{t.description}</h3>
                  <div className="flex items-center gap-1.5">
                    {isCarriedForwardTask(t) && (
                      <span className="rounded-full bg-purple-100 px-2 py-0.5 text-xs font-medium text-purple-700" title="Not finished yesterday — carried forward, work on this first">
                        ↪ Carried forward
                      </span>
                    )}
                    <span className="text-xs text-slate-400">{t.status}</span>
                  </div>
                </div>
                <p className="mt-0.5 text-xs text-slate-400">
                  From {assigners.get(t.assigned_by_employee_id) ?? "—"}
                  {t.category ? ` · ${t.category}` : ""}
                  {t.website ? ` · 🌐 ${t.website}` : ""}
                </p>
                {t.assignmentHistory && t.assignmentHistory.length > 0 && (
                  <details className="mt-1 text-xs text-slate-500">
                    <summary className="cursor-pointer font-medium text-slate-600">
                      Reassigned {t.assignmentHistory.length} time(s)
                    </summary>
                    <ul className="mt-1 space-y-0.5 border-l border-slate-200 pl-2">
                      {t.assignmentHistory.map((h, index) => (
                        <li key={`${h.changedAt}-${index}`}>
                          {h.fromName} → {h.toName} · {new Date(h.changedAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                <div className="mt-2 flex flex-wrap gap-2 text-xs text-slate-500">
                  <span>Created {new Date(t.created_at).toLocaleString()}</span>
                  {t.timerStartedAt ? (
                    <span className="text-emerald-700">Running … {formatDuration(t.timeSpentSeconds)}</span>
                  ) : t.lastPausedAt ? (
                    <span className="text-slate-500">Paused {new Date(t.lastPausedAt).toLocaleString()}</span>
                  ) : null}
                  {/* Phase 5 — worked time excludes the breaks recorded on this task. */}
                  <span className="font-semibold text-emerald-700" title={`Total minus ${formatDuration(t.breakSeconds)} of breaks`}>
                    Worked {formatDuration(workedSeconds(t.timeSpentSeconds, t.breakSeconds))}
                  </span>
                  {t.breakStartedAt && (
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-800">☕ On break</span>
                  )}
                </div>
                {/* 2026-12-04c — edit/delete inside the 48-hour window, plus
                    who changed this task and when (see ./task-manage.tsx). */}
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
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ── Assign Task ── */}
      <section aria-label="Assign task" className="mt-8">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-700">Assign Task</h2>
          <span className="text-xs text-slate-400">To yourself or any teammate — shows up on their My Tasks instantly</span>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <AssignTaskForm employees={assignTaskEmployees} websites={taskWebsites} />
        </div>
      </section>

      {/* ── Pending Work ── */}
      <section aria-label="Pending work">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-700">Pending Work</h2>
          <span className="text-xs text-slate-400">Open (Pending / In Progress) items, task time counted today</span>
        </div>
        {myTasks.filter((t) => t.status !== "Done").length === 0 ? (
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-500">Nothing pending — every task you are assigned is Done or wasn&apos;t assigned.</p>
        ) : (
          <div className="mt-2 rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="text-sm font-semibold text-slate-800">
                {todaySecondsByTaskId.size > 0
                  ? `${Array.from(todaySecondsByTaskId.values()).reduce((a, b) => a + b, 0)} min committed today`
                  : "No pending working time"}
              </div>
              <div className="text-xs text-slate-400">
                Pending: {myTasks.filter((t) => t.status === "Pending").length} · In Progress: {myTasks.filter((t) => t.status === "In Progress").length}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* ── Daily Work Report ── */}
      <section aria-label="Daily work report">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-700">Daily Work Report — Today</h2>
          <span className="text-xs text-slate-400">Committed task time auto-surfaced here</span>
        </div>
        <div className="mt-2 rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="text-sm font-semibold text-slate-800">Today&apos;s task time</div>
            <div className="text-xs text-slate-400">{formatDuration(Array.from(todaySecondsByTaskId.values()).reduce((a, b) => a + b, 0))}</div>
          </div>
        </div>
      </section>
    </div>
  );
}
