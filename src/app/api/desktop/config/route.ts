// GET /api/desktop/config — approved folders, applications, policy, consent.
import { NextResponse } from "next/server";
import { authenticateDevice } from "@/lib/desktop-tracker/auth";
import { jsonError } from "@/lib/desktop-tracker/http";
import { getConfigForDevice } from "@/lib/desktop-tracker/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticateDevice(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);
  try {
    const config = await getConfigForDevice(auth.device);
    return NextResponse.json({ ok: true, ...config });
  } catch (error) {
    console.error("[desktop] config failed", error);
    return jsonError("Could not load configuration.", 500);
  }
}
