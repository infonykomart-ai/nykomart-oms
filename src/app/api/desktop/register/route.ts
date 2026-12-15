// POST /api/desktop/register
// Employee signs in with OMS credentials and registers this computer.
// The device credential is returned ONCE; only its SHA-256 hash is stored.
import { NextResponse } from "next/server";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { generateDeviceToken, hashDeviceToken } from "@/lib/desktop-tracker/security";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const parsed = await readJsonBody(request, 8_000);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;

  const email = String(body.email ?? "").trim();
  const password = String(body.password ?? "");
  const deviceName = String(body.deviceName ?? "").trim().slice(0, 120) || "Windows PC";
  const deviceType = body.deviceType === "personal" ? "personal" : "office";
  const osVersion = String(body.osVersion ?? "").trim().slice(0, 160) || null;
  const appVersion = String(body.appVersion ?? "").trim().slice(0, 40) || null;

  if (!email || !password) return jsonError("Email and password are required.", 400);

  const authClient = createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );
  const { data: signIn, error: signInError } = await authClient.auth.signInWithPassword({ email, password });
  if (signInError || !signIn.user) return jsonError("Invalid email or password.", 401);

  const supabase = createServiceRoleClientUnchecked();
  const { data: employee } = await supabase
    .from("employees")
    .select("id, name, company_id, active")
    .eq("auth_user_id", signIn.user.id)
    .maybeSingle();

  if (!employee || employee.active === false) {
    return jsonError("No active employee record for this account.", 403);
  }

  const token = generateDeviceToken();
  const { data: device, error: insertError } = await supabase
    .from("desktop_devices")
    .insert({
      employee_id: employee.id,
      company_id: employee.company_id,
      device_name: deviceName,
      device_type: deviceType,
      os_version: osVersion,
      app_version: appVersion,
      credential_hash: hashDeviceToken(token),
      status: "pending",
      tracking_state: "stopped",
    })
    .select("id, device_name, device_type, status")
    .single();

  if (insertError || !device) {
    return jsonError("Could not register this device.", 500);
  }

  await supabase.from("desktop_agent_sync_state").upsert(
    { device_id: device.id, sync_status: "never", pending_event_count: 0 },
    { onConflict: "device_id" }
  );

  return NextResponse.json({
    ok: true,
    deviceId: device.id,
    deviceToken: token,
    deviceName: device.device_name,
    deviceType: device.device_type,
    status: device.status,
    employee: { id: employee.id, name: employee.name, companyId: employee.company_id },
    consentRequired: true,
  });
}
