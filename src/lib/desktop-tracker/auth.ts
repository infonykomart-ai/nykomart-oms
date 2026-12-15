// Device authentication for /api/desktop/* routes.
// The desktop agent sends "Authorization: Bearer <device token>". Only the
// SHA-256 hash is stored in desktop_devices.credential_hash.
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { getAuthedEmployee, type AuthedEmployee } from "@/lib/auth/require-capability";
import { bearerToken, hashDeviceToken } from "./security";
import type { AuthenticatedDevice } from "./types";

export type DeviceAuthResult =
  | { ok: true; device: AuthenticatedDevice }
  | { ok: false; status: number; error: string };

export async function authenticateDevice(request: Request): Promise<DeviceAuthResult> {
  const token = bearerToken(request);
  if (!token) return { ok: false, status: 401, error: "Device credential required." };

  const supabase = createServiceRoleClientUnchecked();
  const { data: device, error } = await supabase
    .from("desktop_devices")
    .select("id, employee_id, company_id, device_name, device_type, status, tracking_state, last_heartbeat_at")
    .eq("credential_hash", hashDeviceToken(token))
    .maybeSingle();

  if (error) return { ok: false, status: 500, error: "Could not verify device." };
  if (!device) return { ok: false, status: 401, error: "Unknown device." };
  if (device.status === "revoked") return { ok: false, status: 403, error: "This device is revoked." };

  const { data: employee } = await supabase
    .from("employees")
    .select("id, name, active")
    .eq("id", device.employee_id)
    .maybeSingle();
  if (!employee || employee.active === false) {
    return { ok: false, status: 403, error: "Employee is not active." };
  }

  return {
    ok: true,
    device: {
      deviceId: device.id,
      employeeId: device.employee_id,
      companyId: device.company_id,
      deviceName: device.device_name,
      deviceType: device.device_type,
      status: device.status,
      trackingState: device.tracking_state,
      employeeName: employee.name,
      lastHeartbeatAt: device.last_heartbeat_at,
    },
  };
}

/**
 * Desktop routes that read the employee's own data accept either a device
 * credential or an OMS login session. Employee identity is always resolved
 * server-side, never taken from the request body.
 */
export async function authenticateEmployee(
  request: Request
): Promise<{ ok: true; employeeId: string; companyId: string } | { ok: false; status: number; error: string }> {
  if (bearerToken(request)) {
    const auth = await authenticateDevice(request);
    if (!auth.ok) return auth;
    return { ok: true, employeeId: auth.device.employeeId, companyId: auth.device.companyId };
  }
  try {
    const employee: AuthedEmployee = await getAuthedEmployee();
    return { ok: true, employeeId: employee.id, companyId: employee.currentCompanyId };
  } catch {
    return { ok: false, status: 401, error: "Sign in or send a device credential." };
  }
}

export function hasTrackerAdminCapability(employee: AuthedEmployee): boolean {
  return (
    employee.capabilities.includes("attendance_admin") ||
    employee.capabilities.includes("employee_admin") ||
    employee.capabilities.includes("manage_employees")
  );
}
