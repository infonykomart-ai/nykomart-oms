"use server";

// 2026-10-07: Consolidate the task server actions so both the
// Attendance page and the new /dashboard/tasks route use the same
// functions. Keep this as THE source of truth for task_assignment /
// per-task timers / Daily Work Report auto-fill (task_daily_time_log with
// per-day breakdown, created_at ordering), matching the logic the
// Attendance page already relies on.
//
// Imports live here so the other components (assign-task-form,
// task-list, assigned-by-me-list) don't create circular deps back to this
// file.
import { revalidatePath } from "next/cache";
import { requireCapability, type AuthedEmployee } from "@/lib/auth/require-capability";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { todayIST, splitIntervalByISTDay } from "@/lib/attendance/ist-date";
import { notifyCompanion } from "@/lib/companion/notify";
import { logEntryError } from "@/lib/error-log/log-entry-error";
import {
  createTaskAssignedNotification,
  createTaskUpdatedNotification,
  stopTaskReminders,
} from "@/lib/notifications/service";

export type SimpleActionState = { error: string | null; success: boolean };

export type AssignTaskInput = {
  assignedToEmployeeId: string;
  website: string;
  category: string;
  priority: string;
  deadline: string; // "" = none
  description: string;
};

export async function assignTask(
  _prev: SimpleActionState,
  formData: FormData
): Promise<SimpleActionState> {
  const employee = await requireCapability("task_management");
  const supabase = createServiceRoleClient();

  const assignedToEmployeeId = String(formData.get("assigned_to_employee_id") || "");
  const description = String(formData.get("description") || "").trim();
  if (!assignedToEmployeeId) return { error: "Choose who this task is for.", success: false };
  if (!description) return { error: "Description is required.", success: false };

  // 2026-08-11 (round 4): any employee in any company can assign to any
  // other active employee. Only the target must exist and be active.
  const { data: target } = await supabase
    .from("employees")
    .select("id, company_id")
    .eq("id", assignedToEmployeeId)
    .eq("active", true)
    .maybeSingle();
  if (!target) return { error: "That employee wasn't found or isn't active.", success: false };

  const deadline = String(formData.get("deadline") || "");
  const website = String(formData.get("website") || "") || null;
  const category = String(formData.get("category") || "") || null;
  const priority = String(formData.get("priority") || "Medium");
  const { data: insertedTask, error } = await supabase
    .from("tasks")
    .insert({
      company_id: target.company_id,
      assigned_by_employee_id: employee.id,
      assigned_to_employee_id: target.id,
      website,
      category,
      priority,
      deadline: deadline || null,
      description,
    })
    .select("id")
    .single();
  if (error) return { error: error.message, success: false };

  await notifyCompanion(supabase, {
    employeeId: target.id,
    eventType: "task_assigned",
    message: `You have received a task: ${description}`,
  });

  if (insertedTask?.id) {
    await createTaskAssignedNotification({
      companyId: target.company_id,
      employeeId: target.id,
      senderEmployeeId: employee.id,
      senderName: employee.name,
      taskId: insertedTask.id,
      description,
      priority,
      deadline: deadline || null,
      website,
      category,
    });
  }

  revalidatePath("/dashboard/attendance");
  revalidatePath("/dashboard/attendance/admin");
  return { error: null, success: true };
}

type TimerActionResult = {
  error: string | null;
  timerStartedAt: string | null;
  timeSpentSeconds: number;
  firstStartedAt: string | null;
  lastPausedAt: string | null;
  status: string | null;
  // 2026-12-02g (Phase 5) — optional so every existing early-return stays valid;
  // the timer buttons set them so the screen shows worked time immediately.
  breakSeconds?: number;
  breakStartedAt?: string | null;
  // 2026-09-09 — committed seconds for TODAY (IST) specifically, from
  // task_daily_time_log.
  todaySeconds: number;
};

const EMPTY_TIMER_RESULT = {
  timerStartedAt: null,
  timeSpentSeconds: 0,
  firstStartedAt: null,
  lastPausedAt: null,
  status: null,
  todaySeconds: 0,
};

