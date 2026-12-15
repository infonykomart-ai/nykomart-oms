// POST /api/desktop/revoke
// A device owner (valid device credential) can revoke their own device; an
// authorized OMS administrator can revoke any device in their companies.
import { NextResponse } from "next/server";
import { createServiceRoleClient, createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { getAuthedEmployee } from "@/lib/auth/require-capability";
import { authenticateDevice, hasTrackerAdminCapability } from "@/lib/desktop-tracker/auth";
import { bearerToken } from "@/lib/desktop-tracker/security";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";
import { logAudit } from "@/lib/audit/log-audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const parsed = await readJsonBody(request, 4_000);
  if (!parsed.ok) return parsed.response;

  const supabase = createServiceRoleClientUnchecked();
  let targetDeviceId: string | null = null;
  let actorEmployeeId: string | null = null;
  let actorName = "Device owner";
  let actorCompanyId: string | null = null;
  let allowed = false;

  if (bearerToken(request)) {
    const deviceAuth = await authenticateDevice(request);
    if (!deviceAuth.ok) return jsonError(deviceAuth.error, deviceAuth.status);
    const requested = String(parsed.body.deviceId ?? "").trim();
    if (requested && requested !== deviceAuth.device.deviceId) {
      return jsonError("A device can only revoke itself.", 403);
    }
    targetDeviceId = deviceAuth.device.deviceId;
    actorEmployeeId = deviceAuth.device.employeeId;
    actorName = deviceAuth.device.employeeName;
    actorCompanyId = deviceAuth.device.companyId;
    allowed = true;
  } else {
    try {
      const admin = await getAuthedEmployee();
      if (!hasTrackerAdminCapability(admin)) return jsonError("Not authorized to revoke devices.", 403);
      const requested = String(parsed.body.deviceId ?? "").trim();
      if (!requested) return jsonError("deviceId is required.", 400);
      const { data: device } = await supabase
        .from("desktop_devices")
        .select("id, company_id, employee_id")
        .eq("id", requested)
        .maybeSingle();
      if (!device) return jsonError("Device not found.", 404);
      if (!admin.companyIds.includes(device.company_id)) return jsonError("Device is outside your company scope.", 403);
      targetDeviceId = device.id;
      actorEmployeeId = admin.id;
      actorName = admin.name;
      actorCompanyId = device.company_id;
      allowed = true;
    } catch {
      return jsonError("Sign in or send a device credential.", 401);
    }
  }

  if (!allowed || !targetDeviceId) return jsonError("Not authorized.", 403);

  const now = new Date().toISOString();
  const { data: device, error } = await supabase
    .from("desktop_devices")
    .update({
      status: "revoked",
      tracking_state: "stopped",
      revoked_at: now,
      revoked_by_employee_id: actorEmployeeId,
      updated_at: now,
    })
    .eq("id", targetDeviceId)
    .select("id, employee_id, company_id, device_name")
    .single();
  if (error || !device) return jsonError("Could not revoke device.", 500);

  await supabase
    .from("desktop_work_intervals")
    .update({ end_at: now })
    .eq("device_id", device.id)
    .is("end_at", null);

  await supabase.from("desktop_tracking_consents").insert({
    employee_id: device.employee_id,
    device_id: device.id,
    consent_version: "2026-12-15",
    consent_status: "revoked",
    revoked_at: now,
  });

  if (actorEmployeeId) {
    await logAudit(createServiceRoleClient(), {
      companyId: actorCompanyId,
      employeeId: actorEmployeeId,
      employeeName: actorName,
      action: "desktop_device.revoked",
      entityType: "desktop_device",
      entityId: device.id,
      entityLabel: device.device_name,
      changes: { status: { from: "active", to: "revoked" } },
    });
  }

  return NextResponse.json({ ok: true, deviceId: device.id, status: "revoked" });
}
