// POST /api/desktop/applications — the desktop agent reports applications
// installed on this PC. All of them are auto-approved for the company.
import { NextResponse } from "next/server";
import { authenticateDevice } from "@/lib/desktop-tracker/auth";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";
import { autoApproveInstalledApplications } from "@/lib/desktop-tracker/service";
import { MAX_INSTALLED_APPLICATIONS } from "@/lib/desktop-tracker/installed-apps";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = await authenticateDevice(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);
  if (auth.device.status !== "active") {
    return jsonError("Device is not active. Employee consent is required.", 403);
  }

  const parsed = await readJsonBody(request, 140_000);
  if (!parsed.ok) return parsed.response;
  const applications = Array.isArray(parsed.body.applications) ? parsed.body.applications : [];
  if (applications.length > MAX_INSTALLED_APPLICATIONS * 2) {
    return jsonError(`Too many applications. Maximum is ${MAX_INSTALLED_APPLICATIONS}.`, 413);
  }

  try {
    const result = await autoApproveInstalledApplications(auth.device, applications);
    return NextResponse.json({
      ok: true,
      approvedCount: result.approvedCount,
      addedCount: result.addedCount,
      reactivatedCount: result.reactivatedCount,
    });
  } catch (error) {
    console.error("[desktop] applications auto-approve failed", error);
    return jsonError("Could not auto-approve installed applications.", 500);
  }
}
