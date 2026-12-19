// Server-side desktop tracker service. All writes go through the service-role
// client AFTER the API route verifies the device credential / OMS capability.
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { addDaysToDateStr, todayIST } from "@/lib/attendance/ist-date";
import type { AuthenticatedDevice } from "./types";
import {
  buildDesktopSummaryLines,
  buildDraftGroups,
  computeActiveMinutesForDay,
  isAutoDraftText,
  isUuid,
  normalizeWindowsPath,
  normalizeWebsiteDomain,
  resolveSupersededBrowserDraft,
  summarizeDailyWork,
  validateApprovedFolderPath,
  trackerRowBody,
  trackerRowTitle,
  isTrackerRowDescription,
  TRACKER_LOG_PREFIX,
  validateDesktopEvent,
  type DraftSourceEvent,
  type StoredInterval,
} from "./validation";
export { buildDesktopSummaryLines } from "./validation";
import { MAX_BATCH_EVENTS, MAX_BATCH_INTERVALS, type DesktopIntervalInput } from "./types";
import { normalizeInstalledApplications, type InstalledApplicationInput } from "./installed-apps";

const DEFAULTS = {
  idle_threshold_seconds: 300,
  heartbeat_seconds: 60,
  foreground_check_seconds: 15,
  sync_interval_seconds: 60,
  pause_allowed: true,
  active: true,
};

export function istDayBounds(date: string): { startMs: number; endMs: number } {
  const startMs = new Date(`${date}T00:00:00+05:30`).getTime();
  return { startMs, endMs: startMs + 86_400_000 };
}

function istDateOfNow(): string {
  return todayIST();
}

export async function getTrackerSettings(companyId: string) {
  const supabase = createServiceRoleClientUnchecked();
  const { data } = await supabase
    .from("desktop_tracker_settings")
    .select("idle_threshold_seconds, heartbeat_seconds, foreground_check_seconds, sync_interval_seconds, pause_allowed, active")
    .eq("company_id", companyId)
    .maybeSingle();
  return data ?? DEFAULTS;
}

export async function getConfigForDevice(device: AuthenticatedDevice) {
  // Safe pending folder requests are approved automatically, so employees do
  // not wait for an admin click. Unsafe paths stay pending for review.
  try {
    await autoApprovePendingFolderRequests(device);
  } catch (error) {
    console.error("[desktop] auto-approve pending folders failed", error);
  }
  const supabase = createServiceRoleClientUnchecked();
  const [settings, { data: folders }, { data: apps }, { data: consents }, { data: requests }, { data: syncState }] =
    await Promise.all([
      getTrackerSettings(device.companyId),
      supabase
        .from("desktop_folder_mappings")
        .select("id, folder_display_name, approved_path, project_id, device_id, approval_status, created_at")
        .eq("employee_id", device.employeeId)
        .eq("approval_status", "approved")
        .order("folder_display_name"),
      supabase
        .from("desktop_approved_applications")
        .select("id, application_name, executable_name, active")
        .eq("company_id", device.companyId)
        .eq("active", true)
        .order("application_name"),
      supabase
        .from("desktop_tracking_consents")
        .select("id, consent_version, consent_status, consented_at, revoked_at")
        .eq("device_id", device.deviceId)
        .order("created_at", { ascending: false })
        .limit(5),
      supabase
        .from("desktop_folder_requests")
        .select("id, requested_path, reason, status, review_note, created_at, reviewed_at")
        .eq("employee_id", device.employeeId)
        .order("created_at", { ascending: false })
        .limit(20),
      supabase
        .from("desktop_agent_sync_state")
        .select("last_synced_at, sync_status, pending_event_count, updated_at")
        .eq("device_id", device.deviceId)
        .maybeSingle(),
    ]);

  // Only folders for this employee/device are returned; other employees'
  // paths are never exposed.
  const foldersForDevice = (folders ?? []).filter((f) => !f.device_id || f.device_id === device.deviceId);
  const latestConsent = (consents ?? [])[0] ?? null;
  const consentGranted = latestConsent?.consent_status === "granted";

  return {
    employee: { id: device.employeeId, name: device.employeeName, companyId: device.companyId },
    device: {
      id: device.deviceId,
      name: device.deviceName,
      type: device.deviceType,
      status: device.status,
      trackingState: device.trackingState,
      appVersion: null,
    },
    consent: {
      granted: consentGranted,
      version: latestConsent?.consent_version ?? "2026-12-15",
      consentedAt: latestConsent?.consented_at ?? null,
      history: consents ?? [],
    },
    policy: {
      idleThresholdSeconds: settings.idle_threshold_seconds,
      heartbeatSeconds: settings.heartbeat_seconds,
      foregroundCheckSeconds: settings.foreground_check_seconds,
      syncIntervalSeconds: settings.sync_interval_seconds,
      pauseAllowed: settings.pause_allowed,
      active: settings.active,
    },
    folders: foldersForDevice.map((f) => ({
      id: f.id,
      displayName: f.folder_display_name,
      path: f.approved_path,
      projectId: f.project_id,
      deviceId: f.device_id,
    })),
    applications: (apps ?? []).map((a) => ({
      id: a.id,
      name: a.application_name,
      executable: a.executable_name,
    })),
    folderRequests: (requests ?? []).map((r) => ({
      id: r.id,
      requestedPath: r.requested_path,
      reason: r.reason,
      status: r.status,
      reviewNote: r.review_note,
    })),
    syncState: syncState ?? null,
  };
}

function folderDisplayNameForPath(path: string): string {
  return normalizeWindowsPath(path).split("\\").filter(Boolean).pop()?.slice(0, 120) || "Approved Folder";
}

