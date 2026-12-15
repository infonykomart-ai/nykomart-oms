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
  if (signInError || !signIn.user) {
    // Log the real reason (wrong password, unconfirmed email, rate limit...)
    // but never echo it to the client: that body text can leak whether the
    // account exists. The client only ever sees "Invalid email or password."
    console.error("[desktop] register sign-in failed", {
      email,
      message: signInError?.message ?? "no user returned",
      code: signInError?.code ?? null,
      status: signInError?.status ?? null,
    });
    return jsonError("Invalid email or password.", 401);
  }

  const supabase = createServiceRoleClientUnchecked();
  const { data: employee, error: employeeError } = await supabase
    .from("employees")
    .select("id, name, company_id, active")
    .eq("auth_user_id", signIn.user.id)
    .maybeSingle();

  if (employeeError) {
    console.error("[desktop] register employee lookup failed", {
      authUserId: signIn.user.id,
      message: employeeError.message,
      code: employeeError.code ?? null,
      details: employeeError.details ?? null,
      hint: employeeError.hint ?? null,
    });
    return jsonError("Could not register this device.", 500);
  }

  if (!employee || employee.active === false) {
    // No DB error. The login is valid but no active employee record is
    // linked to it, so say that in the log instead of hiding it.
    console.error("[desktop] register no active employee", {
      authUserId: signIn.user.id,
      email,
      employeeFound: Boolean(employee),
      employeeActive: employee ? employee.active : null,
    });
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
    // This is the "Could not register this device." the app shows. Log the
    // real Supabase error so the cause (missing table, foreign key, check
    // constraint, ...) is visible in Vercel logs. Never log the token.
    console.error("[desktop] register device insert failed", {
      employeeId: employee.id,
      companyId: employee.company_id,
      deviceType,
      message: insertError?.message ?? "no device returned",
      code: insertError?.code ?? null,
      details: insertError?.details ?? null,
      hint: insertError?.hint ?? null,
    });
    return jsonError("Could not register this device." + (insertError?.code ? ` (${insertError.code})` : ""), 500);
  }

  const { error: syncStateError } = await supabase.from("desktop_agent_sync_state").upsert(
    { device_id: device.id, sync_status: "never", pending_event_count: 0 },
    { onConflict: "device_id" }
  );
  if (syncStateError) {
    // Device row exists, so registration still succeeds. Log it so a missing
    // sync-state table shows up instead of failing silently forever.
    console.error("[desktop] register sync-state upsert failed", {
      deviceId: device.id,
      message: syncStateError.message,
      code: syncStateError.code ?? null,
      details: syncStateError.details ?? null,
      hint: syncStateError.hint ?? null,
    });
  }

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