async function recordDailySegmentsAndGetToday(
  supabase: ReturnType<typeof createServiceRoleClient>,
  employee: AuthedEmployee,
  taskId: string,
  startIso: string,
  endIso: string
): Promise<{ todaySeconds: number; logDates: string[] }> {
  const logDates = new Set<string>([todayIST()]);
  try {
    const segments = splitIntervalByISTDay(startIso, endIso);
    for (const seg of segments) {
      logDates.add(seg.logDate);
      const { error } = await supabase.rpc("add_task_daily_time", {
        p_task_id: taskId,
        p_log_date: seg.logDate,
        p_seconds: seg.seconds,
      });
      if (error) {
        console.error("recordDailySegmentsAndGetToday: add_task_daily_time failed", seg, error);
        await logEntryError(supabase, {
          companyId: employee.currentCompanyId,
          source: "system",
          reason: `Task daily-time sync failed for ${seg.logDate} (${seg.seconds}s): ${error.message}`,
          referenceType: "task",
          referenceId: taskId,
          raisedByEmployeeId: employee.id,
          raisedByName: employee.name,
        });
      }
    }
  } catch (e) {
    console.error("recordDailySegmentsAndGetToday: failed to split/record interval", e);
    await logEntryError(supabase, {
      companyId: employee.currentCompanyId,
      source: "system",
      reason: `Task daily-time interval split/record failed: ${e instanceof Error ? e.message : String(e)}`,
      referenceType: "task",
      referenceId: taskId,
      raisedByEmployeeId: employee.id,
      raisedByName: employee.name,
    });
  }
  const { data } = await supabase
    .from("task_daily_time_log")
    .select("seconds_spent")
    .eq("task_id", taskId)
    .eq("log_date", todayIST())
    .maybeSingle();
  return { todaySeconds: data?.seconds_spent ?? 0, logDates: Array.from(logDates) };
}

type TaskWorkLogSource = {
  id: string;
  companyId: string;
  category: string | null;
  website: string | null;
  description: string;
  priority: string;
  firstStartedAt: string | null;
};

/**
 * 2026-10-09 — "agar aaj 2 ghante lagaye to wo AJ KI report me count ho
 * chahe task incomplete ho, aur pehle ke din ka time dobara count na ho".
 * Mirrors a task's PER-DAY committed time (task_daily_time_log — the
 * additive per-IST-day breakdown) into the employee's Daily Work Report
 * (daily_work_logs), one row per day, each SET to only that day's total.
 *
 * This is the fix for two separate bugs in the old markTaskDone INSERT:
 *   1. It wrote the task's LIFETIME time_spent_seconds into today's row, so
 *      a 3-day task dumped all 3 days of hours into its completion day's
 *      report (double-counting days that already had their own rows).
 *   2. It only ever ran on Done — an INCOMPLETE task's hours never reached
 *      the Daily Work Report at all. Now pause mirrors them too
 *      (finalize=false → draft the employee can still edit/submit).
 *
 * Row identity: employee + log_date + the same "[Task] ..." description
 * convention markTaskDone already used (daily_work_logs has no task_id FK).
 * finalize=true (task Done) additionally submits every still-open row for
 * the task — the old "Done auto-submits a report row" behavior, now applied
 * to every day the task touched. Already-submitted rows stay locked, like
 * everywhere else on this table. All failures are logged, never thrown: a
 * report-mirror bug must not eat the employee's timer action.
 */