async function findFolderMappingByPath(
  supabase: ReturnType<typeof createServiceRoleClientUnchecked>,
  employeeId: string,
  path: string
) {
  const { data, error } = await supabase
    .from("desktop_folder_mappings")
    .select("id, folder_display_name, approval_status")
    .eq("employee_id", employeeId)
    .ilike("approved_path", path)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

async function ensureApprovedFolderMapping(
  supabase: ReturnType<typeof createServiceRoleClientUnchecked>,
  device: AuthenticatedDevice,
  path: string,
  deviceId?: string | null
) {
  const now = new Date().toISOString();
  const displayName = folderDisplayNameForPath(path);
  const existing = await findFolderMappingByPath(supabase, device.employeeId, path);

  if (existing) {
    // A folder an admin removed must never become approved again from the
    // device sync/auto-approve path. Only an admin review or an admin direct
    // assignment can approve it again.
    if (existing.approval_status !== "approved") {
      return {
        displayName: existing.folder_display_name || displayName,
        created: false,
        blockedAsRemoved: true,
      };
    }
    const { error } = await supabase
      .from("desktop_folder_mappings")
      .update({
        folder_display_name: existing.folder_display_name || displayName,
        approved_path: path,
        approval_status: "approved",
        updated_at: now,
      })
      .eq("id", existing.id);
    if (error) throw new Error(error.message);
    return { displayName: existing.folder_display_name || displayName, created: false, blockedAsRemoved: false };
  }

  const { error } = await supabase.from("desktop_folder_mappings").insert({
    company_id: device.companyId,
    employee_id: device.employeeId,
    device_id: deviceId ?? device.deviceId,
    folder_display_name: displayName,
    approved_path: path,
    approval_status: "approved",
  });
  if (error && error.code !== "23505") throw new Error(error.message);
  return { displayName, created: true, blockedAsRemoved: false };
}

export type FolderRequestSubmitResult =
  | { ok: true; path: string; displayName: string; status: "approved" | "pending" }
  | { ok: false; error: string };

/**
 * Employee requests a work folder from the desktop app. Safe NEW work folders
 * are auto-approved immediately (no admin step). If the same path was removed
 * by an admin, the request stays pending for admin review. Unsafe paths stay
 * blocked with a clear message.
 */
export async function submitFolderRequest(
  device: AuthenticatedDevice,
  rawPath: string
): Promise<FolderRequestSubmitResult> {
  const check = validateApprovedFolderPath(rawPath);
  if (!check.ok) return check;
  const supabase = createServiceRoleClientUnchecked();
  const now = new Date().toISOString();

  const existing = await findFolderMappingByPath(supabase, device.employeeId, check.path);
  if (existing?.approval_status === "removed") {
    const { error } = await supabase.from("desktop_folder_requests").insert({
      company_id: device.companyId,
      employee_id: device.employeeId,
      device_id: device.deviceId,
      requested_path: check.path,
      status: "pending",
      review_note: "Removed folder requested again. Waiting for admin review.",
    });
    if (error) throw new Error(error.message);
    return {
      ok: true,
      path: check.path,
      displayName: existing.folder_display_name || folderDisplayNameForPath(check.path),
      status: "pending",
    };
  }

  const mapping = await ensureApprovedFolderMapping(supabase, device, check.path);
  if (mapping.blockedAsRemoved) {
    const { error } = await supabase.from("desktop_folder_requests").insert({
      company_id: device.companyId,
      employee_id: device.employeeId,
      device_id: device.deviceId,
      requested_path: check.path,
      status: "pending",
      review_note: "Removed folder requested again. Waiting for admin review.",
    });
    if (error) throw new Error(error.message);
    return { ok: true, path: check.path, displayName: mapping.displayName, status: "pending" };
  }
  const { error } = await supabase.from("desktop_folder_requests").insert({
    company_id: device.companyId,
    employee_id: device.employeeId,
    device_id: device.deviceId,
    requested_path: check.path,
    status: "approved",
    reviewed_at: now,
    review_note: "Auto-approved safe work folder from desktop app",
  });
  if (error) throw new Error(error.message);
  return { ok: true, path: check.path, displayName: mapping.displayName, status: "approved" };
}

/** Backward-compatible name used by the folder-requests route. */
export async function autoApproveFolderRequest(device: AuthenticatedDevice, rawPath: string) {
  return submitFolderRequest(device, rawPath);
}

export async function autoApprovePendingFolderRequests(device: AuthenticatedDevice) {
  const supabase = createServiceRoleClientUnchecked();
  const { data: pending, error } = await supabase
    .from("desktop_folder_requests")
    .select("id, device_id, requested_path")
    .eq("employee_id", device.employeeId)
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .limit(50);
  if (error || !pending?.length) return;

  const now = new Date().toISOString();
  for (const req of pending) {
    const check = validateApprovedFolderPath(req.requested_path);
    if (!check.ok) continue;
    try {
      const existing = await findFolderMappingByPath(supabase, device.employeeId, check.path);
      // Admin-removed folders wait for a manual admin review forever. Do not
      // auto-approve them from the pending queue.
      if (existing?.approval_status === "removed") continue;
    } catch (mappingError) {
      console.error("[desktop] removed-folder check failed", mappingError);
      continue;
    }
    const { error: updateError } = await supabase
      .from("desktop_folder_requests")
      .update({
        status: "approved",
        reviewed_at: now,
        review_note: "Auto-approved safe work folder",
      })
      .eq("id", req.id)
      .eq("status", "pending");
    if (updateError) continue;
    try {
      await ensureApprovedFolderMapping(supabase, device, check.path, req.device_id);
    } catch (mappingError) {
      console.error("[desktop] folder mapping auto-approve failed", mappingError);
    }
  }
}

/**
 * Auto-approves NEW applications installed on this employee's PC.
 * An application an admin removed (active=false) stays removed: the PC sync
 * must never reactivate it. Only an admin re-adding it turns it active again.
 */
export async function autoApproveInstalledApplications(
  device: AuthenticatedDevice,
  rawApplications: unknown[]
): Promise<{ approvedCount: number; addedCount: number; reactivatedCount: number; applications: InstalledApplicationInput[] }> {
  const applications = normalizeInstalledApplications(rawApplications);
  if (applications.length === 0) return { approvedCount: 0, addedCount: 0, reactivatedCount: 0, applications };

  const supabase = createServiceRoleClientUnchecked();
  const { data: existing, error: existingError } = await supabase
    .from("desktop_approved_applications")
    .select("id, executable_name, active")
    .eq("company_id", device.companyId);
  if (existingError) throw new Error(existingError.message);

  const byExe = new Map((existing ?? []).map((row) => [String(row.executable_name).trim().toLowerCase(), row]));
  const inserts: {
    company_id: string;
    application_name: string;
    executable_name: string;
    active: boolean;
    created_by: string;
  }[] = [];

  let approvedCount = 0;
  for (const app of applications) {
    const row = byExe.get(app.executable);
    if (row) {
      // Existing row (active or admin-removed) is left untouched.
      if (row.active) approvedCount++;
    } else {
      inserts.push({
        company_id: device.companyId,
        application_name: app.name,
        executable_name: app.executable,
        active: true,
        created_by: device.employeeId,
      });
    }
  }

  if (inserts.length > 0) {
    const { error } = await supabase.from("desktop_approved_applications").insert(inserts);
    // A concurrent device may have inserted the same executable first; the
    // unique index keeps one row and the next sync sees it as active.
    if (error && error.code !== "23505") throw new Error(error.message);
  }

  return {
    approvedCount: approvedCount + inserts.length,
    addedCount: inserts.length,
    reactivatedCount: 0,
    applications,
  };
}

export async function recordConsent(device: AuthenticatedDevice, consentVersion: string) {
  const supabase = createServiceRoleClientUnchecked();
  const now = new Date().toISOString();
  const { error: consentError } = await supabase.from("desktop_tracking_consents").insert({
    employee_id: device.employeeId,
    device_id: device.deviceId,
    consent_version: consentVersion.slice(0, 40) || "2026-12-15",
    consent_status: "granted",
    consented_at: now,
  });
  if (consentError) throw new Error(consentError.message);

  const { error } = await supabase
    .from("desktop_devices")
    .update({ status: "active", consent_at: now, updated_at: now })
    .eq("id", device.deviceId);
  if (error) throw new Error(error.message);
}

export async function recordPauseState(device: AuthenticatedDevice, state: "active" | "paused" | "stopped") {
  const supabase = createServiceRoleClientUnchecked();
  const now = new Date().toISOString();
  const { error } = await supabase
    .from("desktop_devices")
    .update({ tracking_state: state, updated_at: now })
    .eq("id", device.deviceId);
  if (error) throw new Error(error.message);

  if (state === "paused") {
    const { error: ivError } = await supabase.from("desktop_work_intervals").insert({
      interval_uuid: crypto.randomUUID(),
      company_id: device.companyId,
      employee_id: device.employeeId,
      device_id: device.deviceId,
      interval_type: "paused",
      start_at: now,
      end_at: null,
      source: "desktop_agent",
    });
    if (ivError) throw new Error(ivError.message);
  } else {
    // Close any open paused interval when tracking resumes or stops.
    const { error: ivError } = await supabase
      .from("desktop_work_intervals")
      .update({ end_at: now })
      .eq("device_id", device.deviceId)
      .eq("interval_type", "paused")
      .is("end_at", null);
    if (ivError) throw new Error(ivError.message);
  }
}

export async function recordHeartbeat(device: AuthenticatedDevice) {
  const supabase = createServiceRoleClientUnchecked();
  const now = new Date().toISOString();
  const previous = device.lastHeartbeatAt;

  // A crashed agent can leave an open interval. Close it at the LAST valid
  // heartbeat, so silence is never credited as work.
  if (previous) {
    await supabase
      .from("desktop_work_intervals")
      .update({ end_at: previous })
      .eq("device_id", device.deviceId)
      .in("interval_type", ["active", "idle"])
      .is("end_at", null)
      .lt("start_at", previous);
  }

  const { error } = await supabase
    .from("desktop_devices")
    .update({ last_heartbeat_at: now, updated_at: now })
    .eq("id", device.deviceId);
  if (error) throw new Error(error.message);

  await supabase.from("desktop_agent_sync_state").upsert(
    { device_id: device.deviceId, sync_status: "ok", updated_at: now },
    { onConflict: "device_id" }
  );
  return now;
}

async function loadApprovedFolders(employeeId: string) {
  const supabase = createServiceRoleClientUnchecked();
  const { data } = await supabase
    .from("desktop_folder_mappings")
    .select("id, employee_id, device_id, folder_display_name, project_id, approval_status")
    .eq("employee_id", employeeId);
  const map = new Map(
    (data ?? []).map((f) => [
      f.id,
      {
        mappingId: f.id,
        employeeId: f.employee_id,
        deviceId: f.device_id,
        folderDisplayName: f.folder_display_name,
        projectId: f.project_id,
        approvalStatus: f.approval_status,
      },
    ])
  );
  return { rows: data ?? [], map };
}

export type IngestResult = {
  acceptedEventUuids: string[];
  rejected: { eventUuid: string; error: string }[];
  affectedDates: string[];
};

export async function ingestEvents(
  device: AuthenticatedDevice,
  inputs: unknown[],
  options: { skipDraftRebuild?: boolean } = {}
): Promise<IngestResult> {
  const result: IngestResult = { acceptedEventUuids: [], rejected: [], affectedDates: [] };
  if (inputs.length > MAX_BATCH_EVENTS) {
    return {
      acceptedEventUuids: [],
      rejected: inputs.slice(MAX_BATCH_EVENTS).map((v) => ({
        eventUuid: String((v as Record<string, unknown>)?.eventUuid ?? ""),
        error: `Batch limit is ${MAX_BATCH_EVENTS} events.`,
      })),
      affectedDates: [],
    };
  }
  const supabase = createServiceRoleClientUnchecked();
  const { map: folders, rows: folderRows } = await loadApprovedFolders(device.employeeId);
  const now = new Date();

  const valid = [];
  for (const input of inputs) {
    const check = validateDesktopEvent(input, {
      folders,
      employeeId: device.employeeId,
      deviceId: device.deviceId,
      now,
    });
    if (!check.ok) {
      const uuid = String((input as Record<string, unknown>)?.eventUuid ?? "");
      result.rejected.push({ eventUuid: uuid, error: check.error });
      continue;
    }
    valid.push(check.value);
  }
  if (valid.length === 0) return result;

  // Deduplicate by event_uuid. Existing rows count as accepted so the agent
  // can safely remove them from its local queue (idempotent retries).
  const uuids = valid.map((v) => v.eventUuid);
  const { data: existing } = await supabase
    .from("desktop_activity_events")
    .select("event_uuid")
    .in("event_uuid", uuids);
  const existingSet = new Set((existing ?? []).map((e) => e.event_uuid));

  const fresh = valid.filter((v) => !existingSet.has(v.eventUuid));
  for (const e of existingSet) result.acceptedEventUuids.push(e);

  const folderById = new Map(folderRows.map((f) => [f.id, f]));
  const insertRows = fresh.map((v) => ({
    event_uuid: v.eventUuid,
    company_id: device.companyId,
    employee_id: device.employeeId,
    device_id: device.deviceId,
    event_type: v.eventType,
    application_name: v.applicationName,
    executable_name: v.executableName,
    folder_mapping_id: v.folderMappingId,
    file_name: v.fileName,
    file_extension: v.fileExtension,
    event_at: v.eventAt,
    metadata: v.metadata,
  }));

  if (insertRows.length > 0) {
    const { data: inserted, error } = await supabase
      .from("desktop_activity_events")
      .insert(insertRows)
      .select("event_uuid, event_at, folder_mapping_id");
    if (error) throw new Error(error.message);
    for (const row of inserted ?? []) {
      result.acceptedEventUuids.push(row.event_uuid);
      const f = row.folder_mapping_id ? folderById.get(row.folder_mapping_id) : null;
      const date = istDateOfEvent(row.event_at);
      if (!result.affectedDates.includes(date)) result.affectedDates.push(date);
      // Keep folder/project mapping referenced so drafts can use it.
      void f;
    }
  }

  if (!options.skipDraftRebuild && result.affectedDates.length > 0) {
    for (const date of result.affectedDates.filter((d) => d <= istDateOfNow())) {
      await regenerateDrafts(device.employeeId, device.companyId, date);
    }
  }
  return result;
}

export function istDateOfEvent(iso: string): string {
  // IST = UTC + 05:30
  const ist = new Date(new Date(iso).getTime() + 5.5 * 3_600_000);
  return ist.toISOString().slice(0, 10);
}

export type IntervalIngestResult = {
  acceptedIntervalUuids: string[];
  rejected: { intervalUuid: string; error: string }[];
};

export async function ingestIntervals(
  device: AuthenticatedDevice,
  inputs: unknown
): Promise<IntervalIngestResult> {
  const out: IntervalIngestResult = { acceptedIntervalUuids: [], rejected: [] };
  if (!Array.isArray(inputs)) return out;
  if (inputs.length > MAX_BATCH_INTERVALS) {
    out.rejected.push({ intervalUuid: "", error: `Batch limit is ${MAX_BATCH_INTERVALS} intervals.` });
    return out;
  }
  const supabase = createServiceRoleClientUnchecked();
  const now = Date.now();
  const valid: (DesktopIntervalInput & { intervalUuid: string; startIso: string; endIso: string | null })[] = [];

  for (const raw of inputs) {
    const item = (raw ?? {}) as Record<string, unknown>;
    const uuid = String(item.intervalUuid ?? "");
    const type = String(item.intervalType ?? "");
    const start = new Date(String(item.startAt ?? ""));
    const endRaw = item.endAt != null && item.endAt !== "" ? new Date(String(item.endAt)) : null;
    if (!isUuid(uuid)) {
      out.rejected.push({ intervalUuid: uuid, error: "intervalUuid must be a UUID." });
      continue;
    }
    if (!["active", "idle", "paused"].includes(type)) {
      out.rejected.push({ intervalUuid: uuid, error: "Unknown intervalType." });
      continue;
    }
    if (Number.isNaN(start.getTime()) || (endRaw && Number.isNaN(endRaw.getTime()))) {
      out.rejected.push({ intervalUuid: uuid, error: "Invalid interval time." });
      continue;
    }
    const startMs = start.getTime();
    const endMs = endRaw ? endRaw.getTime() : null;
    if (endMs != null && endMs < startMs) {
      out.rejected.push({ intervalUuid: uuid, error: "endAt is before startAt." });
      continue;
    }
    if (startMs > now + 5 * 60_000 || (endMs != null && endMs > now + 5 * 60_000)) {
      out.rejected.push({ intervalUuid: uuid, error: "Interval time is in the future." });
      continue;
    }
    if (endMs != null && endMs - startMs > 86_400_000) {
      out.rejected.push({ intervalUuid: uuid, error: "Interval is longer than 24 hours." });
      continue;
    }
    valid.push({
      intervalUuid: uuid,
      intervalType: type,
      startAt: start.toISOString(),
      endAt: endRaw ? endRaw.toISOString() : null,
      source: typeof item.source === "string" ? item.source.slice(0, 60) : "desktop_agent",
      startIso: start.toISOString(),
      endIso: endRaw ? endRaw.toISOString() : null,
    });
  }
  if (valid.length === 0) return out;

  const rows = valid.map((v) => ({
    interval_uuid: v.intervalUuid,
    company_id: device.companyId,
    employee_id: device.employeeId,
    device_id: device.deviceId,
    interval_type: v.intervalType,
    start_at: v.startIso,
    end_at: v.endIso,
    source: v.source ?? "desktop_agent",
  }));
  const { error } = await supabase.from("desktop_work_intervals").upsert(rows, {
    onConflict: "interval_uuid",
    ignoreDuplicates: true,
  });
  if (error) throw new Error(error.message);
  out.acceptedIntervalUuids = valid.map((v) => v.intervalUuid);
  return out;
}

/**
 * Rebuild generated drafts for one employee/date from stored events and
 * active intervals. Employee edits (employee_description/status) are never
 * overwritten. Draft rows with no remaining source events are removed only
 * when the employee has not touched them.
 */
export async function regenerateDrafts(employeeId: string, companyId: string, date: string) {
  const supabase = createServiceRoleClientUnchecked();
  const { startMs, endMs } = istDayBounds(date);
  const startIso = new Date(startMs).toISOString();
  const endIso = new Date(endMs).toISOString();

  const [{ data: events }, { data: intervals }, { data: devices }, { data: folders }] = await Promise.all([
    supabase
      .from("desktop_activity_events")
      .select("id, event_uuid, event_type, event_at, folder_mapping_id, file_name, file_extension, application_name, executable_name, metadata, device_id")
      .eq("employee_id", employeeId)
      .gte("event_at", startIso)
      .lt("event_at", endIso),
    supabase
      .from("desktop_work_intervals")
      .select("device_id, interval_type, start_at, end_at")
      .eq("employee_id", employeeId)
      .lt("start_at", endIso)
      .or(`end_at.is.null,end_at.gte.${startIso}`),
    supabase.from("desktop_devices").select("id, device_name, last_heartbeat_at").eq("employee_id", employeeId),
    supabase
      .from("desktop_folder_mappings")
      .select("id, folder_display_name, project_id")
      .eq("employee_id", employeeId),
  ]);

  const heartbeatByDevice = new Map<string, string | null>(
    (devices ?? []).map((d) => [d.id, d.last_heartbeat_at])
  );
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

  const folderById = new Map((folders ?? []).map((f) => [f.id, f]));
  const deviceById = new Map((devices ?? []).map((d) => [d.id, d]));
  const sourceEvents: DraftSourceEvent[] = (events ?? []).map((e) => {
    const f = e.folder_mapping_id ? folderById.get(e.folder_mapping_id) : null;
    return {
      id: e.id,
      eventUuid: e.event_uuid,
      eventType: e.event_type,
      eventAt: e.event_at,
      folderMappingId: e.folder_mapping_id,
      fileName: e.file_name,
      fileExtension: e.file_extension,
      applicationName: e.application_name,
      executableName: e.executable_name,
      metadata: (e.metadata ?? {}) as Record<string, string | number | boolean>,
      deviceId: e.device_id ?? null,
      deviceName: e.device_id ? deviceById.get(e.device_id)?.device_name ?? null : null,
      folderDisplayName: f?.folder_display_name ?? null,
      projectId: f?.project_id ?? null,
    };
  });

  const groups = buildDraftGroups({ events: sourceEvents, activeMinutes });
  const { data: existingDrafts } = await supabase
    .from("employee_desktop_work_drafts")
    .select("id, title, folder_mapping_id, status, employee_description, generated_description, suggested_duration_minutes, source_event_ids")
    .eq("employee_id", employeeId)
    .eq("report_date", date);

  const existing = existingDrafts ?? [];
  const keepIds = new Set<string>();
  // Browser app drafts from before the per-website split (for example
  // "Application work — Google Chrome") contain the same time as the new
  // "Website work — <domain>" rows. Remove the old auto rows so time is not
  // counted twice; a real hand-written note stays with 0 added time.
  const supersededBrowserNames = new Set<string>();
  for (const ev of sourceEvents) {
    if (ev.eventType !== "app_active") continue;
    if (!normalizeWebsiteDomain(ev.metadata.website_domain)) continue;
    if (ev.applicationName) supersededBrowserNames.add(ev.applicationName);
    if (ev.executableName) supersededBrowserNames.add(ev.executableName);
  }

  for (const g of groups) {
    const match = existing.find(
      (d) =>
        d.title === g.title &&
        (d.folder_mapping_id ?? null) === (g.folderMappingId ?? null)
    );
    if (match) {
      keepIds.add(match.id);
      // Never overwrite what the employee wrote or decided. Accepted drafts,
      // and old auto-generated text saved as "edited", follow the latest
      // generated text (fresh time/sessions/websites). A real hand-written
      // edit or an excluded draft keeps its employee text.
      const keepEmployeeText =
        match.status === "excluded" ||
        (match.status === "edited" && !isAutoDraftText(match.employee_description)) ||
        (match.status === "draft" && !!match.employee_description);
      const nextEmployeeDescription = keepEmployeeText
        ? match.employee_description
        : match.status === "accepted" || match.status === "edited"
          ? g.generatedDescription
          : null;
      await supabase
        .from("employee_desktop_work_drafts")
        .update({
          generated_description: g.generatedDescription,
          employee_description: nextEmployeeDescription,
          suggested_duration_minutes: g.suggestedDurationMinutes,
          source_event_ids: g.sourceEventIds,
          project_id: g.projectId,
          updated_at: new Date().toISOString(),
        })
        .eq("id", match.id);
    } else {
      const { data: inserted } = await supabase
        .from("employee_desktop_work_drafts")
        .insert({
          company_id: companyId,
          employee_id: employeeId,
          report_date: date,
          project_id: g.projectId,
          folder_mapping_id: g.folderMappingId,
          title: g.title,
          generated_description: g.generatedDescription,
          employee_description: null,
          suggested_duration_minutes: g.suggestedDurationMinutes,
          source_event_ids: g.sourceEventIds,
          status: "draft",
        })
        .select("id")
        .single();
      if (inserted) keepIds.add(inserted.id);
    }
  }

  // Remove old browser app rows that the new website rows replace.
  if (supersededBrowserNames.size > 0) {
    for (const d of existing) {
      if (keepIds.has(d.id)) continue;
      const action = resolveSupersededBrowserDraft(d, supersededBrowserNames);
      if (action === "delete") {
        await supabase.from("employee_desktop_work_drafts").delete().eq("id", d.id);
      } else if (action === "zero-time") {
        keepIds.add(d.id);
        await supabase
          .from("employee_desktop_work_drafts")
          .update({ suggested_duration_minutes: 0, updated_at: new Date().toISOString() })
          .eq("id", d.id);
      }
    }
  }

  // Remove untouched drafts whose activity no longer exists (for example an
  // event rejected later). Accepted/edited/excluded rows stay as audit trail.
  const stale = existing.filter((d) => !keepIds.has(d.id) && d.status === "draft" && !d.employee_description);
  if (stale.length > 0) {
    await supabase.from("employee_desktop_work_drafts").delete().in("id", stale.map((d) => d.id));
  }
  // If an untouched generated draft now has no matching group, exclude it
  // instead of deleting employee-visible history when it was already edited.
  const staleTouched = existing.filter(
    (d) => !keepIds.has(d.id) && d.status === "draft" && !!d.employee_description
  );
  if (staleTouched.length > 0) {
    await supabase
      .from("employee_desktop_work_drafts")
      .update({ status: "excluded", updated_at: new Date().toISOString() })
      .in("id", staleTouched.map((d) => d.id));
  }
}

export async function markSyncState(
  deviceId: string,
  params: { pendingCount: number; status: "ok" | "error" | "offline"; lastEventUuid?: string | null; error?: string | null }
) {
  const supabase = createServiceRoleClientUnchecked();
  const now = new Date().toISOString();
  await supabase.from("desktop_agent_sync_state").upsert(
    {
      device_id: deviceId,
      last_synced_at: params.status === "ok" ? now : undefined,
      last_event_uuid: params.lastEventUuid ?? undefined,
      pending_event_count: Math.max(0, params.pendingCount),
      sync_status: params.status,
      last_error: params.error ? params.error.slice(0, 500) : null,
      updated_at: now,
    },
    { onConflict: "device_id" }
  );
}

export async function getDraftsForEmployee(employeeId: string, fromDate: string, toDate: string) {
  const supabase = createServiceRoleClientUnchecked();
  const { data } = await supabase
    .from("employee_desktop_work_drafts")
    .select("id, report_date, title, generated_description, employee_description, suggested_duration_minutes, status, folder_mapping_id, project_id, created_at, updated_at")
    .eq("employee_id", employeeId)
    .gte("report_date", fromDate)
    .lte("report_date", toDate)
    .order("report_date", { ascending: false })
    .order("created_at", { ascending: true });
  return data ?? [];
}

/** Public JSON shape (camelCase) for desktop APIs. */
export function mapDraftForApi(d: {
  id: string;
  report_date: string;
  title: string;
  generated_description: string;
  employee_description: string | null;
  suggested_duration_minutes: number;
  status: string;
  folder_mapping_id?: string | null;
  project_id?: string | null;
}) {
  return {
    id: d.id,
    reportDate: d.report_date,
    title: d.title,
    generatedDescription: d.generated_description,
    employeeDescription: d.employee_description ?? d.generated_description,
    suggestedDurationMinutes: d.suggested_duration_minutes,
    status: d.status,
    folderMappingId: d.folder_mapping_id ?? null,
    projectId: d.project_id ?? null,
  };
}

export async function getDraftForEmployeeById(employeeId: string, draftId: string) {
  const supabase = createServiceRoleClientUnchecked();
  const { data } = await supabase
    .from("employee_desktop_work_drafts")
    .select("id, report_date, title, generated_description, employee_description, suggested_duration_minutes, status, folder_mapping_id, project_id")
    .eq("id", draftId)
    .eq("employee_id", employeeId)
    .maybeSingle();
  return data ? mapDraftForApi(data) : null;
}

export async function updateDraftForEmployee(params: {
  draftId: string;
  employeeId: string;
  action: "save" | "accept" | "exclude" | "restore";
  description?: string | null;
}) {
  const supabase = createServiceRoleClientUnchecked();
  const { data: draft } = await supabase
    .from("employee_desktop_work_drafts")
    .select("id, employee_id, generated_description, employee_description, status")
    .eq("id", params.draftId)
    .maybeSingle();
  if (!draft) return { ok: false as const, error: "Draft not found." };
  if (draft.employee_id !== params.employeeId) return { ok: false as const, error: "Not your draft." };

  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  const clean = (params.description ?? "").trim().slice(0, 2000);
  if (params.action === "save") {
    patch.employee_description = clean || draft.generated_description;
    patch.status = clean && clean !== draft.generated_description ? "edited" : "accepted";
  } else if (params.action === "accept") {
    patch.employee_description = clean || draft.employee_description || draft.generated_description;
    patch.status = patch.employee_description !== draft.generated_description ? "edited" : "accepted";
  } else if (params.action === "exclude") {
    patch.status = "excluded";
  } else if (params.action === "restore") {
    patch.status = "draft";
    patch.employee_description = draft.generated_description;
  }

  const { error } = await supabase.from("employee_desktop_work_drafts").update(patch).eq("id", params.draftId);
  if (error) return { ok: false as const, error: error.message };
  return { ok: true as const };
}

export async function getDraftReportLines(employeeId: string, date: string): Promise<string[]> {
  const drafts = await getDraftsForEmployee(employeeId, date, date);
  return buildDesktopSummaryLines(drafts);
}

// ---------------------------------------------------------------------------
// Daily Work Report drafts (daily_work_logs)
// ---------------------------------------------------------------------------

export { TRACKER_LOG_PREFIX };

function trackerLogCategory(title: string, description: string): string {
  const text = `${title} ${description}`.toLowerCase();
  if (/\bads?\b|advert|campaign|google ads|meta ads|facebook ads|pinterest ads/.test(text)) return "Ads Work";
  if (/social|instagram|facebook|pinterest|twitter|linkedin|youtube/.test(text)) return "Social Media";
  if (/order/.test(text)) return "Order Management";
  if (/listing|etsy/.test(text)) return "Listing Update";
  if (/photo/.test(text)) return "Product Photography";
  if (/inventory|stock/.test(text)) return "Inventory Management";
  if (/ship|dispatch|courier|customs|invoice/.test(text)) return "Shipping & Customs";
  if (/mail|inbox|email/.test(text)) return "Mail & Inbox";
  if (/account|billing|payment/.test(text)) return "Accounts & Billing";
  return "Other Work";
}

/**
 * Turns today's Windows Work Tracker drafts into normal Day Work Report
 * draft rows (daily_work_logs), so the employee sees them directly in the
 * Daily Work Report form with Work Type, Description and Time Consumed
 * already filled. The existing report formula is not changed: these are
 * normal rows that feed the same totals and reports.
 *
 * - Time Consumed is synced from the draft's suggested minutes every time
 *   the page opens, so tracker sync updates the time in the report too.
 * - Excluded drafts are not shown; a tracker row the employee removed or
 *   that is now excluded is deleted only while it is still an unsubmitted
 *   draft. A submitted row is never touched.
 * - Errors are swallowed with a console log so the Attendance page never
 *   fails because of the tracker.
 */
export async function materializeDesktopDraftsForDate(
  employeeId: string,
  companyId: string,
  date: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { data: drafts, error: draftError } = await supabase
      .from("employee_desktop_work_drafts")
      .select("id, title, generated_description, employee_description, suggested_duration_minutes, status")
      .eq("employee_id", employeeId)
      .eq("report_date", date)
      .order("created_at", { ascending: true });
    if (draftError) return;
    const active = (drafts ?? []).filter((d) => d.status !== "excluded");

    const { data: dayRows, error: existingError } = await supabase
      .from("daily_work_logs")
      .select("id, description, submitted_at, category, time_spent_seconds, work_status")
      .eq("employee_id", employeeId)
      .eq("log_date", date);
    if (existingError) return;
    // Tracker rows are recognised by their generated title line (old rows
    // also carry the "[Work Tracker]" prefix). Manual rows are never touched.
    const existing = (dayRows ?? []).filter((r) => isTrackerRowDescription(r.description));
    const nowIso = new Date().toISOString();
    const usedIds = new Set<string>();

    // Browser names that have real per-website drafts today. An old browser
    // app row from before that split is replaced by those website rows.
    const supersededBrowserNames = new Set<string>();
    if (active.some((d) => d.title.startsWith("Website work — "))) {
      const { startMs, endMs } = istDayBounds(date);
      const { data: webEvents } = await supabase
        .from("desktop_activity_events")
        .select("application_name, executable_name, metadata")
        .eq("employee_id", employeeId)
        .eq("event_type", "app_active")
        .gte("event_at", new Date(startMs).toISOString())
        .lt("event_at", new Date(endMs).toISOString());
      for (const ev of webEvents ?? []) {
        const meta = (ev.metadata ?? {}) as Record<string, string | number | boolean>;
        if (!normalizeWebsiteDomain(meta.website_domain)) continue;
        if (ev.application_name) supersededBrowserNames.add(ev.application_name);
        if (ev.executable_name) supersededBrowserNames.add(ev.executable_name);
      }
    }

    for (const d of active) {
      const header = d.title.slice(0, 200);
      const body = trackerRowBody(d);
      // Clean row text (no internal prefix): the report shows Work Type,
      // Completed status, Time Consumed and this description, so the employee
      // only checks the rows and presses Submit report.
      const description = `${header}\n${body}`.slice(0, 4000);
      const category = trackerLogCategory(d.title, body);
      const minutes = Math.max(0, Math.min(24 * 60, Math.round(d.suggested_duration_minutes || 0)));
      const seconds = minutes * 60;
      const match = existing.find((r) => !usedIds.has(r.id) && trackerRowTitle(r.description) === header);

      if (match) {
        usedIds.add(match.id);
        const matchTitle = trackerRowTitle(match.description) ?? "";
        const titleLine = (match.description ?? "").split("\n")[0]?.trim() ?? "";
        const oldBody = (match.description ?? "").replace(titleLine, "").trim();
        if (match.submitted_at) {
          // A tracker row submitted earlier in the day is only a snapshot.
          // Keep its auto text and time in sync with the current draft so it
          // does not show old time next to the new website rows. A real
          // hand-written employee text is never replaced.
          if (oldBody && !isAutoDraftText(oldBody)) continue;
          const changed =
            (match.description ?? "") !== description ||
            (match.category ?? null) !== category ||
            (match.time_spent_seconds ?? 0) !== seconds;
          if (changed) {
            await supabase
              .from("daily_work_logs")
              .update({ description, category, work_status: "Completed", time_spent_seconds: seconds, updated_at: nowIso })
              .eq("id", match.id)
              .eq("employee_id", employeeId);
          }
          continue;
        }
        // A hand-written replacement keeps its text; if the row was edited
        // before, never clobber the employee's wording.
        if (oldBody && !isAutoDraftText(oldBody) && matchTitle === header) {
          await supabase
            .from("daily_work_logs")
            .update({ time_spent_seconds: seconds, work_status: "Completed", updated_at: nowIso })
            .eq("id", match.id)
            .eq("employee_id", employeeId)
            .is("submitted_at", null);
          continue;
        }
        await supabase
          .from("daily_work_logs")
          .update({ description, category, work_status: "Completed", time_spent_seconds: seconds, updated_at: nowIso })
          .eq("id", match.id)
          .eq("employee_id", employeeId)
          .is("submitted_at", null);
      } else {
        const { error } = await supabase.from("daily_work_logs").insert({
          employee_id: employeeId,
          company_id: companyId,
          log_date: date,
          category,
          description,
          work_status: "Completed",
          priority: "Medium",
          time_spent_seconds: seconds,
          updated_at: nowIso,
        });
        if (error) console.error("[desktop] tracker daily-log insert failed:", error.message);
      }
    }

    // Old browser app rows replaced by per-website rows. For an unsubmitted
    // row this was already removed below. A submitted auto row has no current
    // draft left to match, so remove it too and stop it from adding old time
    // beside the website rows. A hand-written note stays with zero time.
    const browserPrefix = "Application work — ";
    for (const r of existing) {
      if (usedIds.has(r.id) || !r.submitted_at) continue;
      const title = trackerRowTitle(r.description) ?? "";
      if (!title.startsWith(browserPrefix)) continue;
      const name = title.slice(browserPrefix.length).trim();
      if (!supersededBrowserNames.has(name)) continue;
      const desc = r.description ?? "";
      const nl = desc.indexOf("\n");
      const oldBody = nl >= 0 ? desc.slice(nl + 1).trim() : "";
      if (!oldBody || isAutoDraftText(oldBody)) {
        await supabase.from("daily_work_logs").delete().eq("id", r.id).eq("employee_id", employeeId);
      } else {
        await supabase
          .from("daily_work_logs")
          .update({ time_spent_seconds: 0, updated_at: nowIso })
          .eq("id", r.id)
          .eq("employee_id", employeeId);
      }
    }

    const stale = existing.filter((r) => !usedIds.has(r.id) && !r.submitted_at);
    for (const r of stale) {
      await supabase
        .from("daily_work_logs")
        .delete()
        .eq("id", r.id)
        .eq("employee_id", employeeId)
        .is("submitted_at", null);
    }
  } catch (error) {
    console.error("[desktop] materializeDesktopDraftsForDate failed:", error);
  }
}

