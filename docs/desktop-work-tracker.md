# Windows Work Tracker — deployment & operation guide

Date: 2026-12-15. Additive module: existing attendance, work sessions, daily
reports and the OMS activity engine are not replaced.

## What is included

| Piece | Where |
|---|---|
| Database migration + rollback | `db/desktop-tracker-migrations/2026-12-15-desktop-work-tracker.sql` and `...-down.sql` |
| Desktop APIs | `src/app/api/desktop/*` (`register`, `consent`, `config`, `heartbeat`, `pause`, `events`, `sync`, `revoke`, `my-activity`, `my-drafts`, `my-drafts/[id]`) |
| Validation, grouping, time rules | `src/lib/desktop-tracker/*` + tests `desktop-tracker.test.ts` |
| Employee Attendance drafts + submit integration | `src/app/dashboard/attendance/desktop-drafts-panel.tsx`, `desktop-draft-actions.ts`, `daily-report-actions.ts`, `attendance/page.tsx` |
| Admin Work Tracker screen | `/dashboard/attendance/admin/work-tracker` + link in `admin-nav.tsx` |
| Windows app (.NET 10 WPF) | `desktop-app/windows-tracker/*` |
| Signed installer script | `desktop-app/windows-tracker/installer/installer.iss` + `scripts/publish.ps1` |

## 1. Apply the database migration

Run `db/desktop-tracker-migrations/2026-12-15-desktop-work-tracker.sql` in the
Supabase SQL editor (after taking a backup, as for every migration). It creates
only new tables plus RLS policies:

`desktop_tracker_settings`, `desktop_devices`, `desktop_tracking_consents`,
`desktop_folder_mappings`, `desktop_folder_requests`,
`desktop_approved_applications`, `desktop_activity_events`,
`desktop_work_intervals`, `employee_desktop_work_drafts`,
`desktop_agent_sync_state`.

Rollback: `2026-12-15-desktop-work-tracker-down.sql` drops only these new
tables. Existing tables and data are untouched.

RLS is enabled and forced. Signed-in employees can read only their own rows
and update only their own drafts. The desktop app never gets Supabase keys or
service-role credentials; every write goes through authenticated OMS APIs.

## 2. Configure OMS (admin)

Open **Attendance Admin → 💻 Work Tracker** (requires `attendance_admin` and
company scope):

1. Save tracking policy (idle threshold, heartbeat, foreground-check interval,
   sync interval, allow pause).
2. Add approved applications (for example `Microsoft Excel` / `excel.exe`).
3. Assign approved folders to an employee (optionally a single device).
   System folders, `Program Files`, `AppData`, browser profile folders and
   drive roots are rejected.
4. Review employee folder requests (approve creates an approved folder row).
5. Revoke a device if needed; it immediately stops uploading (all its APIs
   return 403).
6. Check devices (online/offline/paused/revoked, last heartbeat), consent
   history, recent metadata activity, and today's drafts vs submitted reports.
   All admin changes go to the existing `audit_log`.

## 3. Build and test the Windows app

Prerequisite: Windows 10/11 x64 with .NET 10 SDK.

```powershell
cd desktop-app\windows-tracker
dotnet test NYKOMART.Tracker.sln -c Release
dotnet run --project NYKOMART.Tracker.App
```

Screens in the app:

- Employee login / device registration (OMS email + password over HTTPS, device
  name, office or personal)
- Consent and privacy notice (must be accepted before tracking starts)
- Today's Activity with active minutes and generated drafts
- Assigned Work Folders and folder requests
- Approved Applications
- Pause / Resume / Stop controls and an always-visible tracking banner
- Sync & Settings: offline queue count, sync now, consent status, version,
  Windows startup toggle, revoke device, minimize to tray

Auto-start uses the per-user registry Run key (`HKCU\...\Run`, no admin
rights, no hidden service).

## 4. Build and sign the installer

```powershell
$env:CERT_THUMBPRINT = "<code-signing certificate thumbprint>"
$env:ISCC_PATH = "C:\Program Files (x86)\Inno Setup 6\ISCC.exe"
powershell -ExecutionPolicy Bypass -File desktop-app\windows-tracker\scripts\publish.ps1
```

The script runs tests, publishes self-contained `win-x64`, signs the exe
(with `signtool.exe` when available, otherwise PowerShell
`Set-AuthenticodeSignature` using the certificate in `Cert:\CurrentUser\My`),
builds `installer\output\NYKOMART-Work-Tracker-Setup-1.0.0.exe`, and signs the
installer. Do not release an unsigned build. A self-signed certificate only
works for local testing; use a trusted code-signing certificate for release.

## 5. How data flows

1. Desktop registers through `POST /api/desktop/register` using OMS
   credentials. The server stores only the SHA-256 hash of the device token;
   the raw token is returned once and saved locally with Windows DPAPI.
2. Consent is recorded and the device becomes `active`.
3. The agent watches only approved folders (`FileSystemWatcher` + rescan
   recovery) and approved foreground applications (`GetLastInputInfo` for idle).
   It sends metadata events and active/idle/paused intervals to
   `POST /api/desktop/sync` or `/events`.
4. The server validates folder ownership/approval, approved app policy (the
   agent filters locally, the server rejects unapproved folder events), UUID
   uniqueness, timestamp bounds and payload size. Invalid events are returned
   as rejected; valid ones are stored idempotently.
