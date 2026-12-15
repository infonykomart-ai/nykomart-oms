// POST /api/desktop/consent — records explicit employee consent for this device.
import { NextResponse } from "next/server";
import { authenticateDevice } from "@/lib/desktop-tracker/auth";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";
import { recordConsent } from "@/lib/desktop-tracker/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = await authenticateDevice(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);

  const parsed = await readJsonBody(request, 4_000);
  if (!parsed.ok) return parsed.response;
  const version = String(parsed.body.consentVersion ?? "2026-12-15").trim();

  try {
    await recordConsent(auth.device, version);
    return NextResponse.json({ ok: true, consentVersion: version, status: "active" });
  } catch (error) {
    console.error("[desktop] consent failed", error);
    return jsonError("Could not record consent.", 500);
  }
}
