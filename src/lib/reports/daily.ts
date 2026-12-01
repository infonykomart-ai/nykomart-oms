// 2026-12-02 — PHASE 3 access layer for the derived daily reports.
//
// The table and the rebuild logic live in SQL (db/2026-12-02b-daily-reports.sql)
// because they are a single set-based aggregate over employee_activity_events:
// rebuilding 200 employees × 2 days in JS would be 400 round trips for something
// Postgres does in one statement. This module is the only JS caller, so the
// cron route and any future manual rebuild share one path.
import { addDaysToDateStr, todayIST } from "@/lib/attendance/ist-date";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";

/** How many days back a scheduled run keeps fresh (today + the day before). */
export const DAILY_REPORT_LOOKBACK_DAYS = 2;

export type DailyReportRebuild = { from: string; to: string; rows: number; error: string | null };

/**
 * Rebuilds the daily rows for [from, to] (IST dates, inclusive). Idempotent:
 * the SQL upserts on (employee_id, report_date), so running it twice changes
 * nothing and running it late still corrects a stale row.
 */
export async function rebuildDailyReports(from: string, to: string): Promise<DailyReportRebuild> {
  const supabase = createServiceRoleClientUnchecked();
  const { data, error } = await supabase.rpc("rebuild_employee_daily_reports", { p_from: from, p_to: to });
  if (error) return { from, to, rows: 0, error: error.message };
  return { from, to, rows: typeof data === "number" ? data : 0, error: null };
}

/** The window a scheduled run rebuilds: yesterday..today, so a late event still lands. */
export function defaultRebuildWindow(): { from: string; to: string } {
  const to = todayIST();
  return { from: addDaysToDateStr(to, -(DAILY_REPORT_LOOKBACK_DAYS - 1)), to };
}