/** Marks all unsubmitted tracker rows for this employee/date as submitted. */
export async function submitTrackerDailyLogs(employeeId: string, date: string): Promise<void> {
  const supabase = createServiceRoleClientUnchecked();
  const nowIso = new Date().toISOString();
  const { data: rows, error: readError } = await supabase
    .from("daily_work_logs")
    .select("id, description")
    .eq("employee_id", employeeId)
    .eq("log_date", date)
    .is("submitted_at", null);
  if (readError) {
    console.error("[desktop] submitTrackerDailyLogs read failed:", readError.message);
    return;
  }
  const ids = (rows ?? []).filter((r) => isTrackerRowDescription(r.description)).map((r) => r.id);
  if (ids.length === 0) return;
  const { error } = await supabase
    .from("daily_work_logs")
    .update({ work_status: "Completed", submitted_at: nowIso, updated_at: nowIso })
    .in("id", ids)
    .eq("employee_id", employeeId)
    .is("submitted_at", null);
  if (error) console.error("[desktop] submitTrackerDailyLogs failed:", error.message);
}



/**
 * Full-day totals for the Attendance page summary: each website once and each
 * folder once, even when the work was split into many short sessions.
 */
export async function getDailyWorkSummary(employeeId: string, date: string) {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { startMs, endMs } = istDayBounds(date);
    const [eventsRes, draftsRes] = await Promise.all([
      supabase
        .from("desktop_activity_events")
        .select("metadata")
        .eq("employee_id", employeeId)
        .eq("event_type", "app_active")
        .gte("event_at", new Date(startMs).toISOString())
        .lt("event_at", new Date(endMs).toISOString()),
      supabase
        .from("employee_desktop_work_drafts")
        .select("title, status, suggested_duration_minutes")
        .eq("employee_id", employeeId)
        .eq("report_date", date),
    ]);
    return summarizeDailyWork({
      events: (eventsRes.data ?? []).map((e) => ({
        metadata: (e.metadata ?? {}) as Record<string, string | number | boolean>,
      })),
      drafts: (draftsRes.data ?? []).map((d) => ({
        title: d.title,
        status: d.status,
        suggested_duration_minutes: d.suggested_duration_minutes,
      })),
    });
  } catch (error) {
    console.error("[desktop] getDailyWorkSummary failed:", error);
    return { websites: [], folders: [] };
  }
}

export function yesterdayIST(): string {
  return addDaysToDateStr(todayIST(), -1);
}
