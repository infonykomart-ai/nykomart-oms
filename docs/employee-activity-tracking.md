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
   routes; `.github/workflows/activity-drain.yml` calls
   `GET /api/cron/activity-drain` with `Authorization: Bearer $CRON_SECRET`
   every 10 minutes. `vercel.json` also lists it once a day as a fallback —
   the host is on the Vercel Hobby plan, which rejects sub-daily crons and
   fails the whole deployment, so the 10-minute clock lives in Actions.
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

## Phase 4 — task sessions + auto-tasks (2026-12-02)

Two migrations, both with rollback in `db/rollback/`:

- `db/2026-12-02c-task-sessions.sql` — `task_sessions`, `task_status_history`,
  `start_task_session` / `pause_task_session` / `resume_task_session` /
  `close_task_session`, `cancel_task` / `reopen_task`, and the trigger that keeps
  a task's status changes in history. Sessions are the ONLY source of measured
  time; `time_spent_seconds` and `tasks_completed` on the daily roll-up are sums
  of those sessions, never hand-typed.
- `db/2026-12-02d-auto-tasks.sql` — `sync_auto_tasks()`, which turns real
  records into tasks: a vendor invoice awaiting finance, a return awaiting
  approval, an order on hold and low stock. One vendor invoice is ONE finance
  task (grouped on company + party + vendor invoice no; no invoice number falls
  back to per-bill), and `uniq_tasks_source` on
  `(company_id, source_table, source_id)` means re-running the sync updates
  nothing twice.

### Acceptance record

| Check | Result |
|---|---|
| Migrations applied to `coowiuszsjxtnfismmfw` (Postgres 17), rollback present | yes |
| Start → pause → resume → done produces session rows + status history | pass |
| Timer close: task `Done`, `open_session = 0`, 1 session, `time_spent = 180s` | pass, **rolled back** (no done task left behind) |
| Cancel / Reopen on the task screen (same `cancel_task()` path as "assigned by me") | pass |
| `sync_auto_tasks()` live run | `created 1, completed 10, skipped 7` |
| Second sync run for the same vendor invoice | no duplicate task (1 task: "Vendor invoice 06 · M/s RUKSAR BANO · 10 bills · ₹53,571.00 awaiting finance approval") |
| `daily_work_logs` rebuild exposes task time / tasks done | columns land on the activity daily table (Task time, Tasks done) |
| Finance guard `checkPostAmount()` (`src/lib/ledger/post-amount.ts`) | 11 unit tests pass |
| Bill sheet/statement numbers: Type/Size = order size, Sq Ft = area, one shared `computePurchaseBillSheet()` | pass (invoice 343: gross ₹26,735.79, purchase % 15.1%) |

### The daily report line is short, everywhere

`src/lib/reports/short-text.ts` (`shortReportText()`, `REPORT_TEXT_MAX = 90`)
is the single way a saved `daily_work_logs.description` is printed: it collapses
whitespace and cuts on a word boundary with `…`. The FULL text is only kept in
the row's `title` (hover) and in the edit form's textarea — never as the
visible line. Wired at all seven render points: employee daily report history
(`attendance/page.tsx`), admin log list and admin report card
(`attendance/admin/page.tsx`), pending-work panel, incomplete/carry-forward
list and its confirm preview, and the form's saved line.

Audited the print/export paths at the same time — none of them can leak a full
description:

| Path | What it reads | Can it print a full description? |
|---|---|---|
| Biometric / month-summary / periodic reports (`PrintArea`, `ExportBar`) | attendance and punch columns from `monthly-report` | no — they never select the work description |
| Performance report (`build-performance-report.ts`, `kpi.ts`) | `LOG_COLS` = ids, status, qty, minutes, seconds | no — `description` is not selected |
| Weekly backup PDF (`work_description`) | `purchase_bills.work_description` | no — a different table's own field |
| Crons / digests (`activity-drain`, leave/overdue digest) | events and roll-up counts | no — no daily report text |
| Cron `/api/cron/activity-drain` | `*/10 * * * *` in `.github/workflows/activity-drain.yml`, plus a daily entry in `vercel.json` | no — Hobby crons cannot run sub-daily, so Actions holds the 10-minute schedule |

