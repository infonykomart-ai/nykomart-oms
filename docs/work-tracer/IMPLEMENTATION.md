# Unified Work Tracer — Implementation Notes (2026-12-17)

Branch: `feature/unified-work-tracer` (not pushed/merged; production not deployed).

## Architecture

```
Existing Windows Tracker (WPF + SQLite encrypted queue)
  -> POST /api/desktop/sync (idempotent UUID ingestion, existing)
  -> desktop_activity_events + desktop_work_intervals
  -> src/lib/work-tracer/service.ts (rebuildWorkBlocksForDay)
       -> portal_mappings / inventory master SKU index
       -> Unified Work Block Engine (src/lib/work-tracer/engine.ts)
            SKU intelligence, portal/store match, noise buffer,
            interval time attribution, duplicate output protection
       -> work_blocks + work_block_skus + work_block_outputs + work_block_evidence
       -> time_calculation_records
  -> Employee Attendance page (WorkBlocksPanel) + /api/work-tracer/blocks
  -> Admin Work Tracker page summary
```

## Core modules

| File | Purpose |
|---|---|
| `src/lib/work-tracer/types.ts` | Categories, review statuses, source types, block/evidence/SKU/output contracts. |
| `src/lib/work-tracer/portals.ts` | Configurable portal/store/app mapping + matcher; DB `portal_mappings` overrides defaults. Etsy store hint from permitted label/file/folder name. |
| `src/lib/work-tracer/sku.ts` | Master/alias lookup first, range expansion (`CJ-01 to CJ-26` = 26, `JTR-35 to JTR-47` = 13, prefix/suffix/order validation, max 500), multi-part pattern (`RTH-WH-11A`), unique count. |
| `src/lib/work-tracer/time.ts` | Interval merge/subtract/intersect/clip, IST day split for midnight sessions, idle/paused/break breakdown, deterministic overlap attribution. |
| `src/lib/work-tracer/noise.ts` | Configurable thresholds (default 120s noise / 180s evaluate); noise buffered, never silently deleted. |
| `src/lib/work-tracer/duplicates.ts` | Output identity key, explicit identifier extraction, exact duplicate protection, unique/verified/activity counts, explanations. |
| `src/lib/work-tracer/engine.ts` | Context merging (task > SKU > portal+category/store > folder), noise merge only on same context, time attribution, evidence + confidence, deterministic summary. |
| `src/lib/work-tracer/task-actual.ts` | Assigned vs actual comparison; unconfirmed open app is not completion; time/output variance; unplanned work. |
| `src/lib/work-tracer/learning.ts` | Correction feedback proposals; global rules need >=3 corrections across >=2 employees; personal-only otherwise; versioning/rollback; approved-only application. |
| `src/lib/work-tracer/summary.ts` | Deterministic structured summaries + optional AI plugin; validator rejects unknown blocks, invented SKUs, unsupported counts and unconfirmed completion claims; automatic rules fallback. |
| `src/lib/work-tracer/service.ts` | DB rebuild (idempotent upsert, preserves confirmed/corrected blocks), employee read, confirm/correct/reject/unassign, manual offline work, admin summary, task-vs-actual, learning proposals. |
| `src/lib/work-tracer/work-tracer.test.ts` | 22 unit tests covering SKU, ranges, portals, noise, time, merging, duplicates, task-vs-actual, learning, AI validation. |

## Database

- Patch: `db/2026-12-17-unified-work-tracer.sql`
- Rollback: `db/rollback/2026-12-17-unified-work-tracer-down.sql`
- Folded into `db/schema.sql`; probe added in `src/lib/migrations/probes.ts`; manifest regenerated.
- New tables: `portal_mappings`, `activity_rules`, `work_sessions`, `work_blocks`, `work_block_skus`, `work_block_outputs`, `work_block_evidence`, `work_confirmations`, `employee_correction_feedback`, `learning_rules`, `work_block_audit_logs`, `time_calculation_records`.
- RLS enabled+forced; own-row SELECT policies; writes only via verified server/service-role paths.

## APIs

- `GET /api/work-tracer/blocks?date=YYYY-MM-DD[&rebuild=1]` — device token or OMS session; own blocks.
- `POST /api/work-tracer/blocks` — add manual offline work for own employee.
- `PATCH /api/work-tracer/blocks/[id]` — confirm / correct / reject / unassign own block.

## UI

- Attendance page: `WorkBlocksPanel` — cards with merged category/portal/store, SKUs, active time, confidence, confirm / unassign / edit-correct, add offline work.
- Admin Work Tracker page: today's block summary (block/confirmed/pending counts, active time, unique SKUs, output refs, blocked duplicate refs, employee-wise table).

## Work Done Report — product-wise merge of tracker + OMS core fields (2026-12-17c)

