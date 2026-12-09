// 2026-12-02 — activity outbox worker (Phase 2).
//
// Every activity event is written together with an activity_event_queue row in
// ONE transaction (record_activity_event), so an event can never be committed
// without a delivery record. This route is what drains that queue: it runs the
// same retry/backoff SQL the Phase 3 aggregation will sit on top of.
//
// Auth: the same CRON_SECRET bearer the existing cron routes use. Without the
// secret configured it refuses (503) rather than running open.
//
// Scheduled two ways: .github/workflows/activity-drain.yml every 10 minutes,
// plus a once-a-day vercel.json entry as the fallback (Hobby plans reject
// sub-daily crons and fail every deployment, so vercel.json cannot hold the
// 10-minute schedule). It is
// safe to call repeatedly: rows already processed are skipped, and
// FOR UPDATE SKIP LOCKED means two overlapping runs cannot double-process one
// row.
import { NextResponse } from "next/server";
import { createServiceRoleClient, createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { logEntryError } from "@/lib/error-log/log-entry-error";
import { defaultRebuildWindow, rebuildDailyReports, type DailyReportRebuild } from "@/lib/reports/daily";
import { finishJobRun, startJobRun } from "@/lib/intelligence/scheduler";

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET is not set." }, { status: 503 });
  }
  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  // 2026-12-09a — scheduler health. The row is written before the work and
  // closed after it, so a run that dies halfway stays "running" and is
  // visible instead of silently missing.
  const jobRunId = await startJobRun("activity-drain");

  // 2026-12-02d — Phase 4 auto tasks: one task per source record that needs
  // attention (bill awaiting finance, return awaiting approval, order on hold,
  // low stock), and the auto task is closed once its source is resolved. Safe
  // to repeat — uniq_tasks_source stops a second task per source record.
  const autoTasks = createServiceRoleClientUnchecked();
  const { data: autoResult, error: autoError } = await autoTasks.rpc("sync_auto_tasks");
  if (autoError) {
    console.error("[tasks] sync_auto_tasks failed", autoError.message);
    await logEntryError(createServiceRoleClient(), {
      source: "system",
      reason: `Auto-task sync failed: ${autoError.message}`,
      referenceType: "task",
      raisedByName: "System",
    });
  } else if (autoResult) {
    // { created, completed } — visible in the scheduler's logs so a quiet run
    // can be told apart from a run that did nothing.
    console.info("[tasks] auto tasks", autoResult);
  }

  // Unchecked client: drain_activity_queue() ships with the activity migration
  // and is not in the generated Database types (same reason the Inventory
  // module uses this factory).
  const supabase = createServiceRoleClientUnchecked();
  const { data, error } = await supabase.rpc("drain_activity_queue", { p_limit: 500 });

  if (error) {
    console.error("[activity] drain_activity_queue failed", error.message);
    // Surface it where admins already look, rather than only in server logs.
    await logEntryError(createServiceRoleClient(), {
      source: "system",
      reason: `Activity queue drain failed: ${error.message}`,
      referenceType: "activity_event_queue",
      raisedByName: "System",
    });
    await finishJobRun(jobRunId, {
      status: "failed",
      errorMessage: error.message,
    });
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const row = Array.isArray(data) ? (data[0] as { processed?: number; failed?: number } | undefined) : undefined;
  const processed = row?.processed ?? 0;
  const failed = row?.failed ?? 0;

  if (failed > 0) {
    await logEntryError(createServiceRoleClient(), {
      source: "system",
      reason: `${failed} activity event(s) could not be delivered on this drain run.`,
      referenceType: "activity_event_queue",
      raisedByName: "System",
    });
  }

  // 2026-12-04a (Phase 5) — close work sessions nobody has touched for the
  // idle threshold. They end at their LAST heartbeat (never at "now"), so the
  // silence after a crashed tab is not credited as work. A failure here must
  // not fail the drain, exactly like the daily rebuild below.
  let idleSessionsClosed = 0;
  const { data: staleClosed, error: staleError } = await supabase.rpc("close_stale_work_sessions", {
    p_idle_seconds: 900,
  });
  if (staleError) {
    console.error("[attendance] close_stale_work_sessions failed", staleError.message);
    await logEntryError(createServiceRoleClient(), {
      source: "system",
      reason: `Idle work-session sweep failed: ${staleError.message}`,
      referenceType: "employee_work_sessions",
      raisedByName: "System",
    });
  } else if (typeof staleClosed === "number") {
    idleSessionsClosed = staleClosed;
  }

  // 2026-12-02 — PHASE 3: rebuild the derived daily reports for the last two
  // IST days in the same scheduled run, so the numbers on the Activity Log's
  // daily table are never a day behind. A failure here must not fail the drain
  // (events are already safely stored) — it is reported and logged instead.
  const window = defaultRebuildWindow();
  let daily: DailyReportRebuild = { ...window, rows: 0, error: null };
  try {
    daily = await rebuildDailyReports(window.from, window.to);
  } catch (e) {
    daily = { ...window, rows: 0, error: e instanceof Error ? e.message : String(e) };
  }
  if (daily.error) {
    console.error("[activity] daily report rebuild failed", daily.error);
    await logEntryError(createServiceRoleClient(), {
      source: "system",
      reason: `Daily report rebuild failed: ${daily.error}`,
      referenceType: "employee_daily_reports",
      raisedByName: "System",
    });
  }

  await finishJobRun(jobRunId, {
    status: failed > 0 || daily.error ? "partial" : "success",
    processed,
    failed,
    errorMessage: daily.error,
    detail: { idleSessionsClosed, daily },
  });

  return NextResponse.json({ ok: true, processed, failed, idleSessionsClosed, daily });
}
