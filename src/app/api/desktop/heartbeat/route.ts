// POST /api/desktop/heartbeat — device health + tracking state.
import { NextResponse } from "next/server";
import { authenticateDevice } from "@/lib/desktop-tracker/auth";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";
import { recordHeartbeat } from "@/lib/desktop-tracker/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = await authenticateDevice(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);

  const parsed = await readJsonBody(request, 8_000);
  if (!parsed.ok) return parsed.response;

  try {
    const supabase = (await import("@/lib/supabase/server")).createServiceRoleClientUnchecked();
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof parsed.body.appVersion === "string" && parsed.body.appVersion.trim()) {
      patch.app_version = parsed.body.appVersion.trim().slice(0, 40);
    }
    if (typeof parsed.body.trackingState === "string" && parsed.body.trackingState !== "revoked") {
      patch.tracking_state = ["active", "paused", "stopped"].includes(parsed.body.trackingState)
        ? parsed.body.trackingState
        : auth.device.trackingState;
    }
    if (Object.keys(patch).length > 1) {
      await supabase.from("desktop_devices").update(patch).eq("id", auth.device.deviceId);
    }
    const serverTime = await recordHeartbeat(auth.device);
    if (typeof parsed.body.pendingEventCount === "number") {
      await supabase
        .from("desktop_agent_sync_state")
        .update({ pending_event_count: Math.max(0, Math.round(parsed.body.pendingEventCount)) })
        .eq("device_id", auth.device.deviceId);
    }
    return NextResponse.json({ ok: true, serverTime, status: auth.device.status });
  } catch (error) {
    console.error("[desktop] heartbeat failed", error);
    return jsonError("Could not record heartbeat.", 500);
  }
}
