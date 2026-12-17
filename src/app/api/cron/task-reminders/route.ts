// 2026-12-17b — hourly task reminder scheduler.
//
// Calls claim_due_task_reminders(), which atomically checks each open task's
// current status and creates at most one reminder per task per interval.
// Completed / cancelled / deleted tasks are never reminded. Safe to call
// repeatedly or concurrently (idempotency slot key + ON CONFLICT DO NOTHING).
//
// Scheduled two ways: .github/workflows/task-reminders.yml every 5 minutes,
// plus a once-a-day vercel.json entry as the fallback (Hobby plans reject
// sub-daily crons).
import { NextResponse } from "next/server";
import { isCronAuthorized } from "@/lib/auth/cron-auth";
import { finishJobRun, startJobRun } from "@/lib/intelligence/scheduler";
import { claimDueTaskReminders } from "@/lib/notifications/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!process.env.CRON_SECRET) {
    return NextResponse.json({ error: "CRON_SECRET is not set." }, { status: 503 });
  }
  if (!isCronAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const jobRunId = await startJobRun("task-reminders");
  const result = await claimDueTaskReminders(500);
  if (!result.ok) {
    await finishJobRun(jobRunId, { status: "failed", errorMessage: result.error ?? "Reminder claim failed." });
    return NextResponse.json({ ok: false, error: result.error ?? "Reminder claim failed." }, { status: 500 });
  }
  await finishJobRun(jobRunId, {
    status: "success",
    processed: result.created,
    detail: { created: result.created, skipped: result.skipped === true },
  });
  return NextResponse.json({
    ok: true,
    created: result.created,
    skipped: result.skipped === true,
    serverTime: new Date().toISOString(),
  });
}
