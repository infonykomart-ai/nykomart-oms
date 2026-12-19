import { requireCapability } from "@/lib/auth/require-capability";
import { BACKUP_STALE_AFTER_HOURS, backupFreshness, listBackupRuns, type BackupRunList } from "@/lib/backup/run";
import { BackupExportButton } from "./backup-export-button";
import { BuyerCountryBackfillButton } from "./buyer-country-backfill-button";
import { CloudBackupButton, DriveStorageSyncButton } from "./cloud-backup-panel";

// Backup Export (2026-08-22) — admin-only. One button, one Excel
// workbook: every order across ALL companies joined with its
// invoice-relevant fields (the generated sales_invoices export invoice +
// the per-order dispatch_invoices "Dispatch & Invoice" record). See
// db/2026-08-22-backup-export-admin.sql and ./actions.ts for the full
// rationale on why this is its own capability rather than reusing
// "reports" or "invoicing".
//
// 2026-10-23 — Cloud Backup: the weekly full snapshot stored in Cloudflare
// R2; 2026-12-19 — Google Drive now stores the Excel/PDF snapshot, the run
// manifests AND a mirror of every Supabase Storage photo/file.
//
// 2026-11-21 — "pure oms me jo data hai uska backup one click me download …
// pura excel me zip file me chahiye": a direct download of the SAME full
// snapshot as a ZIP of Excel workbooks (Summary + one workbook per domain +
// MANIFEST.json), plus the extra backup sections merged into one card instead
// of three competing ones. The weekly Google Drive backup and the quick
// orders-only workbook stay, as secondary actions inside that card.

// The stored-run list is read from R2 on every visit (the list calls use
// `cache: "no-store"`), so a just-finished backup shows up immediately — no
// page-level caching opt-out needed.

