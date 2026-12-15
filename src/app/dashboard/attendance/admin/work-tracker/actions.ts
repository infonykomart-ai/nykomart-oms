"use server";

// Admin actions for the Windows Work Tracker management screen.
// Every action re-checks attendance_admin and the admin's company scope.
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClient, createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { logAudit } from "@/lib/audit/log-audit";
import { validateApprovedFolderPath, normalizeWindowsPath } from "@/lib/desktop-tracker/validation";

async function adminContext() {
  const admin = await requireCapability("attendance_admin");
  const supabase = createServiceRoleClientUnchecked();
  return { admin, supabase };
}

async function employeeInScope(employeeId: string, companyIds: string[]) {
  const { supabase } = await adminContext();
  const { data } = await supabase
    .from("employees")
    .select("id, name, company_id")
    .eq("id", employeeId)
    .maybeSingle();
  if (!data || !companyIds.includes(data.company_id)) return null;
  return data as { id: string; name: string; company_id: string };
}

export async function assignApprovedFolder(formData: FormData): Promise<void> {
  const { admin, supabase } = await adminContext();
  const employeeId = String(formData.get("employeeId") ?? "").trim();
  const displayName = String(formData.get("folderDisplayName") ?? "").trim().slice(0, 120);
  const rawPath = String(formData.get("approvedPath") ?? "");
  const deviceId = String(formData.get("deviceId") ?? "").trim() || null;
  const projectRef = String(formData.get("projectId") ?? "").trim() || null;

  if (!employeeId || !displayName) return;
  const employee = await employeeInScope(employeeId, admin.companyIds);
  if (!employee) return;
  const pathCheck = validateApprovedFolderPath(rawPath);
  if (!pathCheck.ok) return;

  if (deviceId) {
    const { data: dev } = await supabase
      .from("desktop_devices")
      .select("id, employee_id, company_id")
      .eq("id", deviceId)
      .maybeSingle();
    if (!dev || dev.employee_id !== employeeId || dev.company_id !== employee.company_id) return;
  }

  const { data: existing } = await supabase
    .from("desktop_folder_mappings")
    .select("id, approval_status")
    .eq("employee_id", employeeId)
    .ilike("approved_path", pathCheck.path)
    .maybeSingle();

  if (existing) {
    const { error } = await supabase
      .from("desktop_folder_mappings")
      .update({
        folder_display_name: displayName,
        approved_path: pathCheck.path,
        device_id: deviceId,
        project_id: projectRef,
        approval_status: "approved",
        approved_by: admin.id,
        assigned_by: admin.id,
        updated_at: new Date().toISOString(),
      })
      .eq("id", existing.id);
    if (error) return;
  } else {
    const { error } = await supabase.from("desktop_folder_mappings").insert({
      company_id: employee.company_id,
      employee_id: employeeId,
      device_id: deviceId,
      folder_display_name: displayName,
      approved_path: pathCheck.path,
      project_id: projectRef,
      approval_status: "approved",
      assigned_by: admin.id,
      approved_by: admin.id,
    });
    if (error) return;
  }

  await logAudit(createServiceRoleClient(), {
    companyId: employee.company_id,
    employeeId: admin.id,
    employeeName: admin.name,
    action: "desktop_folder.assigned",
    entityType: "desktop_folder_mapping",
    entityLabel: displayName,
    changes: { employeeId, path: pathCheck.path, deviceId },
  });
  revalidatePath("/dashboard/attendance/admin/work-tracker");
}

export async function removeFolderMapping(formData: FormData): Promise<void> {
  const { admin, supabase } = await adminContext();
  const id = String(formData.get("mappingId") ?? "").trim();
  if (!id) return;
  const { data: mapping } = await supabase
    .from("desktop_folder_mappings")
    .select("id, employee_id, company_id, folder_display_name, approval_status")
    .eq("id", id)
    .maybeSingle();
  if (!mapping || !admin.companyIds.includes(mapping.company_id)) return;

  await supabase
    .from("desktop_folder_mappings")
    .update({ approval_status: "removed", updated_at: new Date().toISOString() })
    .eq("id", id);

  await logAudit(createServiceRoleClient(), {
    companyId: mapping.company_id,
    employeeId: admin.id,
    employeeName: admin.name,
    action: "desktop_folder.removed",
    entityType: "desktop_folder_mapping",
    entityId: id,
    entityLabel: mapping.folder_display_name,
  });
  revalidatePath("/dashboard/attendance/admin/work-tracker");
}

