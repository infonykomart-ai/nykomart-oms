// One weekly backup = database snapshot + every Supabase Storage file, stored
// in Google Drive under the configured root folder (2026-12-19, replaces the
// old Cloudflare R2 bucket):
//
//   backups/<runId>/snapshot-<runId>.xlsx    every table, every row
//   backups/<runId>/snapshot-<runId>.pdf     human-readable report + core records
//   backups/<runId>/manifest.json            what was captured, sizes, SHA-256
//   storage/<bucket>/<path>                  every photo, document, attachment
//   storage-index.json                       incremental sync receipt (size/time)
//
// The database stays in Supabase. The manifest is the run's receipt: the admin
// page reads it to know exactly which tables/rows/files a backup contains
// without downloading the workbook. Restore is intentionally DOWNLOAD-ONLY —
// nothing in the app can overwrite live data from a backup.
import { createHash } from "node:crypto";
import { collectSnapshot, buildSnapshotWorkbook, type SnapshotData } from "@/lib/backup/snapshot";
import { renderSnapshotReportPdf } from "@/lib/backup/report-pdf";
import {
  driveListBackupRuns,
  drivePutObject,
  googleDriveConfigFromEnv,
  missingGoogleDriveEnvVars,
  type GoogleDriveConfig,
} from "@/lib/backup/gdrive";
import { syncStorageToGoogleDrive, type StorageSyncResult } from "@/lib/backup/storage-sync";

export type BackupManifest = {
  version: 1;
  runId: string;
  trigger: "cron" | "manual";
  generatedAt: string;
  durationMs: number;
  totalRows: number;
  tables: Array<{ name: string; rows: number; truncated: boolean }>;
  skipped: Array<{ name: string; reason: string }>;
  /** The two data files. Their hashes are what a restore can verify against. */
  files: Record<"xlsx" | "pdf", { key: string; bytes: number; sha256: string }>;
  /** Google Drive storage-file mirror result for this run. */
  storage?: StorageSyncResult;
  /** Where this receipt lives (a manifest cannot hash itself). */
  manifestKey: string;
};

export type BackupRunResult =
  | { ok: true; runId: string; manifestKey: string; manifest: BackupManifest }
  | { ok: false; stage: "config" | "snapshot" | "render" | "upload"; error: string };