async function syncTaskDailyWorkLogRows(
  supabase: ReturnType<typeof createServiceRoleClient>,
  employee: AuthedEmployee,
  task: TaskWorkLogSource,
  logDates: string[],
  opts: { finalize: boolean }
): Promise<void> {
  const description = `[Task] ${task.description}${task.website ? ` (${task.website})` : ""}`;
  const today = todayIST();
  const nowIso = new Date().toISOString();

  for (const logDate of Array.from(new Set(logDates)).sort()) {
    try {
      const { data: dayRow } = await supabase
        .from("task_daily_time_log")
        .select("seconds_spent")
        .eq("task_id", task.id)
        .eq("log_date", logDate)
        .maybeSingle();
      const seconds = Math.max(0, dayRow?.seconds_spent ?? 0);
      const isToday = logDate === today;

      const { data: existingRows } = await supabase
        .from("daily_work_logs")
        .select("id, submitted_at")
        .eq("employee_id", employee.id)
        .eq("log_date", logDate)
        .eq("description", description)
        .order("created_at", { ascending: true })
        .limit(1);
      const existing = existingRows?.[0] ?? null;
      if (existing?.submitted_at) continue; // already finalized — locked, same as upsertDailyLog's guard
      // Nothing to report for this day (e.g. a 0-second segment day) unless
      // it's the completion day, which still gets its "task done today" row.
      if (!existing && seconds <= 0 && !(isToday && opts.finalize)) continue;

      const row = {
        work_status: opts.finalize ? "Completed" : "In Progress",
        time_spent_seconds: seconds,
        updated_at: nowIso,
        ...(opts.finalize ? { submitted_at: nowIso } : {}),
      };
      if (existing) {
        const { error } = await supabase
          .from("daily_work_logs")
          .update(row)
          .eq("id", existing.id)
          .is("submitted_at", null); // race guard — same shape as upsertDailyLog
        if (error) throw error;
      } else {
        const { error } = await supabase.from("daily_work_logs").insert({
          employee_id: employee.id,
          company_id: task.companyId,
          log_date: logDate,
          category: task.category ?? "Task",
          description,
          work_status: row.work_status,
          time_spent_seconds: seconds,
          priority: task.priority,
          first_started_at: task.firstStartedAt,
          last_paused_at: nowIso,
          ...(opts.finalize ? { submitted_at: nowIso } : {}),
        });
        if (error) throw error;
      }
    } catch (e) {
      console.error("syncTaskDailyWorkLogRows failed", { taskId: task.id, logDate, finalize: opts.finalize }, e);
      await logEntryError(supabase, {
        companyId: employee.currentCompanyId,
        source: "system",
        reason: `Task daily-report mirror failed for ${logDate}: ${e instanceof Error ? e.message : String(e)}`,
        referenceType: "task",
        referenceId: task.id,
        raisedByEmployeeId: employee.id,
        raisedByName: employee.name,
      });
    }
  }

  if (opts.finalize) {
    // Task is Done → every still-open report row for it becomes final,
    // including days paused earlier and never submitted. Rows the employee
    // already submitted are left locked by the .is("submitted_at", null)
    // guard.
    try {
      await supabase
        .from("daily_work_logs")
        .update({ submitted_at: nowIso, work_status: "Completed", updated_at: nowIso })
        .eq("employee_id", employee.id)
        .eq("description", description)
        .is("submitted_at", null);
    } catch (e) {
      console.error("syncTaskDailyWorkLogRows finalize sweep failed", { taskId: task.id }, e);
      await logEntryError(supabase, {
        companyId: employee.currentCompanyId,
        source: "system",
        reason: `Task daily-report finalize sweep failed: ${e instanceof Error ? e.message : String(e)}`,
        referenceType: "task",
        referenceId: task.id,
        raisedByEmployeeId: employee.id,
        raisedByName: employee.name,
      });
    }
  }
}

export async function startTaskTimer(id: string): Promise<TimerActionResult> {
  const employee = await requireCapability("task_management");
  const supabase = createServiceRoleClient();
  const { data: existing, error: fetchError } = await supabase
    .from("tasks")
    .select("first_started_at, time_spent_seconds, timer_started_at, status")
    .eq("id", id)
    .eq("assigned_to_employee_id", employee.id)
    .single();
  if (fetchError || !existing) return { error: fetchError?.message ?? "Task not found.", ...EMPTY_TIMER_RESULT };
  if (existing.timer_started_at) {
    const { data: todayRow } = await supabase
      .from("task_daily_time_log")
      .select("seconds_spent")
      .eq("task_id", id)
      .eq("log_date", todayIST())
      .maybeSingle();
    return {
      error: null,
      timerStartedAt: existing.timer_started_at,
      timeSpentSeconds: existing.time_spent_seconds,
      firstStartedAt: existing.first_started_at,
      lastPausedAt: null,
      status: existing.status,
      todaySeconds: todayRow?.seconds_spent ?? 0,
    };
  }
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("tasks")
    .update({
      timer_started_at: now,
      first_started_at: existing.first_started_at ?? now,
      status: existing.status === "Pending" ? "In Progress" : existing.status,
    })
    .eq("id", id)
    .eq("assigned_to_employee_id", employee.id)
    .select("timer_started_at, time_spent_seconds, first_started_at, last_paused_at, status, break_seconds")
    .single();
  if (error || !data) return { error: error?.message ?? "Could not start timer.", ...EMPTY_TIMER_RESULT };
  const { data: todayRow } = await supabase
    .from("task_daily_time_log")
    .select("seconds_spent")
    .eq("task_id", id)
    .eq("log_date", todayIST())
    .maybeSingle();
  revalidatePath("/dashboard/attendance");
  revalidatePath("/dashboard/attendance/admin");
  return {
    error: null,
    timerStartedAt: data.timer_started_at,
    timeSpentSeconds: data.time_spent_seconds,
    firstStartedAt: data.first_started_at,
    lastPausedAt: data.last_paused_at,
    status: data.status,
    todaySeconds: todayRow?.seconds_spent ?? 0,
    breakSeconds: data.break_seconds,
    breakStartedAt: null,
  };
}

