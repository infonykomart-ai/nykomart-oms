// GET /api/desktop/my-activity?date=YYYY-MM-DD
// The signed-in employee's own desktop activity summary. Identity comes from
// the session/device credential, never from a query parameter.
import { NextResponse } from "next/server";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { authenticateEmployee } from "@/lib/desktop-tracker/auth";
import { jsonError } from "@/lib/desktop-tracker/http";
import { getDraftsForEmployee, istDayBounds, mapDraftForApi } from "@/lib/desktop-tracker/service";
import { computeActiveMinutesForDay, type StoredInterval } from "@/lib/desktop-tracker/validation";
import { todayIST } from "@/lib/attendance/ist-date";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(request: Request) {
  const auth = await authenticateEmployee(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);

  const url = new URL(request.url);
  const dateParam = url.searchParams.get("date") ?? "";
  const date = DATE_RE.test(dateParam) ? dateParam : todayIST();
  if (date > todayIST()) return jsonError("Future date is not allowed.", 400);
  const { startMs, endMs } = istDayBounds(date);
  const startIso = new Date(startMs).toISOString();
  const endIso = new Date(endMs).toISOString();

  const supabase = createServiceRoleClientUnchecked();
  const [{ data: events }, { data: intervals }, { data: devices }, drafts] = await Promise.all([
    supabase
      .from("desktop_activity_events")
      .select("id, event_type, event_at, folder_mapping_id, file_name, application_name, executable_name, metadata")
      .eq("employee_id", auth.employeeId)
      .gte("event_at", startIso)
      .lt("event_at", endIso)
      .order("event_at", { ascending: true })
      .limit(500),
    supabase
      .from("desktop_work_intervals")
      .select("device_id, interval_type, start_at, end_at")
      .eq("employee_id", auth.employeeId)
      .lt("start_at", endIso)
      .or(`end_at.is.null,end_at.gte.${startIso}`),
    supabase.from("desktop_devices").select("id, device_name, device_type, status, last_heartbeat_at").eq("employee_id", auth.employeeId),
    getDraftsForEmployee(auth.employeeId, date, date),
  ]);

  const heartbeatByDevice = new Map((devices ?? []).map((d) => [d.id, d.last_heartbeat_at]));
  const activeMinutes = computeActiveMinutesForDay({
    intervals: (intervals ?? []).map((iv) => ({
      deviceId: iv.device_id,
      intervalType: iv.interval_type as StoredInterval["intervalType"],
      startAt: iv.start_at,
      endAt: iv.end_at,
    })),
    dayStartMs: startMs,
    dayEndMs: endMs,
    heartbeatByDevice,
  });

  const byType: Record<string, number> = {};
  for (const ev of events ?? []) byType[ev.event_type] = (byType[ev.event_type] ?? 0) + 1;

  return NextResponse.json({
    ok: true,
    date,
    activeMinutes,
    eventCount: (events ?? []).length,
    countsByType: byType,
    devices: devices ?? [],
    drafts: drafts.map(mapDraftForApi),
    events: (events ?? []).map((e) => ({
      id: e.id,
      eventType: e.event_type,
      eventAt: e.event_at,
      fileName: e.file_name,
      applicationName: e.application_name,
      executableName: e.executable_name,
    })),
  });
}
