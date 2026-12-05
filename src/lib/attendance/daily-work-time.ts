// 2026-12-04c — Aggregate task time from submitted daily_work_logs.
//
// Two distinct time measurements exist in the system:
//   1. TASK TIME — sum of time_spent_seconds from submitted/completed
//      daily_work_logs entries. This is what the employee REPORTED doing.
//   2. SESSION TIME — derived from employee_work_sessions minus
//      attendance_breaks. This is the actual time the employee was
//      logged in / at work (per the timer swatch).
//
// These are different measurements for different purposes. They must
// NEVER be blindly added together — doing so double-counts (task time
// is often entered as an estimate of session time, or vice versa).
//
// This module provides the raw aggregation. Callers decide which metric
// to display and how to use it. See the three-metric display in
// attendance/page.tsx and attendance/admin/page.tsx.

import { createServiceRoleClient } from "@/lib/supabase/server";

export type DailyWorkTimeTotals = {
  /** Sum of time_spent_seconds from submitted daily_work_logs entries. */
  taskTimeSeconds: number;
  /** Number of submitted entries included. */
  taskEntryCount: number;
  /** Map of date -> task time seconds for breakdown display. */
  taskTimeByDate: Map<string, number>;
};

/**
 * Aggregate submitted daily work log time for an employee over a date range.
 * Only includes rows with submitted_at set (finalized reports).
 * Optionally filter to only Completed entries.
 */
export async function dailyWorkLogsTotalTime(
  employeeId: string,
  fromDate: string,
  toDate: string,
  completedOnly: boolean = false
): Promise<DailyWorkTimeTotals> {
  const supabase = createServiceRoleClient();

  const query = supabase
    .from("daily_work_logs")
    .select("log_date, time_spent_seconds, work_status, submitted_at")
    .eq("employee_id", employeeId)
    .gte("log_date", fromDate)
    .lte("log_date", toDate)
    .not("submitted_at", "is", null)
    .order("log_date", { ascending: true });

  const filteredQuery =
    completedOnly
      ? query.is("work_status", "Completed")
      : query;

  const { data } = await filteredQuery;
  const rows = (data ?? []) as {
    log_date: string;
    time_spent_seconds: number;
    work_status: string | null;
    submitted_at: string | null;
  }[];

  let taskTimeSeconds = 0;
  const taskTimeByDate = new Map<string, number>();
  let taskEntryCount = 0;

  for (const row of rows) {
    const seconds = row.time_spent_seconds ?? 0;
    if (seconds > 0) {
      taskTimeSeconds += seconds;
      taskEntryCount++;
      const existing = taskTimeByDate.get(row.log_date) ?? 0;
      taskTimeByDate.set(row.log_date, existing + seconds);
    }
  }

  return { taskTimeSeconds, taskEntryCount, taskTimeByDate };
}

/**
 * Compute task time minutes for a single day from submitted logs.
 */
export async function taskTimeMinutesForDay(
  employeeId: string,
  date: string,
  completedOnly: boolean = false
): Promise<number> {
  const totals = await dailyWorkLogsTotalTime(employeeId, date, date, completedOnly);
  return Math.round(totals.taskTimeSeconds / 60);
}
