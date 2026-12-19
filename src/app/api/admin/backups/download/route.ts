// Download one stored backup file from Google Drive (2026-12-19, replaces R2) —
// GET /api/admin/backups/download?key=<drive file id>
//
// Restore is download-only by design: this endpoint and the admin page are the
// ONLY way data leaves Google Drive. Nothing here (or anywhere else in the app)
// writes a backup back into the database, so a bad or tampered backup can never
// overwrite live records.
//
// Access: the same `data_export_admin` capability the whole-business Backup
// Export already requires (Admin/MD). Checked server-side here — the page's
// hidden button is never the gate.
import { NextResponse } from "next/server";
import { getAuthedEmployee, UnauthorizedError } from "@/lib/auth/require-capability";
import {
  driveDownloadFile,
  driveGetFileMeta,
  googleDriveConfigFromEnv,
} from "@/lib/backup/gdrive";

export const maxDuration = 60;

function contentTypeFor(name: string, fallback: string): string {
  if (fallback && fallback !== "application/octet-stream") return fallback;
  if (name.endsWith(".pdf")) return "application/pdf";
  if (name.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (name.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

export async function GET(request: Request) {
  let employee;
  try {
    employee = await getAuthedEmployee();
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      return NextResponse.json({ ok: false, error: "Sign in first." }, { status: 401 });
    }
    throw err;
  }
  if (!employee.capabilities.includes("data_export_admin")) {
    return NextResponse.json({ ok: false, error: "Not authorized to download backups." }, { status: 403 });
  }

  const config = googleDriveConfigFromEnv();
  if (!config) {
    return NextResponse.json({ ok: false, error: "Google Drive backup is not configured." }, { status: 503 });
  }

  const key = new URL(request.url).searchParams.get("key") ?? "";
  // Google Drive file ids are URL-safe base64-ish tokens (no slashes/dots).
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(key)) {
    return NextResponse.json({ ok: false, error: "Invalid backup file id." }, { status: 400 });
  }

  try {
    const meta = await driveGetFileMeta(config, key);
    const buffer = await driveDownloadFile(config, key);
    const filename = meta.name || "backup";
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": contentTypeFor(filename, meta.mimeType),
        "Content-Disposition": `attachment; filename="${filename.replace(/[^\w.-]+/g, "_")}"`,
        "Content-Length": String(buffer.byteLength),
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Could not download that backup." },
      { status: 502 }
    );
  }
}