export async function reviewFolderRequest(formData: FormData): Promise<void> {
  const { admin, supabase } = await adminContext();
  const requestId = String(formData.get("requestId") ?? "").trim();
  const decision = String(formData.get("decision") ?? "");
  const note = String(formData.get("reviewNote") ?? "").trim().slice(0, 500) || null;
  if (!requestId || (decision !== "approved" && decision !== "rejected")) return;

  const { data: req } = await supabase
    .from("desktop_folder_requests")
    .select("id, company_id, employee_id, device_id, requested_path, reason, status")
    .eq("id", requestId)
    .maybeSingle();
  if (!req || !admin.companyIds.includes(req.company_id) || req.status !== "pending") return;

  const pathCheck = validateApprovedFolderPath(req.requested_path);
  if (decision === "approved" && !pathCheck.ok) return;

  const now = new Date().toISOString();
  await supabase
    .from("desktop_folder_requests")
    .update({ status: decision, reviewed_by: admin.id, reviewed_at: now, review_note: note })
    .eq("id", requestId);

  if (decision === "approved" && pathCheck.ok) {
    const displayName =
      normalizeWindowsPath(pathCheck.path).split("\\").filter(Boolean).pop()?.slice(0, 120) || "Approved Folder";
    const { data: existing } = await supabase
      .from("desktop_folder_mappings")
      .select("id")
      .eq("employee_id", req.employee_id)
      .ilike("approved_path", pathCheck.path)
      .maybeSingle();
    if (existing) {
      await supabase
        .from("desktop_folder_mappings")
        .update({
          approval_status: "approved",
          folder_display_name: displayName,
          device_id: req.device_id,
          approved_by: admin.id,
          updated_at: now,
        })
        .eq("id", existing.id);
    } else {
      await supabase.from("desktop_folder_mappings").insert({
        company_id: req.company_id,
        employee_id: req.employee_id,
        device_id: req.device_id,
        folder_display_name: displayName,
        approved_path: pathCheck.path,
        approval_status: "approved",
        assigned_by: admin.id,
        approved_by: admin.id,
      });
    }
  }

  await logAudit(createServiceRoleClient(), {
    companyId: req.company_id,
    employeeId: admin.id,
    employeeName: admin.name,
    action: `desktop_folder_request.${decision}`,
    entityType: "desktop_folder_request",
    entityId: req.id,
    entityLabel: req.requested_path,
    changes: { requestedPath: req.requested_path, note },
  });
  revalidatePath("/dashboard/attendance/admin/work-tracker");
}

export async function addApprovedApplication(formData: FormData): Promise<void> {
  const { admin, supabase } = await adminContext();
  const companyId = String(formData.get("companyId") ?? "").trim();
  const appName = String(formData.get("applicationName") ?? "").trim().slice(0, 120);
  let exe = String(formData.get("executableName") ?? "").trim().toLowerCase().slice(0, 160);
  if (!admin.companyIds.includes(companyId) || !appName || !exe) return;
  if (!exe.endsWith(".exe")) exe = `${exe}.exe`;
  if (!/^[a-z0-9._ -]+\.exe$/.test(exe)) return;

  const { data: existing } = await supabase
    .from("desktop_approved_applications")
    .select("id")
    .eq("company_id", companyId)
    .ilike("executable_name", exe)
    .maybeSingle();
  const now = new Date().toISOString();
  if (existing) {
    await supabase
      .from("desktop_approved_applications")
      .update({ application_name: appName, active: true, updated_at: now })
      .eq("id", existing.id);
  } else {
    const { error } = await supabase.from("desktop_approved_applications").insert({
      company_id: companyId,
      application_name: appName,
      executable_name: exe,
      active: true,
      created_by: admin.id,
    });
    if (error) return;
  }

  await logAudit(createServiceRoleClient(), {
    companyId,
    employeeId: admin.id,
    employeeName: admin.name,
    action: "desktop_application.approved",
    entityType: "desktop_approved_application",
    entityLabel: `${appName} (${exe})`,
  });
  revalidatePath("/dashboard/attendance/admin/work-tracker");
}

