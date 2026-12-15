// POST /api/desktop/pause — employee pauses/resumes/stops tracking.
import { NextResponse } from "next/server";
import { authenticateDevice } from "@/lib/desktop-tracker/auth";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";
import { getTrackerSettings, recordPauseState } from "@/lib/desktop-tracker/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = await authenticateDevice(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);
  if (auth.device.status !== "active") return jsonError("Device is not active. Record consent first.", 403);

  const parsed = await readJsonBody(request, 4_000);
  if (!parsed.ok) return parsed.response;
  const state = String(parsed.body.state ?? "");
  if (!["active", "paused", "stopped"].includes(state)) {
    return jsonError("state must be active, paused or stopped.", 400);
  }
  if (state === "paused") {
    const settings = await getTrackerSettings(auth.device.companyId);
    if (!settings.pause_allowed) return jsonError("Pause is disabled by company policy.", 403);
  }
  try {
    await recordPauseState(auth.device, state as "active" | "paused" | "stopped");
    return NextResponse.json({ ok: true, trackingState: state });
  } catch (error) {
    console.error("[desktop] pause failed", error);
    return jsonError("Could not save tracking state.", 500);
  }
}