export async function pauseTaskTimer(id: string): Promise<TimerActionResult> {
  const employee = await requireCapability("task_management");
  const supabase = createServiceRoleClient();
  const { data: existing, error: fetchError } = await supabase
    .from("tasks")
    .select("timer_started_at, time_spent_seconds, first_started_at, status, company_id, category, website, description, priority")
    .eq("id", id)
    .eq("assigned_to_employee_id", employee.id)
    .single();
  if (fetchError || !existing) return { error: fetchError?.message ?? "Task not found.", ...EMPTY_TIMER_RESULT };
  if (!existing.timer_started_at) {
    const { data: todayRow } = await supabase
      .from("task_daily_time_log")
      .select("seconds_spent")
      .eq("task_id", id)
      .eq("log_date", todayIST())
      .maybeSingle();
    return {
      error: null,
      timerStartedAt: null,
      timeSpentSeconds: existing.time_spent_seconds,
      firstStartedAt: existing.first_started_at,
      lastPausedAt: null,
      status: existing.status,
      todaySeconds: todayRow?.seconds_spent ?? 0,
    };
  }
  const now = new Date();
  const startedAtIso = existing.timer_started_at;
  const elapsed = Math.max(0, Math.floor((now.getTime() - new Date(startedAtIso).getTime()) / 1000));
  const nowIso = now.toISOString();
  const { data, error } = await supabase
    .from("tasks")
    .update({ timer_started_at: null, time_spent_seconds: existing.time_spent_seconds + elapsed, last_paused_at: nowIso })
    .eq("id", id)
    .eq("assigned_to_employee_id", employee.id)
    .select("timer_started_at, time_spent_seconds, first_started_at, last_paused_at, status, break_seconds")
    .single();
  if (error || !data) return { error: error?.message ?? "Could not pause timer.", ...EMPTY_TIMER_RESULT };
  const { todaySeconds, logDates } = await recordDailySegmentsAndGetToday(supabase, employee, id, startedAtIso, nowIso);
  // 2026-10-09 — an INCOMPLETE task's hours still belong in the day they
  // were worked (finalize=false → draft row the employee can edit/submit).
  // Mirrors task_daily_time_log into daily_work_logs per IST day — see
  // syncTaskDailyWorkLogRows.
  await syncTaskDailyWorkLogRows(
    supabase,
    employee,
    {
      id,
      companyId: existing.company_id,
      category: existing.category,
      website: existing.website,
      description: existing.description,
      priority: existing.priority,
      firstStartedAt: existing.first_started_at,
    },
    logDates,
    { finalize: false }
  );
  revalidatePath("/dashboard/attendance");
  revalidatePath("/dashboard/attendance/admin");
  revalidatePath("/dashboard/tasks");
  return {
    error: null,
    timerStartedAt: data.timer_started_at,
    timeSpentSeconds: data.time_spent_seconds,
    firstStartedAt: data.first_started_at,
    lastPausedAt: data.last_paused_at,
    status: data.status,
    todaySeconds,
    breakSeconds: data.break_seconds,
    breakStartedAt: null,
  };
}

