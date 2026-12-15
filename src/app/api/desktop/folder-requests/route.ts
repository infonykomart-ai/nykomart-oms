// POST /api/desktop/folder-requests — employee adds a work folder from the
// desktop app. Safe work folders are auto-approved immediately.
import { NextResponse } from "next/server";
import { authenticateDevice } from "@/lib/desktop-tracker/auth";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";
import { autoApproveFolderRequest } from "@/lib/desktop-tracker/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = await authenticateDevice(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);
  if (auth.device.status !== "active") {
    return jsonError("Device is not active. Employee consent is required.", 403);
  }

  const parsed = await readJsonBody(request, 6_000);
  if (!parsed.ok) return parsed.response;
  const path = String(parsed.body.path ?? "").trim();
  if (!path) return jsonError("Folder path is required.", 400);

  try {
    const result = await autoApproveFolderRequest(auth.device, path);
    if (!result.ok) return jsonError(result.error, 400);
    return NextResponse.json({
      ok: true,
      path: result.path,
      displayName: result.displayName,
      status: result.status,
    });
  } catch (error) {
    console.error("[desktop] folder auto-approve failed", error);
    return jsonError("Could not auto-approve this folder.", 500);
  }
}
