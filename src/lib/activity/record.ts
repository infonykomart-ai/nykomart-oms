// 2026-12-02 — the ONE writer for employee_activity_events (Phase 2).
//
// Uses its own plain supabase-js client (NOT createServiceRoleClient) for one
// important reason: that factory now returns an OBSERVED client
// (src/lib/activity/observe.ts). Writing an activity event through the
// observed client would try to log the logging, forever. This client is
// deliberately invisible to the observer.
//
// Every failure is swallowed after a console.error, exactly like logAudit()
// and logEntryError(): tracking must never break, slow down or change the
// business action it describes. The event is committed by
// record_activity_event() together with its outbox row in one transaction,
// so once this resolves the event is durable.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export type ActivityVerb = "create" | "update" | "delete" | "approve" | "reject" | "issue" | "view" | "sync";
export type ActivityEventSource = "server_action" | "page_view" | "api" | "system";
export type DurationSource = "none" | "form_open" | "task" | "workflow_step";

export type ActivityEventInput = {
  /** Idempotency key — reused by every retry of the SAME event. */
  eventKey: string;
  module: string;
  actionCode: string;
  verb: ActivityVerb;
  employeeId?: string | null;
  employeeName?: string | null;
  companyId?: string | null;
  departmentId?: string | null;
  pagePath?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  entityLabel?: string | null;
  orderId?: string | null;
  poRef?: string | null;
  sku?: string | null;
  status?: "completed" | "failed";
  eventSource?: ActivityEventSource;
  startedAt?: string | null;
  completedAt?: string | null;
  durationSeconds?: number | null;
  durationSource?: DurationSource;
  errorMessage?: string | null;
  metadata?: Record<string, unknown> | null;
  sessionKey?: string | null;
  taskId?: string | null;
  /** Page views do not need derived work yet, so they skip the outbox row. */
  enqueue?: boolean;
};

let writer: SupabaseClient | null = null;

function activityWriter(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  if (!writer) {
    writer = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
  }
  return writer;
}

/**
 * Persist one activity event. Never throws; never returns a value the caller
 * needs. Resolves once the event (and its outbox row) are committed.
 */
export async function recordActivityEvent(input: ActivityEventInput): Promise<void> {
  try {
    const client = activityWriter();
    if (!client) return; // no credentials (e.g. a bare build) — nothing to log to
    const { error } = await client.rpc("record_activity_event", {
      p_event: {
        event_key: input.eventKey,
        company_id: input.companyId ?? null,
        employee_id: input.employeeId ?? null,
        employee_name: input.employeeName ?? "",
        department_id: input.departmentId ?? null,
        module: input.module,
        page_path: input.pagePath ?? null,
        action_code: input.actionCode,
        verb: input.verb,
        entity_type: input.entityType ?? null,
        entity_id: input.entityId ?? null,
        entity_label: input.entityLabel ?? null,
        order_id: input.orderId ?? null,
        po_ref: input.poRef ?? null,
        sku: input.sku ?? null,
        status: input.status ?? "completed",
        event_source: input.eventSource ?? "server_action",
        started_at: input.startedAt ?? null,
        completed_at: input.completedAt ?? null,
        duration_seconds: input.durationSeconds ?? null,
        duration_source: input.durationSource ?? "none",
        error_message: input.errorMessage ?? null,
        metadata: input.metadata ?? null,
        session_key: input.sessionKey ?? null,
        task_id: input.taskId ?? null,
      },
      p_enqueue: input.enqueue ?? true,
    });
    if (error) {
      console.error("[activity] record_activity_event failed", error.message);
    }
  } catch (err) {
    // The database migration may not be applied yet, Supabase may be down —
    // either way the business action already succeeded and must not fail.
    console.error("[activity] record_activity_event threw", err);
  }
}