/** ✔ Done — pauses timer if running, marks task complete, auto-creates a submitted Daily Work Report row. */
export async function markTaskDone(id: string): Promise<TimerActionResult & { success: boolean }> {
  const employee = await requireCapability("task_management");
  const supabase = createServiceRoleClient();
  const { data: existing } = await supabase
    .from("tasks")
    .select("timer_started_at, time_spent_seconds, first_started_at, company_id, category, website, description, priority")
    .eq("id", id)
    .eq("assigned_to_employee_id", employee.id)
    .single();
  if (!existing) return { error: "Task not found.", success: false, ...EMPTY_TIMER_RESULT };

  const now = new Date();
  const nowIso = now.toISOString();
  const wasRunningSince = existing.timer_started_at;
  const timerPatch = wasRunningSince
    ? {
        timer_started_at: null,
        time_spent_seconds: existing.time_spent_seconds + Math.max(0, Math.floor((now.getTime() - new Date(wasRunningSince).getTime()) / 1000)),
        last_paused_at: nowIso,
      }
    : {};
  const { data, error } = await supabase
    .from("tasks")
    .update({ status: "Done", completed_at: nowIso, ...timerPatch })
    .eq("id", id)
    .eq("assigned_to_employee_id", employee.id)
    .select("timer_started_at, time_spent_seconds, first_started_at, last_paused_at, status, break_seconds")
    .single();
  if (error || !data) return { error: error?.message ?? "Could not complete task.", success: false, ...EMPTY_TIMER_RESULT };

  const { todaySeconds, logDates } = wasRunningSince
    ? await recordDailySegmentsAndGetToday(supabase, employee, id, wasRunningSince, nowIso)
    : {
        todaySeconds: (await supabase.from("task_daily_time_log").select("seconds_spent").eq("task_id", id).eq("log_date", todayIST()).maybeSingle()).data?.seconds_spent ?? 0,
        logDates: [todayIST()],
      };

  // 2026-10-09 — REPLACES the old single INSERT that wrote the task's
  // LIFETIME time_spent_seconds into today's report row (double-counting
  // prior days' hours) and only ever fired on Done (incomplete-task hours
  // never reached the report). syncTaskDailyWorkLogRows writes one row per
  // IST day with only that day's hours and finalizes every still-open row.
  await syncTaskDailyWorkLogRows(
    supabase,
    employee,
    {
      id,
      companyId: existing.company_id,
      category: existing.category,
      website: existing.website,
      description: existing.description,
      priority: existing.priority,
      firstStartedAt: existing.first_started_at,
    },
    logDates,
    { finalize: true }
  );

  await stopTaskReminders(id);

  revalidatePath("/dashboard/attendance");
  revalidatePath("/dashboard/attendance/admin");
  revalidatePath("/dashboard/tasks");
  return {
    error: null,
    success: true,
    timerStartedAt: data.timer_started_at,
    timeSpentSeconds: data.time_spent_seconds,
    firstStartedAt: data.first_started_at,
    lastPausedAt: data.last_paused_at,
    status: data.status,
    todaySeconds,
    breakSeconds: data.break_seconds,
    breakStartedAt: null,
  };
}

export type TaskStatusActionResult = {
  error: string | null;
  success: boolean;
  status: string | null;
  timeSpentSeconds: number;
};

/**
 * 2026-12-02c (Phase 4) — the two task-screen status buttons.
 *
 * The status change, the task_status_history row and the banking of a timer
 * that is still running all happen inside the database functions created by
 * db/2026-12-02c-task-sessions.sql. The screen only calls them, so a Cancel or
 * Reopen can never land without its trail.
 */
async function callTaskStatusRpc(
  supabase: ReturnType<typeof createServiceRoleClient>,
  fn: "cancel_task" | "reopen_task",
  args: { p_task_id: string; p_reason: string | null }
): Promise<string | null> {
  // The generated Database type predates these two functions, so the call is
  // typed here rather than regenerating every table type for two RPCs.
  const client = supabase as unknown as {
    rpc: (name: string, params: Record<string, unknown>) => Promise<{ error: { message: string } | null }>;
  };
  const { error } = await client.rpc(fn, args);
  return error?.message ?? null;
}

export type BreakActionResult = {
  error: string | null;
  /** When the open break started, or null when no break is running. */
  breakStartedAt: string | null;
  /** Closed break seconds on the task right now (excludes a running break). */
  breakSeconds: number;
};

/**
 * 2026-12-02g (Phase 5) — ☕ Break / ▶ Resume work.
 *
 * A break is NOT a pause: pausing ends the session, a break records an interval
 * inside it. Both functions live in the database (db/2026-12-02g) so the rules —
 * timer must be running, one open break per task, seconds always derived from
 * the timestamps, stopping the timer closes the break — hold no matter which
 * screen (or a future cron) calls them. This wrapper only owns the ownership
 * check and the cache refresh.
 */