### Checks

- `npm test`: 660 tests pass (9 of them new in
  `src/lib/reports/short-text.test.ts`).
- `tsc --noEmit` 0, `eslint` 0 on the touched files.

### Known limits

- The timer-close check was rolled back on purpose, so the live DB still has no
  `Done` task from testing.
- The auto-task explanation stays long in `tasks.description`; it is shortened on
  screen only, so the task screen still shows the full sentence.
- `time_spent_seconds` is 0 for a task nobody started — no time is invented for
  a task that was never timed.

## Phase 5 — work sessions + attendance breaks (2026-12-04a)

`db/2026-12-04a-work-sessions-and-attendance-breaks.sql` (rollback in
`db/rollback/`) adds the two things the Phase 1 audit found missing entirely:

- `employee_work_sessions` — one row per login per TAB (`session_key` from the
  same per-tab key the page-view tracker uses), `last_seen_at` refreshed by a
  60-second heartbeat while the tab is visible. A tab that vanishes ends at its
  LAST heartbeat, never at the moment someone notices: that is the missing-logout
  recovery, and the silence after it is not work.
- `attendance_breaks` — one row per Break → Resume, at most one OPEN break per
  employee (partial unique index), so a double click or a second tab cannot open
  two breaks. Punching out CLOSES an open break automatically.

Worked time is derived, never stored: `src/lib/attendance/work-session.ts`
unions the session spans (two tabs open at once = ONE stretch of work), unions
the break spans, keeps only the break time that falls INSIDE a session, and
subtracts it, floored at 0. An approved leave day is 0
worked seconds; a day with no sessions is "No sessions", not "0 hours of work".

Wiring: the heartbeat client (`src/components/attendance/work-session-heartbeat.tsx`,
mounted once in `dashboard/layout.tsx`) posts to
`/api/attendance/session` (start / heartbeat / end). Logout sends the `end`
beacon; `GET /api/cron/activity-drain` calls `close_stale_work_sessions()`
every 10 minutes, which ends an idle session at its last heartbeat with reason
`idle`. The attendance page shows "Worked today" = sessions − breaks, with the
count of sessions that ended without a logout, and a ☕ Break / ▶ Resume
button next to Punch In/Out.

### Checks

- `src/lib/attendance/work-session.test.ts` — 11 arithmetic cases (two tabs,
  crashed tab, stale, break subtraction, break longer than the session, open
  break, overlapping breaks, leave, empty day, midnight split, touching spans,
  clock skew, unreadable timestamps).
- `src/lib/attendance/activity-scenarios.test.ts` — the 20 login/logout/break/
  leave/midnight/idle scenarios the Phase 1 plan lists, through the real
  functions.

## Phase 6 — productivity, like for like (2026-12-04b)

`src/lib/reports/productivity.ts` + the screen at `/dashboard/reports/productivity`
(linked from Performance & KPIs). The Phase 6 gate — comparable tasks only, no
trend under 5 samples, cancelled work excluded — is enforced in the library, not
in the page:

- a task's category is its comparison key, so a Rug 4x6 and a kurti order are
  never averaged together;
- worked seconds = `time_spent_seconds − break_seconds` (Phase 5), floored at 0,
  so a long lunch cannot look like output;
- under `MIN_SAMPLES = 5` completed tasks the row prints **insufficient data**
  and no trend is shown; a trend also needs the previous period at 5 samples;
- a cancelled task is excluded and counted on screen; an unmeasured task (0
  seconds) is excluded too instead of dragging the average down.

Last 7 IST days against the 7 before them — the gate's own window.

### Checks

- `src/lib/reports/productivity.test.ts` — 7 tests, including the hand-checked
  example: 7 rugs totalling 2640s → average 377s, and no trend without a
  previous period.

## Phase 7 — whose data, and the file is the screen (2026-12-04c)

