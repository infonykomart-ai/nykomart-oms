// 2026-12-09a — scheduler health rows.
//
// A cron that ran and a cron that silently stopped look the same in the logs
// unless each run writes a row. These helpers write that row and never throw:
// a health-record failure must not fail the job it describes (same rule as the
// activity writer and the audit log).
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";

export type JobRunStatus = "success" | "failed" | "partial";

/** Start a run. Returns the row id, or null when the table is not applied yet. */
export async function startJobRun(jobName: string): Promise<number | null> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { data, error } = await supabase
      .from("scheduler_job_runs")
      .insert({ job_name: jobName, status: "running" })
      .select("id")
      .single();
    if (error) {
      console.error("[scheduler] startJobRun failed", error.message);
      return null;
    }
    return typeof data?.id === "number" ? data.id : Number(data?.id ?? 0) || null;
  } catch (err) {
    console.error("[scheduler] startJobRun threw", err);
    return null;
  }
}

/** Finish a run. Safe to call with a null id (start failed). */
export async function finishJobRun(
  id: number | null,
  result: {
    status: JobRunStatus;
    processed?: number;
    failed?: number;
    detail?: Record<string, unknown>;
    errorMessage?: string | null;
  }
): Promise<void> {
  if (!id) return;
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { error } = await supabase
      .from("scheduler_job_runs")
      .update({
        status: result.status,
        finished_at: new Date().toISOString(),
        processed: Math.max(0, Math.trunc(result.processed ?? 0)),
        failed: Math.max(0, Math.trunc(result.failed ?? 0)),
        detail: result.detail ?? null,
        error_message: result.errorMessage ?? null,
      })
      .eq("id", id);
    if (error) console.error("[scheduler] finishJobRun failed", error.message);
  } catch (err) {
    console.error("[scheduler] finishJobRun threw", err);
  }
}

export type JobHealth = {
  jobName: string;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  processed: number;
  failed: number;
};

/** Latest run + last success + last failure per job, for the admin card. */
export async function loadJobHealth(jobNames: string[]): Promise<JobHealth[]> {
  const supabase = createServiceRoleClientUnchecked();
  const { data, error } = await supabase
    .from("scheduler_job_runs")
    .select("job_name, started_at, status, processed, failed")
    .in("job_name", jobNames)
    .order("started_at", { ascending: false })
    .limit(200);
  if (error) return [];

  const out = new Map<string, JobHealth>();
  for (const name of jobNames) {
    out.set(name, {
      jobName: name,
      lastRunAt: null,
      lastStatus: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      processed: 0,
      failed: 0,
    });
  }
  for (const row of data ?? []) {
    const item = out.get(row.job_name);
    if (!item) continue;
    if (!item.lastRunAt) {
      item.lastRunAt = row.started_at;
      item.lastStatus = row.status;
      item.processed = row.processed ?? 0;
      item.failed = row.failed ?? 0;
    }
    if (row.status === "success" && !item.lastSuccessAt) item.lastSuccessAt = row.started_at;
    if (row.status === "failed" && !item.lastFailureAt) item.lastFailureAt = row.started_at;
  }
  return [...out.values()];
}