async function callTaskBreakRpc(
  supabase: ReturnType<typeof createServiceRoleClient>,
  fn: "start_task_break" | "end_task_break",
  taskId: string
): Promise<{ error: string | null; data: { breakStartedAt?: string | null; breakSeconds?: number } | null }> {
  const client = supabase as unknown as {
    rpc: (
      name: string,
      params: Record<string, unknown>
    ) => Promise<{ data: { breakStartedAt?: string | null; breakSeconds?: number } | null; error: { message: string } | null }>;
  };
  const { data, error } = await client.rpc(fn, { p_task_id: taskId });
  return { error: error?.message ?? null, data: data ?? null };
}

async function breakAction(
  id: string,
  fn: "start_task_break" | "end_task_break"
): Promise<BreakActionResult> {
  const employee = await requireCapability("task_management");
  const supabase = createServiceRoleClient();

  const { data: existing } = await supabase
    .from("tasks")
    .select("id, break_seconds")
    .eq("id", id)
    .eq("assigned_to_employee_id", employee.id)
    .maybeSingle();
  if (!existing) return { error: "Task not found.", breakStartedAt: null, breakSeconds: 0 };

  const { error, data } = await callTaskBreakRpc(supabase, fn, id);
  revalidatePath("/dashboard/tasks");
  revalidatePath("/dashboard/attendance");
  revalidatePath("/dashboard/attendance/admin");
  return {
    error,
    breakStartedAt: data?.breakStartedAt ?? null,
    breakSeconds: Number(data?.breakSeconds ?? existing.break_seconds ?? 0),
  };
}

/** ☕ Start a break inside the running session. */
export async function startTaskBreak(id: string): Promise<BreakActionResult> {
  return breakAction(id, "start_task_break");
}

/** ▶ End the break and go back to work (the task timer never stopped). */
export async function endTaskBreak(id: string): Promise<BreakActionResult> {
  return breakAction(id, "end_task_break");
}

export async function cancelOwnTask(id: string, reason?: string): Promise<TaskStatusActionResult> {
  const employee = await requireCapability("task_management");
  const supabase = createServiceRoleClient();
  const { data: existing } = await supabase
    .from("tasks")
    .select("id, status, time_spent_seconds")
    .eq("id", id)
    .eq("assigned_to_employee_id", employee.id)
    .maybeSingle();
  if (!existing) return { error: "Task not found.", success: false, status: null, timeSpentSeconds: 0 };
  if (existing.status === "Done") {
    return { error: "A completed task can't be cancelled.", success: false, status: null, timeSpentSeconds: existing.time_spent_seconds };
  }

  const rpcError = await callTaskStatusRpc(supabase, "cancel_task", { p_task_id: id, p_reason: reason?.trim() || null });
  if (rpcError) return { error: rpcError, success: false, status: null, timeSpentSeconds: existing.time_spent_seconds };

  await stopTaskReminders(id);
  const { data: after } = await supabase.from("tasks").select("status, time_spent_seconds").eq("id", id).single();
  revalidatePath("/dashboard/tasks");
  revalidatePath("/dashboard/attendance");
  revalidatePath("/dashboard/attendance/admin");
  return {
    error: null,
    success: true,
    status: after?.status ?? "Cancelled",
    timeSpentSeconds: after?.time_spent_seconds ?? existing.time_spent_seconds,
  };
}

export async function reopenOwnTask(id: string, reason?: string): Promise<TaskStatusActionResult> {
  const employee = await requireCapability("task_management");
  const supabase = createServiceRoleClient();
  const { data: existing } = await supabase
    .from("tasks")
    .select("id, status, time_spent_seconds")
    .eq("id", id)
    .eq("assigned_to_employee_id", employee.id)
    .maybeSingle();
  if (!existing) return { error: "Task not found.", success: false, status: null, timeSpentSeconds: 0 };
  if (existing.status === "Pending" || existing.status === "In Progress") {
    return { error: "This task is already open.", success: false, status: null, timeSpentSeconds: existing.time_spent_seconds };
  }

  const rpcError = await callTaskStatusRpc(supabase, "reopen_task", { p_task_id: id, p_reason: reason?.trim() || null });
  if (rpcError) return { error: rpcError, success: false, status: null, timeSpentSeconds: existing.time_spent_seconds };

  const { data: after } = await supabase.from("tasks").select("status, time_spent_seconds").eq("id", id).single();
  revalidatePath("/dashboard/tasks");
  revalidatePath("/dashboard/attendance");
  revalidatePath("/dashboard/attendance/admin");
  return {
    error: null,
    success: true,
    status: after?.status ?? "Pending",
    timeSpentSeconds: after?.time_spent_seconds ?? existing.time_spent_seconds,
  };
}