function describeRunTime(runId: string): string {
  // runId is "YYYY-MM-DD_HHMMSS" in UTC (see run.ts's runIdFor()).
  const match = /^(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(runId);
  if (!match) return runId;
  const date = new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`);
  if (Number.isNaN(date.getTime())) return runId;
  return `${date.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  })} IST`;
}

function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileLabel(name: string): string {
  if (name.endsWith(".xlsx")) return "⬇️ Excel (all data)";
  if (name.endsWith(".pdf")) return "⬇️ PDF report";
  if (name.endsWith(".json")) return "⬇️ Manifest";
  return `⬇️ ${name}`;
}

// 2026-11-26 — P0 audit fix: the weekly snapshot's clock is the GitHub Action,
// not Vercel, so a disabled workflow / missing CRON_SECRET / failed run would
// leave this page looking normal while no new backup appeared. The bucket is
// the source of truth for "when did we last have a copy", so the warning is
// derived from the stored runs, never from a remembered timestamp.
function StalenessWarning({ state }: { state: BackupRunList }) {
  if (!state.configured || state.error) return null;
  const freshness = backupFreshness(state.runs);
  if (!freshness.stale) return null;
  return (
    <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
      <p className="font-medium">⚠️ No recent cloud backup</p>
      <p className="mt-1 text-xs">
        {freshness.latestRunId
          ? `The newest stored snapshot is ${Math.round(freshness.ageHours ?? 0)} hours old (target: every ${BACKUP_STALE_AFTER_HOURS / 24} days).`
          : "No snapshot has been stored yet."}{" "}
        Run one below, and check the <b>Weekly Cloud Backup</b> GitHub Action — a disabled workflow or a missing
        CRON_SECRET repository secret means the schedule never reaches this app. The daily sync-orders cron also takes
        an overdue backup automatically and records a failure under Error Log → system.
      </p>
    </div>
  );
}

function StoredRuns({ state }: { state: BackupRunList }) {
  if (!state.configured) {
    return (
      <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
        <p className="font-medium">Google Drive backup is not configured yet</p>
        <p className="mt-1">
          Add these missing keys in Settings → Environment:
        </p>
        <ul className="mt-2 list-inside list-disc font-mono text-xs">
          {state.missing.map((name) => (
            <li key={name}>{name}</li>
          ))}
        </ul>
        <div className="mt-3 space-y-2 text-xs">
          <p>
            <b>Recommended (personal Gmail): OAuth refresh token.</b> Create an OAuth client in Google Cloud (enable Google
            Drive API), get a refresh token for your Google account, and set{" "}
            <span className="font-mono">GOOGLE_DRIVE_CLIENT_ID</span>,{" "}
            <span className="font-mono">GOOGLE_DRIVE_CLIENT_SECRET</span>,{" "}
            <span className="font-mono">GOOGLE_DRIVE_REFRESH_TOKEN</span> and{" "}
            <span className="font-mono">GOOGLE_DRIVE_FOLDER_ID</span>.
          </p>
          <p>
            <b>Service account:</b> set <span className="font-mono">GOOGLE_DRIVE_CLIENT_EMAIL</span>,{" "}
            <span className="font-mono">GOOGLE_DRIVE_PRIVATE_KEY</span>, <span className="font-mono">GOOGLE_DRIVE_FOLDER_ID</span> and
            share the folder with the service account email as Editor. Service accounts have no Drive storage quota, so a
            personal &quot;My Drive&quot; folder can fail with a quota error — use a Google Workspace Shared Drive folder and add{" "}
            <span className="font-mono">GOOGLE_DRIVE_SHARED_DRIVE_ID</span> (service account as Content manager), or set{" "}
            <span className="font-mono">GOOGLE_DRIVE_IMPERSONATE_USER</span> with domain-wide delegation.
          </p>
          <p>
            The folder id is the part after <span className="font-mono">/folders/</span> in the Drive folder link. Keep{" "}
            <span className="font-mono">SUPABASE_SERVICE_ROLE_KEY</span> set — the same backup also copies every Supabase Storage
            photo/file to Drive. Use the <b>Sync files to Google Drive</b> button below for large uploads: each click uploads one
            bounded batch.
          </p>
        </div>
      </div>
    );
  }

  if (state.error) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">
        <p className="font-medium">Could not read the backup bucket</p>
        <p className="mt-1 break-words text-xs">{state.error}</p>
      </div>
    );
  }

  if (state.runs.length === 0) {
    return (
      <p className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-600">
        No backups stored yet. Run one now, or let the weekly schedule take the first one.
      </p>
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
          <tr>
            <th className="py-2 pr-4">Backup (IST)</th>
            <th className="py-2 pr-4">Files</th>
          </tr>
        </thead>
        <tbody>
          {state.runs.map((run) => (
            <tr key={run.runId} className="border-b border-slate-100 align-top last:border-0">
              <td className="whitespace-nowrap py-3 pr-4 font-medium text-slate-800">{describeRunTime(run.runId)}</td>
              <td className="py-3">
                <div className="flex flex-wrap gap-2">
                  {run.files.map((file) => (
                    <a
                      key={file.key}
                      href={`/api/admin/backups/download?key=${encodeURIComponent(file.key)}`}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-300 px-2 py-1 text-xs text-slate-700 transition hover:border-slate-400 hover:bg-slate-50"
                      title={file.key}
                    >
                      {fileLabel(file.name)}
                      <span className="text-slate-400">{fileSize(file.size)}</span>
                    </a>
                  ))}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function BackupExportPage() {
  await requireCapability("data_export_admin");
  const runs = await listBackupRuns();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-slate-900">💾 Backup</h1>
        <p className="mt-1 text-xs text-slate-500">
          The complete OMS data in one download, plus the scheduled cloud copy. Admin/MD only.
        </p>
      </div>

      <div className="max-w-3xl rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-800">⬇️ Full OMS backup — one click</h2>
        <p className="mt-1 text-xs text-slate-500">
          Every table in the database, downloaded as one ZIP: a <b>00-Summary.xlsx</b> receipt (table, its workbook, row
          count), one Excel workbook per area (Orders, Invoices, Inventory, People & Payroll, Parties & Accounts, Ads &
          Marketplaces, Messages & CRM, System & Settings, and Other for anything newer), and a <b>MANIFEST.json</b>.
          Nothing is written to the database, and no Cloudflare/R2 setup is needed for this download.
        </p>
        <a
          href="/api/admin/backup/full"
          className="mt-3 inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-slate-800"
        >
          ⬇️ Download full backup (ZIP of Excel)
        </a>
        <p className="mt-2 text-[11px] text-slate-400">
          A full history can take up to a minute to prepare before the download starts — keep this tab open until the ZIP
          appears. Tables that could not be read are listed in the summary with the reason instead of being left out silently.
        </p>

        <div className="mt-6 border-t border-slate-100 pt-5">
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-800">☁️ Weekly cloud snapshot</h3>
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-600">Every Sunday, 02:00 IST</span>
          </div>
          <p className="mb-2 text-xs text-slate-500">
            Database snapshot (Excel + PDF + manifest) and all Supabase Storage photos/files are saved to Google Drive.
            Storage files are synced in bounded batches and incrementally — only new or changed files are uploaded after the
            first run, so a large first upload never times out. The database itself stays in Supabase. Needs the Google Drive
            keys below; the one-click ZIP above does not.
          </p>
          <CloudBackupButton disabled={!runs.configured} />
          <DriveStorageSyncButton disabled={!runs.configured} />
          <div className="mt-4">
            <StalenessWarning state={runs} />
            <StoredRuns state={runs} />
          </div>
        </div>

        <div className="mt-6 border-t border-slate-100 pt-5">
          <h3 className="mb-1 text-sm font-semibold text-slate-800">Orders + Invoices — quick single-sheet export</h3>
          <p className="mb-2 text-xs text-slate-500">
            Only the joined order/invoice columns, in one small workbook, for day-to-day sharing. The full backup above is
            the one to keep.
          </p>
          <BackupExportButton />
        </div>
      </div>

      {/* 2026-08-22 — one-time (safely re-runnable) migration for the
          orders that predate orders.buyer_country — see
          db/2026-08-22-orders-buyer-country.sql and actions.ts's
          backfillBuyerCountry() for the full rationale. New/edited
          orders get this automatically from now on; this button is only
          for the pre-existing backlog. Not a backup action, so it stays out
          of the merged backup card. */}
      <div className="max-w-xl rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <h2 className="mb-1 text-sm font-semibold text-slate-800">🌍 Backfill Buyer Country (maintenance)</h2>
        <BuyerCountryBackfillButton />
      </div>
    </div>
  );
}