function runIdFor(now: Date): string {
  // UTC-based and sortable: 2026-10-25_023015. The PDF/XLSX carry the exact
  // UTC timestamp too; the admin page shows it in IST.
  const iso = now.toISOString();
  return `${iso.slice(0, 10)}_${iso.slice(11, 19).replace(/:/g, "")}`;
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Builds and uploads one complete backup. Never throws — the route reports `ok:false`. */
export async function runSnapshotBackup(options?: { trigger?: "cron" | "manual" }): Promise<BackupRunResult> {
  const config = googleDriveConfigFromEnv();
  if (!config) {
    return {
      ok: false,
      stage: "config",
      error: `Google Drive backup is not configured. Add ${missingGoogleDriveEnvVars().join(", ") || "GOOGLE_DRIVE_CLIENT_EMAIL, GOOGLE_DRIVE_PRIVATE_KEY, GOOGLE_DRIVE_FOLDER_ID"} in Settings -> Environment.`,
    };
  }

  const startedAt = Date.now();
  const now = new Date();
  const runId = runIdFor(now);

  let snapshot: SnapshotData;
  try {
    snapshot = await collectSnapshot();
  } catch (err) {
    return { ok: false, stage: "snapshot", error: describeError(err) };
  }

  const companies = (snapshot.tables.find((t) => t.name === "companies")?.rows ?? [])
    .map((row) => (typeof row.name === "string" ? row.name : ""))
    .filter(Boolean);

  const files = {
    xlsx: `snapshot-${runId}.xlsx`,
    pdf: `snapshot-${runId}.pdf`,
  };

  let xlsx: Buffer;
  let pdf: Buffer;
  try {
    xlsx = buildSnapshotWorkbook(snapshot, { generatedAt: snapshot.generatedAt, files });
    pdf = await renderSnapshotReportPdf({ snapshot, companies, files });
  } catch (err) {
    return { ok: false, stage: "render", error: describeError(err) };
  }

  const base = `backups/${runId}`;
  const keys = {
    xlsx: `${base}/${files.xlsx}`,
    pdf: `${base}/${files.pdf}`,
    manifest: `${base}/manifest.json`,
  };

  let storage: StorageSyncResult;
  try {
    storage = await syncStorageToGoogleDrive(config);
  } catch (err) {
    storage = {
      buckets: 0,
      totalFiles: 0,
      uploaded: 0,
      skipped: 0,
      failed: 0,
      remaining: 0,
      done: false,
      failedFiles: [],
      indexKey: "storage-index.json",
      error: describeError(err),
    };
  }

  const manifest: BackupManifest = {
    version: 1,
    runId,
    trigger: options?.trigger ?? "cron",
    generatedAt: snapshot.generatedAt,
    durationMs: Date.now() - startedAt,
    totalRows: snapshot.totalRows,
    tables: snapshot.tables.map((t) => ({ name: t.name, rows: t.rows.length, truncated: t.truncated })),
    skipped: snapshot.skipped,
    files: {
      xlsx: { key: keys.xlsx, bytes: xlsx.byteLength, sha256: sha256(xlsx) },
      pdf: { key: keys.pdf, bytes: pdf.byteLength, sha256: sha256(pdf) },
    },
    storage,
    manifestKey: keys.manifest,
  };
  const manifestBuffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  try {
    // xlsx/pdf first, manifest LAST: a listed run without a manifest is a
    // visible partial upload, while a manifest without files would claim a
    // backup that isn't actually there.
    await drivePutObject(
      config,
      keys.xlsx,
      xlsx,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    await drivePutObject(config, keys.pdf, pdf, "application/pdf");
    await drivePutObject(config, keys.manifest, manifestBuffer, "application/json");
  } catch (err) {
    return { ok: false, stage: "upload", error: describeError(err) };
  }

  return { ok: true, runId, manifestKey: keys.manifest, manifest };
}

// ---------------------------------------------------------------------------
// Admin page listing
// ---------------------------------------------------------------------------

export type BackupRunFile = { name: string; key: string; size: number; lastModified: string | null };
export type BackupRun = { runId: string; files: BackupRunFile[] };

export type BackupRunList =
  | { configured: false; missing: string[]; runs: [] }
  | { configured: true; error: string; runs: [] }
  | { configured: true; error: null; runs: BackupRun[] };

/** Groups the stored Drive files by run folder. Newest run first. */
export async function listBackupRuns(config: GoogleDriveConfig | null = googleDriveConfigFromEnv()): Promise<BackupRunList> {
  if (!config) {
    return { configured: false, missing: missingGoogleDriveEnvVars(), runs: [] };
  }
  try {
    const runs = await driveListBackupRuns(config);
    return {
      configured: true,
      error: null,
      runs: runs.map((run) => ({
        runId: run.runId,
        files: run.files.map((f) => ({
          name: f.name,
          // For Google Drive the key is the Drive file id used by the download route.
          key: f.id,
          size: f.size,
          lastModified: f.modifiedTime,
        })),
      })),
    };
  } catch (err) {
    return { configured: true, error: describeError(err), runs: [] };
  }
}

// ---------------------------------------------------------------------------
// Freshness (2026-11-26, P0 audit fix)
//
// The weekly snapshot is triggered from OUTSIDE Vercel
// (.github/workflows/weekly-backup.yml) because this plan's two cron slots are
// taken. That has one failure mode this code can see and nobody else would:
// the workflow gets disabled, loses its CRON_SECRET, or its run fails, and the
// backup folder simply stops growing — silently. So freshness is computed from
// the stored runs themselves (Google Drive is the only source of truth) and
// shown as a warning, and the daily sync-orders cron re-runs a due backup as a
// fallback.
// ---------------------------------------------------------------------------

/** Weekly target + one day of grace before the newest snapshot counts as stale. */
export const BACKUP_STALE_AFTER_HOURS = 8 * 24;

export type BackupFreshness = {
  latestRunId: string | null;
  latestAt: string | null;
  ageHours: number | null;
  stale: boolean;
};

/** runId is "YYYY-MM-DD_HHMMSS" in UTC (see runIdFor above). */
function runIdDate(runId: string): Date | null {
  const match = /^(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(runId);
  if (!match) return null;
  const date = new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Newest stored run vs now. No runs at all counts as stale (nothing to restore). */
export function backupFreshness(runs: BackupRun[], now: Date = new Date()): BackupFreshness {
  let newest: { runId: string; at: Date } | null = null;
  for (const run of runs) {
    const at = runIdDate(run.runId);
    if (!at) continue;
    if (!newest || at.getTime() > newest.at.getTime()) newest = { runId: run.runId, at };
  }
  if (!newest) return { latestRunId: null, latestAt: null, ageHours: null, stale: true };
  const ageHours = (now.getTime() - newest.at.getTime()) / 3_600_000;
  return {
    latestRunId: newest.runId,
    latestAt: newest.at.toISOString(),
    ageHours: Math.round(ageHours * 10) / 10,
    stale: ageHours > BACKUP_STALE_AFTER_HOURS,
  };
}