/**
 * The assigner cancels a task they created.
 *
 * 2026-12-02d — this used to DELETE the row while the employee's own Cancel
 * wrote status 'Cancelled', so one button name had two behaviours. Both now go
 * through cancel_task(): the status plus its history row, never a delete.
 */
export async function cancelTask(id: string): Promise<TaskStatusActionResult> {
  const employee = await requireCapability("task_management");
  const supabase = createServiceRoleClient();
  const { data: existing } = await supabase
    .from("tasks")
    .select("id, status, time_spent_seconds")
    .eq("id", id)
    .eq("assigned_by_employee_id", employee.id)
    .maybeSingle();
  if (!existing) return { error: "Task not found.", success: false, status: null, timeSpentSeconds: 0 };
  if (existing.status === "Done" || existing.status === "Cancelled") {
    return { error: "This task is already closed.", success: false, status: null, timeSpentSeconds: existing.time_spent_seconds };
  }

  const rpcError = await callTaskStatusRpc(supabase, "cancel_task", { p_task_id: id, p_reason: null });
  if (rpcError) return { error: rpcError, success: false, status: null, timeSpentSeconds: existing.time_spent_seconds };

  await stopTaskReminders(id);
  const { data: after } = await supabase.from("tasks").select("status, time_spent_seconds").eq("id", id).single();
  revalidatePath("/dashboard/tasks");
  revalidatePath("/dashboard/attendance");
  revalidatePath("/dashboard/attendance/admin");
  return {
    error: null,
    success: true,
    status: after?.status ?? "Cancelled",
    timeSpentSeconds: after?.time_spent_seconds ?? existing.time_spent_seconds,
  };
}

// ---------------------------------------------------------------------------
// 2026-12-04c — edit / delete inside the 48-hour window, plus the history.
//
// "Task auto or manual jo add hoga usko 48 hours tak edit or delete kiya ja
// sake, aur kisne kab edit kiya hai with time vo bhi" — this is that window.
//
// The window and the write itself live in the DATABASE
// (update_task_details()/delete_task_within_window()), measured from the row's
// OWN created_at — so a back-dated task counts from its back date and a
// browser clock can never widen it. These actions only check who may try,
// normalise the form values, and translate the database's refusal into words.
// ---------------------------------------------------------------------------
export type TaskEditInput = {
  description: string;
  category: string;
  priority: string;
  deadline: string; // "" = none
  website: string;
};

export type TaskEditState = { error: string | null; success: boolean };

export type TaskEditHistoryRow = {
  id: string;
  employeeName: string;
  action: "update" | "delete";
  changedFields: string[];
  changedAt: string;
};

const TASK_PRIORITIES = ["Low", "Medium", "High", "Urgent"];

function taskWindowMessage(message: string): string {
  if (message.includes("TASK_EDIT_WINDOW_CLOSED")) {
    return "This task is more than 48 hours old — it can no longer be edited.";
  }
  if (message.includes("TASK_DELETE_WINDOW_CLOSED")) {
    return "This task is more than 48 hours old — it can no longer be deleted.";
  }
  if (message.includes("TASK_NOT_FOUND")) return "Task not found.";
  if (message.includes("TASK_NOTHING_TO_UPDATE")) return "Nothing changed.";
  return message;
}

/** Load a task the signed-in employee is allowed to change (assigner or assignee). */
async function loadOwnedTask(
  id: string,
  employeeId: string
): Promise<{
  assigned_by_employee_id: string;
  assigned_to_employee_id: string;
  description: string;
  category: string | null;
  priority: string;
  deadline: string | null;
  website: string | null;
} | null> {
  const supabase = createServiceRoleClient();
  const { data } = await supabase
    .from("tasks")
    .select("assigned_by_employee_id, assigned_to_employee_id, description, category, priority, deadline, website")
    .eq("id", id)
    .is("deleted_at", null)
    .maybeSingle();
  if (!data) return null;
  // Only the two people on the task may change it — an unrelated employee
  // must not be able to edit/delete any task id from the URL.
  if (data.assigned_by_employee_id !== employeeId && data.assigned_to_employee_id !== employeeId) return null;
  return data;
}

