// 2026-12-04c — the 48-hour edit/delete window for a task.
//
// The owner's rule: a task (auto-generated or assigned by hand) can be edited
// or deleted for 48 hours after it was added, and never after that.
//
// The window is measured from the row's OWN created_at — so a back-dated task
// (e.g. an auto task created for an earlier date) counts from that back date,
// not from "today", and its window can already be closed.
//
// This file is the DISPLAY side only. The database enforces the same 48 hours
// in update_task_details()/delete_task_within_window() (see
// db/2026-12-04c-task-edit-window-and-history.sql), so a client clock can
// never widen the window.
export const TASK_EDIT_WINDOW_HOURS = 48;

const HOUR_MS = 60 * 60 * 1000;
const WINDOW_MS = TASK_EDIT_WINDOW_HOURS * HOUR_MS;

/** The instant the window closes, or null when created_at is unusable. */
export function taskWindowEndsMs(createdAt: string): number | null {
  const created = Date.parse(createdAt);
  if (Number.isNaN(created)) return null;
  return created + WINDOW_MS;
}

/** True while the task can still be edited or deleted. Unknown = never. */
export function canChangeTask(createdAt: string, nowMs: number): boolean {
  const ends = taskWindowEndsMs(createdAt);
  if (ends === null || !Number.isFinite(nowMs)) return false;
  return nowMs <= ends;
}

/** Milliseconds left in the window (0 once it is closed). */
export function taskWindowRemainingMs(createdAt: string, nowMs: number): number {
  const ends = taskWindowEndsMs(createdAt);
  if (ends === null) return 0;
  return Math.max(0, ends - nowMs);
}