5. OMS groups events by date/folder/application into
   `employee_desktop_work_drafts`. Folder drafts become "Work in <folder>" (or
   "General Desktop Activity" when unmapped); app usage becomes "Application
   work — <app>". One item per folder per day, not one per file save.
6. Active minutes are unioned across all devices for the employee and clipped
   to each device's last heartbeat. Idle, paused and time after the last
   heartbeat are never counted. Suggested duration is split proportionally and
   is clearly a suggestion; verified duration stays empty.
7. On `/dashboard/attendance`, the employee reviews each draft, edits,
   accepts or excludes it. When the employee presses **Submit report**, the
   existing `submit_employee_daily_report` RPC is called and accepted/edited
   drafts are appended to the employee's own remarks. Nothing is auto-submitted.
8. Admin review/approve/return continues through the existing workflow. Raw
   observations, drafts and submitted reports remain distinct rows.

## 6. Privacy and security rules

- Only approved folder metadata (file name, extension, event type, time, and
  the SKU code read from the folder display name, relative sub-folder names or
  file name), approved application name/executable/duration, and
  active/idle/paused intervals are collected. The full file path is never sent.
- No file contents, document text, keystrokes, clipboard, screenshots,
  browser page contents, window titles, webcam or microphone data.
- Remote endpoints require HTTPS. Device credentials are per-device, hashed
  server-side, DPAPI-encrypted locally and revocable.
- Local offline queue is SQLite with each payload encrypted with DPAPI. Rows
  are deleted only after server acknowledgement; ingestion is idempotent by
  UUID. Queue survives app updates because it lives in
  `%LocalAppData%\NYKOMART\Tracker\queue.db`.
- Admin-only routes/actions re-check `attendance_admin` and company scope.

## 7. Verification status (2026-12-15)

Checked in this repository (2026-12-15):

- TypeScript unit tests for validation, path policy, draft grouping, active
  time reconciliation (multi-device union + heartbeat clipping) and report
  summary lines.
- Next.js production build (`scripts/pre-push-check.mjs`).
- On Windows 10 x64 with .NET SDK 10.0.405: `dotnet build NYKOMART.Tracker.sln
  -c Release` (0 errors, 0 warnings) and `dotnet test NYKOMART.Tracker.sln -c
  Release` (7/7 pass).
- Self-contained `win-x64` publish and Inno Setup installer build
  (`NYKOMART-Work-Tracker-Setup-1.0.0.exe`).

Not checked / release caveats:

- No trusted CA code-signing certificate was available on the build machine.
  The exe and installer were signed with a self-signed test code-signing
  certificate (`CN=NYKO MART Work Tracker (Test Signing)`, created in the
  build user's `Cert:\CurrentUser\My` store). Windows shows an untrusted
  publisher warning on other PCs. For production, rerun `scripts\publish.ps1`
  with a real code-signing certificate thumbprint; the script can use
  `signtool.exe` or PowerShell `Set-AuthenticodeSignature`.
- No browser/end-to-end run with real OMS logins, pairing, folder approval,
  offline sync or admin revoke was performed. Use the Phase 7 pilot checklist
  below.

## 7b. Antivirus / Windows Defender false warnings

The app tracks approved folders and foreground apps and starts with Windows,
and it is signed with a self-signed test certificate. Because of that,
Microsoft Defender, SmartScreen or third-party antivirus can flag or remove
`NYKOMART-Work-Tracker-Setup-<version>.exe` or `NYKOMART.Tracker.exe`. This is
a false warning.

Do not turn off antivirus. On the affected PC:

1. Windows Security → Virus & threat protection → Protection history → select
   the blocked item → **Allow on device** (or Actions → Restore).
2. If the file was removed, download the installer again and run it.
3. If the block repeats, add an exclusion for the installer and for the app
   folder `%LOCALAPPDATA%\Programs\NYKOMART Work Tracker` (Virus & threat
   protection → Manage settings → Exclusions → Add an exclusion → Folder).
4. For a SmartScreen prompt on the installer: More info → Run anyway. For a
   third-party antivirus, allow the same two paths in its quarantine/exclusion
   settings.
5. Optional: submit a false-positive report to Microsoft at
   https://www.microsoft.com/en-us/wdsi/filesubmission.

A CA-issued code-signing certificate (see the caveat in section 7) is the
permanent fix; rerun `scripts\publish.ps1` with that certificate thumbprint.

## 8. Pilot checklist

1. Apply migration, deploy OMS, open Work Tracker admin, configure policy,
   applications and one folder.
2. On a Windows 10 office PC: install, register, accept consent, confirm the
   banner + tray icon, edit a file in the approved folder and use an approved
   app, click Sync now, confirm today's activity and drafts appear in OMS.
3. On Windows 11 personal PC: repeat; confirm personal type shows in admin.
4. Disconnect internet, create activity, confirm pending count increases, then
   reconnect and confirm no duplicates and queue clears.
5. Wait past idle threshold; confirm idle time is not added to active minutes.
6. Pause/resume; confirm paused time is not counted.
7. In OMS Attendance edit/accept/exclude drafts and submit the report; confirm
   the existing report workflow still works and admin sees both draft and
   submitted report separately.
8. Revoke the device in admin; confirm uploads stop and the app shows blocked.