/** Edit a task's own fields; allowed for 48 hours after it was added. */
export async function updateTask(id: string, input: TaskEditInput): Promise<TaskEditState> {
  const employee = await requireCapability("task_management");
  const existing = await loadOwnedTask(id, employee.id);
  if (!existing) return { error: "Task not found.", success: false };

  const description = input.description.trim();
  if (!description) return { error: "Description can't be empty.", success: false };

  // Only the fields that actually changed are sent, so the history records
  // what was edited rather than every field on the form.
  const changes: Record<string, string> = {};
  if (description !== existing.description) changes.description = description;
  const category = input.category.trim();
  if (category !== (existing.category ?? "")) changes.category = category;
  const priority = TASK_PRIORITIES.includes(input.priority) ? input.priority : existing.priority;
  if (priority !== existing.priority) changes.priority = priority;
  const deadline = /^\d{4}-\d{2}-\d{2}$/.test(input.deadline) ? input.deadline : "";
  if (deadline !== (existing.deadline ?? "")) changes.deadline = deadline;
  const website = input.website.trim();
  if (website !== (existing.website ?? "")) changes.website = website;

  if (Object.keys(changes).length === 0) return { error: null, success: true };

  const supabase = createServiceRoleClient();
  // The generated Database type predates these two functions, so the call is
  // typed here — same approach as callTaskStatusRpc above.
  const client = supabase as unknown as {
    rpc: (name: string, params: Record<string, unknown>) => Promise<{ error: { message: string } | null }>;
  };
  const { error } = await client.rpc("update_task_details", {
    p_task_id: id,
    p_employee_id: employee.id,
    p_employee_name: employee.name,
    p_changes: changes,
  });
  if (error) return { error: taskWindowMessage(error.message), success: false };

  if (existing.assigned_to_employee_id !== employee.id) {
    await createTaskUpdatedNotification({
      companyId: employee.currentCompanyId,
      employeeId: existing.assigned_to_employee_id,
      senderEmployeeId: employee.id,
      senderName: employee.name,
      taskId: id,
      description: changes.description ?? existing.description,
      priority: changes.priority ?? existing.priority,
      deadline: changes.deadline !== undefined ? changes.deadline || null : existing.deadline,
      changedFields: Object.keys(changes),
    });
  }

  revalidatePath("/dashboard/tasks");
  revalidatePath("/dashboard/attendance");
  revalidatePath("/dashboard/attendance/admin");
  return { error: null, success: true };
}

/** Delete a task (soft: the row and its history stay); 48 hours after adding. */
export async function deleteTask(id: string): Promise<TaskEditState> {
  const employee = await requireCapability("task_management");
  const existing = await loadOwnedTask(id, employee.id);
  if (!existing) return { error: "Task not found.", success: false };

  const supabase = createServiceRoleClient();
  const client = supabase as unknown as {
    rpc: (name: string, params: Record<string, unknown>) => Promise<{ error: { message: string } | null }>;
  };
  const { error } = await client.rpc("delete_task_within_window", {
    p_task_id: id,
    p_employee_id: employee.id,
    p_employee_name: employee.name,
  });
  if (error) return { error: taskWindowMessage(error.message), success: false };

  await stopTaskReminders(id);

  revalidatePath("/dashboard/tasks");
  revalidatePath("/dashboard/attendance");
  revalidatePath("/dashboard/attendance/admin");
  return { error: null, success: true };
}

/** Who changed this task, and when — newest first. Read-only. */
export async function getTaskEdits(id: string): Promise<TaskEditHistoryRow[]> {
  const employee = await requireCapability("task_management");
  const supabase = createServiceRoleClient();
  const { data: task } = await supabase
    .from("tasks")
    .select("assigned_by_employee_id, assigned_to_employee_id")
    .eq("id", id)
    .maybeSingle();
  if (!task) return [];
  if (task.assigned_by_employee_id !== employee.id && task.assigned_to_employee_id !== employee.id) return [];

  const { data } = await supabase
    .from("task_edit_history")
    .select("id, employee_name, action, changed_fields, changed_at")
    .eq("task_id", id)
    .order("changed_at", { ascending: false })
    .limit(20);

  return (data ?? []).map((row) => ({
    id: row.id,
    employeeName: row.employee_name || "—",
    action: row.action === "delete" ? "delete" : "update",
    changedFields: row.changed_fields ?? [],
    changedAt: row.changed_at ?? "",
  }));
}