export async function removeApprovedApplication(formData: FormData): Promise<void> {
  const { admin, supabase } = await adminContext();
  const id = String(formData.get("applicationId") ?? "").trim();
  if (!id) return;
  const { data: app } = await supabase
    .from("desktop_approved_applications")
    .select("id, company_id, application_name, executable_name")
    .eq("id", id)
    .maybeSingle();
  if (!app || !admin.companyIds.includes(app.company_id)) return;
  await supabase
    .from("desktop_approved_applications")
    .update({ active: false, updated_at: new Date().toISOString() })
    .eq("id", id);
  await logAudit(createServiceRoleClient(), {
    companyId: app.company_id,
    employeeId: admin.id,
    employeeName: admin.name,
    action: "desktop_application.removed",
    entityType: "desktop_approved_application",
    entityId: id,
    entityLabel: app.application_name,
  });
  revalidatePath("/dashboard/attendance/admin/work-tracker");
}

export async function revokeDesktopDevice(formData: FormData): Promise<void> {
  const { admin, supabase } = await adminContext();
  const deviceId = String(formData.get("deviceId") ?? "").trim();
  if (!deviceId) return;
  const { data: device } = await supabase
    .from("desktop_devices")
    .select("id, company_id, employee_id, device_name, status")
    .eq("id", deviceId)
    .maybeSingle();
  if (!device || !admin.companyIds.includes(device.company_id)) return;

  const now = new Date().toISOString();
  await supabase
    .from("desktop_devices")
    .update({
      status: "revoked",
      tracking_state: "stopped",
      revoked_at: now,
      revoked_by_employee_id: admin.id,
      updated_at: now,
    })
    .eq("id", deviceId);
  await supabase
    .from("desktop_work_intervals")
    .update({ end_at: now })
    .eq("device_id", deviceId)
    .is("end_at", null);
  await supabase.from("desktop_tracking_consents").insert({
    employee_id: device.employee_id,
    device_id: deviceId,
    consent_version: "2026-12-15",
    consent_status: "revoked",
    revoked_at: now,
  });
  await logAudit(createServiceRoleClient(), {
    companyId: device.company_id,
    employeeId: admin.id,
    employeeName: admin.name,
    action: "desktop_device.revoked",
    entityType: "desktop_device",
    entityId: device.id,
    entityLabel: device.device_name,
    changes: { status: { from: device.status, to: "revoked" } },
  });
  revalidatePath("/dashboard/attendance/admin/work-tracker");
}

export async function saveTrackerSettings(formData: FormData): Promise<void> {
  const { admin, supabase } = await adminContext();
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!admin.companyIds.includes(companyId)) return;

  const num = (key: string, min: number, max: number, fallback: number) => {
    const n = Number(formData.get(key));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  const settings = {
    company_id: companyId,
    idle_threshold_seconds: num("idleThresholdSeconds", 30, 3600, 300),
    heartbeat_seconds: num("heartbeatSeconds", 15, 600, 60),
    foreground_check_seconds: num("foregroundCheckSeconds", 5, 120, 15),
    sync_interval_seconds: num("syncIntervalSeconds", 15, 900, 60),
    pause_allowed: formData.get("pauseAllowed") === "on",
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from("desktop_tracker_settings").upsert(settings, { onConflict: "company_id" });
  if (error) return;
  await logAudit(createServiceRoleClient(), {
    companyId,
    employeeId: admin.id,
    employeeName: admin.name,
    action: "desktop_tracker.settings_updated",
    entityType: "desktop_tracker_settings",
    entityLabel: companyId,
    changes: settings,
  });
  revalidatePath("/dashboard/attendance/admin/work-tracker");
}