- `src/lib/work-tracer/work-report.ts` (pure, tested): classifies work type (new listing, listing/price/language update, photo/video edit, social post, tracking check, shipment/invoice, bill/accounts, logo/banner, room scene, ads, SEO, order, mail, meeting, quotation, etc.), extracts quantity only from `qty_done`, explicit description numbers or explicit SKU lists, and never invents a count.
- Product entries merge desktop work blocks (folder, file, website, app, tracked active time) with OMS `daily_work_logs` (work type, description, qty done, remark SKU, reported time) and `tasks` only when the exact SKU set matches. Two groups that share only one SKU (for example `CJ-01..CJ-03` and `CJ-02`) stay separate. Auto-generated `[Work Tracker]` rows are excluded so desktop time is not reported as employee output.
- Tracked active time and OMS reported time are shown separately, never added together. Folder/work website blocks without SKU stay in "Other work".
- No time-proximity linking: website/app activity joins a product only when its own permitted metadata (label, file name or task) carries the SKU. Folder display names are loaded in the block rebuild and stored as evidence.
- Assigned tasks are included only when created or completed on the report date (not every older open task).
- Service: `getWorkReportForEmployee(employeeId, companyId, date)`, `getAdminWorkDoneSummary(companyId, date)`; API `GET /api/work-tracer/report?date=YYYY-MM-DD[&rebuild=1]`.
- UI: `WorkDoneReportPanel` on the Attendance page (product/SKU cards with merged sources, work items, counts, tracked and reported time; other work below) and Work Done Report summary on Admin Work Tracker page.

## What is NOT implemented / verified

- Windows desktop agent (2026-12-18): file events now send `metadata.sku` read from the approved folder display name, relative sub-folder names and file name (C# `SkuRules` in Core). Server accepts only SKU-shaped codes in `metadata.sku`. The agent still reads only the browser host name, so a website `app_active` event carries no SKU. `/api/desktop/sync` and `/api/desktop/events` rebuild work blocks for affected dates right after ingest. This C# change was not compiled here (no .NET SDK on this machine); build/publish the installer on a Windows machine with .NET 10 SDK.
- `employee_activity_events` (OMS actions) are not yet merged into work blocks; only desktop activity signals feed the engine now.
- Admin filters/exports (CSV/Excel/PDF) for work blocks, manager dashboard, rule-approval UI and proposal approval workflow are not built. Learning service returns proposals; approval is available as pure functions, no admin screen yet.
- Duplicate detection is deterministic exact identity-key based; "probable duplicate" is defined in types but not scored by fuzzy matching yet.
- No live migration run, no live booking/desktop sync test, no end-to-end UI browser test in this environment.

## Real-Time Employee Notifications + Hourly Task Reminders (2026-12-17b)

- Migration: `db/2026-12-17b-employee-notifications.sql` (rollback in `db/rollback/2026-12-17b-employee-notifications-down.sql`), folded into `db/schema.sql`, probe added, manifest regenerated (195 entries).
- Tables: `employee_notifications`, `notification_deliveries`, `notification_settings`, `notification_policies`; RPC `claim_due_task_reminders(p_limit)`.
- Pure rules: `src/lib/notifications/logic.ts` (quiet hours/timezone, reminder eligibility, interval bounds, monotonic status transitions, popup content, idempotency keys, reconnect flood guard). Tests: `src/lib/notifications/notifications.test.ts`.
- Service: `src/lib/notifications/service.ts` (stored notifications, delivery/display/ack/read trail, settings, admin policy, reminder claim, manager delivery summary). Tolerates the migration not being run yet.
- Hooks: task assign/update/done/cancel/delete and direct/group messages create notifications; marking a conversation read marks related message notifications read; task completion/cancellation/deletion stops future reminders.
- APIs: `GET/POST /api/desktop/notifications` (device-authenticated), `GET /api/desktop/notifications/stream` (SSE, 25s window), `GET /api/notifications` (OMS session), `GET /api/cron/task-reminders` (CRON_SECRET). Workflow `.github/workflows/task-reminders.yml` runs every 5 minutes; `vercel.json` has a daily fallback.
- OMS UI: header bell replaced by `NotificationCenter` (unread messages/new tasks/pending reminders/task updates, Open/Mark Read/Mark All Read/View All, existing staff alerts kept); `/dashboard/notifications` page with full list, settings and admin policy + delivery summary.
- Existing Windows desktop app (`desktop-app/windows-tracker`): device-authenticated notification poll every 5 seconds independent of tracking state; Windows tray balloon popup (`NotifyIcon.ShowBalloonTip`) with click-through to the task/message URL; delivered/displayed/acknowledged/read sync; new Notifications tab with Acknowledge / Mark read / Open in OMS; preview setting respected.
- Not verified here: .NET SDK is not installed on this machine, so the Windows app was not compiled or run; real Windows popup/Focus Assist/Excel-background tests and live Supabase migration execution remain pending.