- `src/lib/activity/scope.ts` is the ONE normalisation for the admin Activity
  Log, its CSV export and the employee view. It always carries the caller's
  company ids, so no filter — including an employee id typed into the URL — can
  widen the scope.
- The employee view forces the employee id to the signed-in employee
  (`employeeActivityQuery`), so a URL id is overwritten, never trusted.
- **Exports match the screen structurally:** `/api/activity/export` and
  `/dashboard/admin/activity` both call `normalizeActivityQuery()` with the same
  query string, the same company scope and the same 300-row limit. The CSV link
  on the page is that exact query string; turning the page's filters into 1,000
  rows in the file is not possible without changing the code.
- The employee's own numbers appear on `/dashboard/attendance` ("Worked today"),
  scoped to their own id server-side.

### Checks

- `src/lib/activity/scope.test.ts` — 7 tests: employee isolation, no widening
  through a filter, malformed ids ignored, reversed range collapsed, bad dates
  falling back to today, the export equalling the screen, the CSV link carrying
  only the filters used.

## Phase 8 — the scenario gate, and how to deploy it

- The 20 scenarios are run by `src/lib/attendance/activity-scenarios.test.ts`
  through the real functions the database and the screens use. Honest scope:
  they prove the arithmetic and the scoping; they do not press buttons in a
  browser.
- Regression guard: `npm test` also covers the existing attendance/task/report
  suites, so a change here cannot quietly break them.

### Deployment checklist (in order)

1. **Back up:** full `pg_dump` (schema + data) of project
   `coowiuszsjxtnfismmfw`, kept outside the repo, with the restore command
   recorded.
2. **Apply the migrations** in Admin → Database / Migration Status order (or the
   Supabase SQL editor), one at a time and in this order:
   `db/2026-12-02a-activity-events.sql` → `2026-12-02b-daily-reports.sql` →
   `2026-12-02c-task-sessions.sql` → `2026-12-02d-auto-tasks.sql` →
   `2026-12-02g-task-breaks.sql` → **`2026-12-04a-work-sessions-and-attendance-breaks.sql`**.
3. **Confirm each one really ran** (never trust a "DONE"): the Migration
   Status page lists `employee_work_sessions` + `attendance_breaks` probes as
   applied, and `select to_regclass('employee_work_sessions');` returns the table.
4. **Deploy the app** (Vercel production + the Git push that triggers it) and
   open `/dashboard/attendance` as an employee: Punch In, ☕ Break, ▶ Resume,
   Punch Out — "Worked today" equals sessions − breaks.
5. **Check the crons:** `/api/cron/activity-drain` returns
   `idleSessionsClosed` and a `daily` block; `/api/activity/export?...` downloads
   the same rows the Activity Log shows.
6. **Rollback plan, if any step misbehaves:** deploy the previous commit
   (Vercel → Promote the earlier deployment) and run
   `db/rollback/2026-12-04a-work-sessions-and-attendance-breaks-down.sql`,
   which removes only the trigger, the seven functions and the two tables —
   `attendance`, `tasks` and every earlier activity table are untouched. No
   data in an existing table was altered by 2026-12-04a, so the rollback loses
   only session/break rows collected after it was applied (export them first
   with `copy (select * from employee_work_sessions) to stdout csv header` if
   they must be kept).

### Known limits

- The 20 scenarios are proven at the function level, not in a browser.
- A missing logout is recovered at the last heartbeat, so a session's true end
  is never known: the figure is honest, not exact.
- The admin Activity Log's department filter is not exposed yet; company scope
  and the employee/module/date/action filters are.
- Reconciliation reads sessions and breaks on demand; there is no stored
  per-day session table to reconcile against yet (the daily report keeps its own
  task/break columns from Phase 5 of 2026-12-02g).

## Next

Phase 5, 6, 7 and 8 are delivered as above. The remaining work is real-use
tuning: department-scoped manager views, and a stored per-day session summary
if the read-time reconciliation ever gets slow.
