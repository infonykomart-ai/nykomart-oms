// Weekly full data snapshot + storage mirror -> Google Drive (2026-12-19).
//
//   GET /api/cron/backup-snapshot
//   Authorization: Bearer $CRON_SECRET
//
// Writes into the configured Google Drive folder:
//   backups/<runId>/snapshot-<runId>.xlsx    every table, every row
//   backups/<runId>/snapshot-<runId>.pdf     readable report + core records
//   backups/<runId>/manifest.json            receipt: counts + SHA-256 hashes
//   storage/<bucket>/<path>                  every Supabase Storage photo/file
//   storage-index.json                       incremental sync receipt
//
// SCHEDULING: deliberately NOT in vercel.json — this project's Hobby plan is
// already at its hard cap of two cron entries (see the note at the top of
// api/cron/poll-fedex-tracking/route.ts; exceeding the cap silently blocks
// every future deployment). The committed schedule is
// .github/workflows/weekly-backup.yml (Sundays, 02:00 IST), which simply calls
// this route with the same bearer token the other cron routes use.
//
// `?dry=1` collects and reports what WOULD be backed up (table/row counts)
// without touching Google Drive — the way to prove discovery + database access
// work before the first real upload.
//
// The same code path is also run manually from Admin -> Backup Export
// (see src/app/dashboard/admin/backup), so a missed week is one button away.
import { NextRequest, NextResponse } from "next/server";
import { isCronAuthorized } from "@/lib/auth/cron-auth";
import { collectSnapshot } from "@/lib/backup/snapshot";
import { runSnapshotBackup } from "@/lib/backup/run";
import { googleDriveConfigFromEnv, missingGoogleDriveEnvVars } from "@/lib/backup/gdrive";
import { syncStorageToGoogleDrive } from "@/lib/backup/storage-sync";

export const maxDuration = 300;

async function run(req: NextRequest) {
  if (!isCronAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (req.nextUrl.searchParams.get("dry") === "1") {
    try {
      const snapshot = await collectSnapshot();
      return NextResponse.json({
        ok: true,
        dry: true,
        tables: snapshot.tables.length,
        rows: snapshot.totalRows,
        skipped: snapshot.skipped,
        perTable: snapshot.tables.map((t) => ({ table: t.name, rows: t.rows.length, truncated: t.truncated })),
      });
    } catch (err) {
      return NextResponse.json(
        { ok: false, stage: "snapshot", error: err instanceof Error ? err.message : String(err) },
        { status: 500 }
      );
    }
  }

  // Batched storage-only continuation: the weekly workflow (or a manual
  // retry) calls ?storage=1 until storage.done is true. Each call handles a
  // bounded batch so the first full upload never times out one request.
  if (req.nextUrl.searchParams.get("storage") === "1") {
    const config = googleDriveConfigFromEnv();
    if (!config) {
      return NextResponse.json(
        {
          ok: false,
          stage: "config",
          error: `Google Drive backup is not configured. Add ${missingGoogleDriveEnvVars().join(", ")} in Settings -> Environment.`,
        },
        { status: 500 }
      );
    }
    try {
      const storage = await syncStorageToGoogleDrive(config);
      return NextResponse.json({ ok: !storage.error, storage });
    } catch (err) {
      return NextResponse.json(
        { ok: false, stage: "storage", error: err instanceof Error ? err.message : String(err) },
        { status: 500 }
      );
    }
  }

  const result = await runSnapshotBackup({ trigger: "cron" });
  if (!result.ok) {
    return NextResponse.json(result, { status: 500 });
  }
  return NextResponse.json({
    ok: true,
    runId: result.runId,
    manifestKey: result.manifestKey,
    tables: result.manifest.tables.length,
    rows: result.manifest.totalRows,
    skipped: result.manifest.skipped.length,
    storage: result.manifest.storage ?? null,
    durationMs: result.manifest.durationMs,
  });
}

export async function GET(req: NextRequest) {
  return run(req);
}

// Some schedulers (and GitHub's `curl -X POST` habit) use POST; identical
// behavior either way — this route only ever READS the database and WRITES
// new, uniquely-named objects, so it is safely repeatable.
export async function POST(req: NextRequest) {
  return run(req);
}
