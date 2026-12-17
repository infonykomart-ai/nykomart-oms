# NYKO MART Work Tracer — Repository Audit (2026-12-17)

Scope: `infonykomart-ai/nykomart-oms` at commit `52110cf` (branch `main`), branch
`feature/unified-work-tracer`. Every statement below was checked in the source
tree; nothing here is assumed.

## Existing architecture found

| Layer | Location | What exists | Gap / action |
|---|---|---|---|
| OMS web app | `src/app`, `src/lib` | Next.js 16.4.5 (Turbopack), React 19, TypeScript, Supabase/PostgreSQL, server actions + route handlers, existing capability auth (`requireCapability`) and service-role pattern | Reuse. Add work-tracer engine + service + APIs + UI. |
| Attendance / daily report | `src/app/dashboard/attendance/*` | Punch, work sessions (`employee_work_sessions`), breaks, `daily_work_logs`, `employee_daily_report_submissions`, attendance admin | Reuse. Do not replace report workflow. |
| Windows desktop tracker | `desktop-app/windows-tracker/*` | .NET 10 WPF app: `NYKOMART.Tracker.App`, `.Core`, `.Sync`, `.Windows`, `.Tests`. Foreground app detection, idle detection, folder watcher, installed-app collector, DPAPI-protected SQLite offline queue, HTTPS device auth, startup manager, Inno Setup installer | Existing app already covers offline queue / recovery / visible controls. No .NET SDK on this machine (`dotnet` not found), so C# changes are not build-tested here; keep contract compatible. |
| Desktop APIs | `src/app/api/desktop/*` | register, consent, config, heartbeat, pause, revoke, events, sync, applications, folder-requests, my-activity, my-drafts, my-drafts/[id] | Reuse. Sync is idempotent by event/interval UUID, server validates folders/apps/time bounds. |
| Desktop validation / drafts | `src/lib/desktop-tracker/validation.ts`, `service.ts` | Event validation, approved folder policy, active-minute union across devices with heartbeat clipping, draft grouping by folder/app/website, summary lines | Reuse as input. `regenerateDrafts` produces draft rows; unified engine adds task context, SKU, portal, interval attribution, noise buffering. |
| Desktop DB | `db/desktop-tracker-migrations/2026-12-15-desktop-work-tracker.sql` | `desktop_tracker_settings`, `desktop_devices`, `desktop_tracking_consents`, `desktop_folder_mappings`, `desktop_folder_requests`, `desktop_approved_applications`, `desktop_activity_events`, `desktop_work_intervals`, `employee_desktop_work_drafts`, `desktop_agent_sync_state`; RLS own-select + own-draft-update | Reuse. Tables are not yet folded into `db/schema.sql`; new migration does not FK to them so a fresh schema build stays valid. |
| OMS activity stream | `db/2026-12-02a-activity-events.sql`, `src/lib/activity/*` | `employee_activity_events` + transactional outbox, `record_activity_event()` RPC, drain cron | Existing server-action stream. Not modified. |
| Tasks | `db/schema.sql` (`tasks`), `task_sessions`, `task_daily_time_log` | Assigned tasks, timer sessions, daily time log | Reused for Task vs Actual comparison via `work_blocks.task_id`. |
| SKU master | `db/2026-11-20b-inventory-master-sku-foundation.sql` | `inventory_master_variants.master_sku`, `inventory_store_sku_map.store_sku` | Reused read-only to build SKU index (master, channel mapping). No duplicate SKU table. |
| Migrations | `db/MIGRATIONS.md`, `scripts/migration-manifest.mjs`, `src/lib/migrations/probes.ts`, `coverage.test.ts` | Dated patches + probes + manifest hash/sequence checks | Followed exactly for the new migration. |

## Existing automated tests found

- `src/lib/desktop-tracker/desktop-tracker.test.ts` — validation, path policy, draft grouping, active-minute union/heartbeat clipping, summary lines.
- Other desktop tracker tests (`folder-removal-policy`, `installed-apps`, `download-links`), activity tests, report tests, migration coverage test.
- Desktop app C# tests: `NYKOMART.Tracker.Tests/ActivityRulesTests.cs` (7 tests reported in earlier docs; not runnable here without .NET SDK).

## Security / privacy findings

- Desktop agent never holds Supabase keys; device token is `nkd_...`, stored hashed server-side and DPAPI-encrypted locally.
- Validation strips metadata to an allowlist (`source`, `duration_seconds`, `size_bytes`, `renamed_from`, `app_group`, `interval_type`, `website_domain`); full URLs/paths are rejected. No keystrokes, clipboard, screenshots, passwords, file contents.
- Desktop tables have RLS enabled+forced; employees can select own rows.
- Device revoke stops all uploads (403) and closes open intervals; open intervals clipped to last heartbeat.
- New work-tracer tables use RLS enabled+forced, own-row select only; writes stay through capability-checked server code.

## Migration risks

1. New migration must not reference desktop tables in FKs because those tables are not in `db/schema.sql` (fresh-schema CI would fail). Avoided.
2. Existing `db/schema.sql` has no desktop tables; the work-tracer service tolerates missing tables by returning empty lists.
3. Employee-confirmed/corrected blocks must survive a rebuild. Service preserves `confirmation_status`, `source_type`, category/portal/store/task of confirmed/corrected/rejected blocks.
4. Duplicate-output protection must not delete repeated activity; it only marks a later occurrence as duplicate and keeps it out of unique output counts.
5. Session overlap across devices: active intervals are unioned and idle/paused spans are subtracted before attribution; each millisecond goes to at most one block.
6. Windows desktop agent changes cannot be compiled/tested in this environment (no `dotnet`). No C# source was changed.

## Reusable components / not duplicated

- No new auth system, employee master, SKU master, task table, attendance report or desktop app.
- Existing `attendance_punch` capability gates employee work-block actions; `attendance_admin` gates admin view.
- Existing admin Work Tracker screen extended with a summary section; employee Attendance page extended with a Work Blocks panel.
