# Employee Activity Tracking — Phase 2 (implemented)

This document records what Phase 2 actually ships, how to turn it on, how to
verify it, and what is deliberately left for later phases. The audit and plan
behind it are in the Phase 1 document (OMS Audit & Activity Mapping).

## What was built

| Piece | File | Purpose |
|---|---|---|
| Event store + outbox + RPCs | `db/2026-12-02a-activity-events.sql` | `employee_activity_events`, `activity_event_queue`, `record_activity_event()`, `drain_activity_queue()` |
| Table → module registry | `src/lib/activity/registry.ts` | allowlist deciding what counts as business work; `moduleForPath()` for page views |
| Event writer | `src/lib/activity/record.ts` | one RPC call; never throws; own Supabase client (so logging is never logged) |
| Capture point | `src/lib/activity/observe.ts` | proxies `createServiceRoleClient()` / `createServiceRoleClientUnchecked()` and emits one event per successful write |
| Page-view beacon | `src/components/activity/page-view-tracker.tsx` + `src/app/api/activity/view/route.ts` | one view per pathname per tab, stored separately from work |
| Live activity screen | `src/app/dashboard/admin/activity/page.tsx` | filter by date / employee / module / action; queue health strip |
| Outbox worker | `src/app/api/cron/activity-drain/route.ts` | drains pending events, retries failures, reports them to the Error Tab |
| Tests | `src/lib/activity/activity.test.ts` | mapping, exactly-one-event, no event on failure/read/untracked/signed-out, sink crash safety |

## How it captures without touching 824 actions

Every privileged write in the OMS goes through `createServiceRoleClient()`. That
factory now returns an observed client, so the capture point is the Supabase
client itself:

- Only tables on the allowlist produce events; internal logs, queues, timers and
  the activity tables themselves are returned untouched.
- Only **successful** writes produce events (an errored insert records nothing).
- The observer peeks at the result and never changes it — a failing logger
  cannot fail, delay or alter the business write (proved by test).
- Employee identity comes from the session (`getAuthedEmployee()`, already
  memoised per request) and the page from the `referer` — never from the
  browser body.
- Event + outbox row commit in one transaction, and `after()` runs the write
  after the response so actions do not get slower.

## Enabling it

1. Run `db/2026-12-02a-activity-events.sql` once in the Supabase SQL editor
   (or from Admin → Database / Migrations, which will now list it as pending).
2. Nothing else to configure. `CRON_SECRET` already exists for the other cron
   routes; schedule `GET /api/cron/activity-drain` with
   `Authorization: Bearer $CRON_SECRET` every 5 minutes.
3. Open **Activity Log** (`/dashboard/admin/activity`) as MD/Admin
   (`audit_log_view`).

## Verifying (Phase 2 acceptance)

1. Create one order → Activity Log filtered to `orders` shows `orders.create`
   with the new row's ref and your name.
2. Edit a purchase bill → `documents.update`, entity `purchase_bills`.
3. Delete a record → `documents.delete` (or the module's `delete`).
4. Trigger a failing save (e.g. duplicate invoice number) → **no** event.
5. Visit five pages → five `page.viewed` rows, `event_source = page_view`.
6. Reload the same page → no second row for it (per-tab dedupe).
7. Stop the drain route for a while → queue pending count rises; run it → back
   to zero, and any failure appears on `/dashboard/error-log`.

## Known limits (carried into the next phases)

- Writes performed inside Postgres functions (`supabase.rpc(...)`) are invisible
  to the client observer. Those few actions get an explicit
  `recordActivityEvent()` call in the module pass.
- No duration yet: a plain save has no measured start, so `duration_source` is
  `none` (the plan forbids inventing one). Form-open → submit and task timers
  supply real durations in Phases 3–4.
- Page views are logged but never counted as work output.
- `employee_activity_events` is intentionally **not** in `src/types/database.ts`;
  server code reads it through `createServiceRoleClientUnchecked()` until the
  generated types are refreshed.
- Break records, work sessions and daily aggregation are Phases 5 and 3; the
  outbox is already in place for them.

## Applied + acceptance record (2026-12-01)

Migration `db/2026-12-02a-activity-events.sql` was applied to project
`coowiuszsjxtnfismmfw` (Postgres 17). Verified after applying:

| Check | Result |
|---|---|
| Tables + 2 RPCs exist | yes |
| RLS enabled **and** forced on both new tables, 0 permissive policies | yes |
| `service_role` can execute `record_activity_event` | yes |
| Same `event_key` twice → one row, same id (idempotency) | pass |
| Page-view event (`p_enqueue=false`) → no outbox row | pass |
| `drain_activity_queue` → processed 1, failed 0; second run processed 0 | pass |
| Observer against the REAL builders: read passes through, failed write returns its error and logs nothing, create/update/delete → exactly 3 events, correct module/entity/page, 3 outbox rows | 15/15 pass |

The runtime run caught one real defect, now fixed: the event's `completed_at`
was taken when the deferred logger ran, so two actions from the same request
could be logged out of order (create, delete, update). It is now captured at
the moment the write resolves.

All test rows (events, outbox rows, one `work_plan_templates` row) were deleted
after the run — the tables are empty again.

## Phase 3 — daily reports (2026-12-02)

`db/2026-12-02b-daily-reports.sql` (rollback in `db/rollback/`) adds
`employee_daily_reports` — ONE derived row per employee per IST day — and
`rebuild_employee_daily_reports(from, to)`, which aggregates
`employee_activity_events` for the range and upserts on
`(employee_id, report_date)`. Re-running it is a no-op for a day that has not
changed, so it is safe on every cron tick.

What a row holds: actions that day, distinct minutes with activity (capped at
1440), first/last action time, per-module and per-action counts, orders created,
bills created, and failures (events that recorded an error).

Honesty rules (same as Phase 2):

- **Page views never count.** `event_source = 'page_view'` rows are excluded
  from every number in the row, so browsing cannot inflate a day.
- **`active_minutes` is not time spent.** It counts minutes in which at least
  one action completed; a plain save has no measured duration and none is
  invented.
- **Nothing is typed in.** The row is produced only by the SQL function, so it
  cannot drift from the event log it came from.

Wiring:

- `src/lib/reports/daily.ts` — the only JS caller (`rebuildDailyReports`,
  `defaultRebuildWindow` = today + yesterday).
- `/api/cron/activity-drain` drains the outbox AND rebuilds that window in the
  same scheduled run; a rebuild failure is logged to the error log and reported
  in the response, but never fails the drain (the events are already stored).
- `/dashboard/admin/activity` shows the rollup table under the live log, for the
  same date range and filters (capability `audit_log_view`).

Verified against the live database: two events for one employee (one real
action, one page view) rebuilt to `events_total = 1`, `orders_created = 1`,
`active_minutes = 1`, `modules = {"orders":1}` — and a second rebuild returned
the same row instead of inserting another. Test rows were deleted afterwards.

## Next

Phase 3: derive `employee_daily_reports` from these events and reconcile it
against `daily_work_logs`, then report at the phase gate before Phase 4.
