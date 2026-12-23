import { requireCapability } from "@/lib/auth/require-capability";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import { addDaysToDateStr, istDateFromInstant, todayIST } from "@/lib/attendance/ist-date";
import { computeLeaveBalance } from "@/lib/attendance/leave-balance";
import { leaveRequestAttendanceNote } from "@/lib/attendance/day-status";
import { LeaveApprovalRow, type CoverageRow } from "./leave-approval-row";
import { LeaveRequestForm } from "../leave-request-form";
import { LeaveTypesPanel } from "./leave-types-panel";
import { LeaveApproversPanel } from "./leave-approvers-panel";
import { fetchLeaveApprovers, fetchLeaveEvents, fetchLeaveRequests, isMissingSchemaPiece, LEAVE_AUDIT_MIGRATION_HINT } from "../leave-queries";

// 2026-08-12 (round 8): "MD ADMIN KO YE POWER HO KI MERI ABSENCE ME WORK
// KON KAREGA USKO ASSING KARNE PAR AUTO MATIC ROLE ME ACTIN HO JAYE" — the
// MD/Admin side: approve/reject every leave request for the selected
// company, and once approved, assign who covers which store (that
// assignment itself is the access grant — see actions.ts/
// require-capability.ts). Reads via the service-role client for the two
// brand-new tables, same RLS-vs-service-role lesson as every other new
// table this project.
export default async function LeaveAdminPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const admin = await requireCapability("leave_admin");
  const supabase = await createClient();
  const finSupabase = createServiceRoleClient();
  const sp = await searchParams;

  const { data: companies } = await supabase.from("companies").select("id, name, weekly_off_days").in("id", admin.companyIds);
  const selectedCompanyId =
    typeof sp.company === "string" && admin.companyIds.includes(sp.company) ? sp.company : admin.currentCompanyId;

  const today = todayIST();
  const leaveYear = Number(today.slice(0, 4));
  const yearStart = `${leaveYear}-01-01`;
  const yearEnd = `${leaveYear}-12-31`;

  // 2026-10-19 — "pichhli leave jo approve ki hai vo nahi dikh rahi or na hi
  // pending me padi": this list used to select the 2026-10-17 audit columns
  // unconditionally, so on a database where that migration hasn't been run
  // PostgREST failed the whole query and the page rendered "No leave requests
  // for this company yet." over real data. Read through the tolerant helper
  // instead — every request shows either way (see ../leave-queries.ts).
  const [{ rows: requests, audit: auditColumns, error: requestsError, approver: approverColumn }, { data: teamEmployees }, { data: stores }, { data: leaveTypesRaw }, { approvers: currentApprovers, available: approversAvailable, error: approversError }, { data: leaveCalendarHolidays }] = await Promise.all([
    fetchLeaveRequests(finSupabase, { companyId: selectedCompanyId, limit: 100 }),
    supabase.from("employees").select("id, name, date_of_joining").eq("company_id", selectedCompanyId).eq("active", true).order("name"),
    supabase.from("stores").select("id, name").eq("company_id", selectedCompanyId).order("name"),
    // 2026-09-11 (Payroll Phase 2): ALL leave types (including inactive) so
    // the management panel and past-request name lookups both work — only
    // active ones get offered to employees on the request form itself.
    finSupabase
      .from("leave_types")
      .select("id, name, code, paid, annual_accrual_days, accrual_frequency, carry_forward_cap, active")
      .eq("company_id", selectedCompanyId)
      .order("name"),
    // 2026-10-19 — who is currently a leave approver for this company, so the
    // panel below can offer add/remove. Empty when the migration hasn't run.
    fetchLeaveApprovers(finSupabase, selectedCompanyId),
    supabase
      .from("holidays")
      .select("holiday_date")
      .or(`company_id.eq.${selectedCompanyId},company_id.is.null`)
      .gte("holiday_date", yearStart)
      .lte("holiday_date", yearEnd),
  ]);

  // accrual_frequency is a plain `text` column (no DB-level enum), so
  // database.ts types it as bare `string`; cast once here to the app's
  // narrower "Monthly" | "Upfront" union so every consumer below
  // (leaveTypeName, paidLeaveTypes, LeaveTypesPanel) gets the right type.
  const leaveTypes = (leaveTypesRaw ?? []).map((t) => ({
    ...t,
    accrual_frequency: t.accrual_frequency as "Monthly" | "Upfront",
  }));
  const leaveTypeName = new Map(leaveTypes.map((t) => [t.id, t.code ? `${t.name} (${t.code})` : t.name]));

  // Team leave-balance table — one row per active employee, one column per
  // PAID leave type, for the current leave year. Same live-derived
  // convention as the employee's own "My Leave Balance" panel.
  let balanceTable: { employeeId: string; employeeName: string; balances: Map<string, number> }[] = [];
  const paidLeaveTypes = leaveTypes.filter((t) => t.paid && t.active);
  if (paidLeaveTypes.length > 0 && (teamEmployees ?? []).length > 0) {
    const employeeIds = (teamEmployees ?? []).map((e) => e.id);
    const typeIds = paidLeaveTypes.map((t) => t.id);
    const [{ data: adjustmentsRaw }, { data: usedRowsRaw }] = await Promise.all([
      finSupabase
        .from("leave_balance_adjustments")
        .select("employee_id, leave_type_id, adjustment_days")
        .in("employee_id", employeeIds)
        .eq("leave_year", leaveYear)
        .in("leave_type_id", typeIds),
      finSupabase
        .from("attendance")
        .select("employee_id, leave_type_id")
        .in("employee_id", employeeIds)
        .eq("status", "Leave")
        .eq("leave_unpaid", false)
        .in("leave_type_id", typeIds)
        .gte("attendance_date", yearStart)
        .lte("attendance_date", yearEnd),
    ]);
    const adjustmentKey = (empId: string, typeId: string) => `${empId}|${typeId}`;
    const adjustmentByKey = new Map<string, number>();
    for (const a of adjustmentsRaw ?? []) {
      const key = adjustmentKey(a.employee_id, a.leave_type_id);
      adjustmentByKey.set(key, (adjustmentByKey.get(key) ?? 0) + Number(a.adjustment_days));
    }
    const usedByKey = new Map<string, number>();
    for (const r of usedRowsRaw ?? []) {
      if (!r.leave_type_id) continue;
      const key = adjustmentKey(r.employee_id, r.leave_type_id);
      usedByKey.set(key, (usedByKey.get(key) ?? 0) + 1);
    }
    balanceTable = (teamEmployees ?? []).map((e) => {
      const balances = new Map<string, number>();
      for (const t of paidLeaveTypes) {
        const key = adjustmentKey(e.id, t.id);
        balances.set(
          t.id,
          computeLeaveBalance({
            leaveType: { annual_accrual_days: Number(t.annual_accrual_days), accrual_frequency: t.accrual_frequency as "Monthly" | "Upfront" },
            leaveYear,
            asOfDateStr: today,
            joinDate: e.date_of_joining,
            adjustmentDaysTotal: adjustmentByKey.get(key) ?? 0,
            usedDays: usedByKey.get(key) ?? 0,
          })
        );
      }
      return { employeeId: e.id, employeeName: e.name, balances };
    });
  }

  // Requesters might not all be in teamEmployees (e.g. since deactivated,
  // or the request predates a company switch) — resolve names for exactly
  // the employee_ids actually present in the fetched requests.
  const requesterIds = Array.from(
    new Set((requests ?? []).flatMap((r) => [r.employee_id, r.approver_employee_id]).filter((v): v is string => Boolean(v)))
  );
  // 2026-10-17 — "leave approve kisne ki hai kis time par ki hai" + the
  // per-request audit timeline. Deciders/cancellers are resolved by name
  // (they may be a different login than any requester); events are grouped
  // per request for the row's History list.
  const allRequestIds = (requests ?? []).map((r) => r.id);
  const decisionActorIds = Array.from(
    new Set(
      (requests ?? []).flatMap((r) => [r.decided_by_employee_id, r.cancelled_by_employee_id]).filter((v): v is string => Boolean(v))
    )
  );
  // 2026-10-17 — "daily bases par bhi record hona chahiye ki kitne logo ki
  // leave application aayi hai or kitno ki approve hui hai": last 14 days,
  // grouped by the IST day the application ARRIVED (requested_at) with the
  // decision split shown on the same row. Live aggregation, no stored
  // counter — same convention as every other report in this app.
  const recordDays: string[] = [];
  for (let i = 13; i >= 0; i--) recordDays.push(addDaysToDateStr(today, -i));
  const recordStartIso = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
  const dailyRecord = new Map(recordDays.map((d) => [d, { applied: 0, approved: 0, rejected: 0, cancelled: 0 }]));
  // Any of the three timestamps inside the window — NOT just requested_at:
  // a decision made today on an application from three weeks ago must still
  // land in today's Approved/Rejected column ("daily record" is about what
  // happened that day, either side of the workflow). cancelled_at only
  // exists once the 2026-10-17 audit migration has been run, so the query
  // falls back to the two timestamps the workflow always had (the Cancelled
  // column simply stays 0) instead of failing and showing an empty day.
  type DailyRecordRow = {
    requested_at: string;
    status: string;
    decided_at: string | null;
    cancelled_at?: string | null;
  };
  async function loadDailyRecordRows(): Promise<DailyRecordRow[]> {
    const withCancelled = await finSupabase
      .from("leave_requests")
      .select("requested_at, status, decided_at, cancelled_at")
      .eq("company_id", selectedCompanyId)
      .or(`requested_at.gte.${recordStartIso},decided_at.gte.${recordStartIso},cancelled_at.gte.${recordStartIso}`);
    if (!withCancelled.error) return (withCancelled.data ?? []) as unknown as DailyRecordRow[];
    if (!isMissingSchemaPiece(withCancelled.error)) {
      console.error("[leave/admin] daily record read failed", withCancelled.error.message);
      return [];
    }
    const base = await finSupabase
      .from("leave_requests")
      .select("requested_at, status, decided_at")
      .eq("company_id", selectedCompanyId)
      .or(`requested_at.gte.${recordStartIso},decided_at.gte.${recordStartIso}`);
    return (base.data ?? []) as unknown as DailyRecordRow[];
  }
  // 2026-10-17 — "admin ko notification dikhta rahna chahiye ki ye bande
  // itni itni date ko leave par hai" — the ON LEAVE board: today + next 7
  // days, one row per date, every approved (not cancelled) employee whose
  // window covers it. This is the standing "don't mark them present" view.
  const boardEnd = addDaysToDateStr(today, 7);
  const approvedIds = (requests ?? []).filter((r) => r.status === "Approved").map((r) => r.id);

  // 2026-12-23 (speed) — all of the reads below depend only on `requests`
  // (already fetched above), so they run in ONE batch instead of six serial
  // round-trips. Decider names are awaited inside the same batch.
  const [
    { data: requesters },
    [{ rows: eventsRaw, available: eventsAvailable }, { data: decisionActors }],
    recentRequests,
    { data: onLeaveRequests },
    { data: coverageRaw },
  ] = await Promise.all([
    requesterIds.length > 0
      ? supabase.from("employees").select("id, name").in("id", requesterIds)
      : Promise.resolve({ data: [] as { id: string; name: string }[] }),
    Promise.all([
      fetchLeaveEvents(finSupabase, allRequestIds),
      decisionActorIds.length > 0
        ? supabase.from("employees").select("id, name").in("id", decisionActorIds)
        : Promise.resolve({ data: [] as { id: string; name: string }[] }),
    ]),
    loadDailyRecordRows(),
    finSupabase
      .from("leave_requests")
      .select("employee_id, from_date, to_date, leave_type_id")
      .eq("company_id", selectedCompanyId)
      .eq("status", "Approved")
      .lte("from_date", boardEnd)
      .gte("to_date", today),
    approvedIds.length > 0
      ? finSupabase
          .from("leave_coverage_assignments")
          .select("id, leave_request_id, covering_employee_id, store_id, from_date, to_date")
          .in("leave_request_id", approvedIds)
      : Promise.resolve({ data: [] as { id: string; leave_request_id: string; covering_employee_id: string; store_id: string; from_date: string; to_date: string }[] }),
  ]);

  const requesterName = new Map((requesters ?? []).map((e) => [e.id, e.name]));
  const decisionActorName = new Map((decisionActors ?? []).map((e) => [e.id, e.name]));
  const eventsByRequest = new Map<string, { id: string; event_type: string; actor_name: string | null; event_at: string; details: string | null }[]>();
  for (const ev of eventsRaw ?? []) {
    const list = eventsByRequest.get(ev.leave_request_id) ?? [];
    list.push({
      id: ev.id,
      event_type: ev.event_type,
      actor_name: ev.actor_employee_id ? decisionActorName.get(ev.actor_employee_id) ?? null : null,
      event_at: ev.event_at,
      details: ev.details,
    });
    eventsByRequest.set(ev.leave_request_id, list);
  }

  for (const r of recentRequests ?? []) {
    const key = istDateFromInstant(r.requested_at);
    const bucket = dailyRecord.get(key);
    if (bucket) bucket.applied += 1;
    if (r.decided_at) {
      const dKey = istDateFromInstant(r.decided_at);
      const dBucket = dailyRecord.get(dKey);
      if (dBucket && r.status === "Approved") dBucket.approved += 1;
      if (dBucket && r.status === "Rejected") dBucket.rejected += 1;
    }
    if (r.cancelled_at) {
      const cKey = istDateFromInstant(r.cancelled_at);
      const cBucket = dailyRecord.get(cKey);
      if (cBucket) cBucket.cancelled += 1;
    }
  }

  const boardDays: { date: string; isToday: boolean; people: { name: string; typeName: string | null }[] }[] = [];
  for (let d = today; d <= boardEnd; d = addDaysToDateStr(d, 1)) {
    boardDays.push({
      date: d,
      isToday: d === today,
      people: (onLeaveRequests ?? [])
        .filter((r) => r.from_date <= d && r.to_date >= d)
        .map((r) => ({
          name: requesterName.get(r.employee_id) ?? "—",
          typeName: r.leave_type_id ? leaveTypeName.get(r.leave_type_id) ?? null : null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
  }

  const coveringIds = Array.from(new Set((coverageRaw ?? []).map((c) => c.covering_employee_id)));
  const coverageStoreIds = Array.from(new Set((coverageRaw ?? []).map((c) => c.store_id)));
  const [{ data: coveringEmployees }, { data: coverageStores }] = await Promise.all([
    coveringIds.length > 0 ? supabase.from("employees").select("id, name").in("id", coveringIds) : Promise.resolve({ data: [] as { id: string; name: string }[] }),
    coverageStoreIds.length > 0 ? supabase.from("stores").select("id, name").in("id", coverageStoreIds) : Promise.resolve({ data: [] as { id: string; name: string }[] }),
  ]);
  const coveringEmployeeName = new Map((coveringEmployees ?? []).map((e) => [e.id, e.name]));
  const coverageStoreName = new Map((coverageStores ?? []).map((s) => [s.id, s.name]));
  const coverageByRequest = new Map<string, CoverageRow[]>();
  for (const c of coverageRaw ?? []) {
    const list = coverageByRequest.get(c.leave_request_id) ?? [];
    list.push({
      id: c.id,
      covering_employee_name: coveringEmployeeName.get(c.covering_employee_id) ?? "—",
      store_name: coverageStoreName.get(c.store_id) ?? "—",
      from_date: c.from_date,
      to_date: c.to_date,
    });
    coverageByRequest.set(c.leave_request_id, list);
  }

  // Pending first (needs action), then everything else newest-first
  // (already the query's own order).
  const sorted = [...(requests ?? [])].sort((a, b) => {
    if (a.status === "Pending" && b.status !== "Pending") return -1;
    if (a.status !== "Pending" && b.status === "Pending") return 1;
    return 0;
  });

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-slate-900">✋ Leave Approvals</h1>
      </div>

      <form method="get" className="mb-6 flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-500">Company</label>
          <select name="company" defaultValue={selectedCompanyId} className={selectClass}>
            {(companies ?? []).map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>
        <button type="submit" className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-600">
          View
        </button>
      </form>

      {/* 2026-10-20 — "kisi employee ki khud admin apsent application dale to vo
          option bhi hona chahiye": MD/Admin can file an absence application FOR
          any active employee of the selected company (an employee who is
          already away can't fill the form himself). Same form component as the
          employee screen — picking an employee just switches whose name the
          request is saved under, plus the optional "approve immediately". */}
      <details className="mb-6 rounded-xl border border-sky-200 bg-sky-50/60 p-4">
        <summary className="cursor-pointer text-sm font-semibold text-sky-900">
          📝 File a leave application for an employee
        </summary>
        <p className="mt-1 text-xs text-sky-800">
          File this absence application on the employee&apos;s behalf — the request is created under their name, and after
          approval their Attendance is marked &quot;Leave&quot;. Tick &quot;Approve immediately&quot; to mark attendance right now.
        </p>
        <div className="mt-3">
          <LeaveRequestForm
            today={today}
            leaveTypes={leaveTypes.filter((t) => t.active).map((t) => ({ id: t.id, name: t.name, code: t.code, paid: t.paid }))}
            employees={(teamEmployees ?? []).filter((e) => e.id !== admin.id).map((e) => ({ id: e.id, name: e.name }))}
            selfName={admin.name}
          />
        </div>
      </details>

      <div className="mb-6 grid grid-cols-1 gap-3 lg:grid-cols-2">
        {/* 2026-10-17 — ON LEAVE board (today + next 7 days): the standing
            "kaun kis tareekh ko leave par hai" view an admin keeps open
            while marking attendance. */}
        <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-4">
          <p className="mb-2 text-sm font-semibold text-amber-800">🟡 On Leave — today & upcoming (7 days)</p>
          <div className="space-y-1.5">
            {boardDays.map((d) => (
              <div key={d.date} className="flex items-start gap-2 text-xs">
                <span
                  className={`w-24 shrink-0 font-medium ${
                    d.isToday ? "text-amber-800" : d.people.length > 0 ? "text-slate-700" : "text-slate-400"
                  }`}
                >
                  {d.date}
                  {d.isToday && <span className="ml-1 rounded bg-amber-200 px-1 text-[10px]">TODAY</span>}
                </span>
                <span className={d.people.length > 0 ? "text-slate-700" : "text-slate-300"}>
                  {d.people.length > 0
                    ? d.people
                        .map((p) => `${p.name}${p.typeName ? ` (${p.typeName})` : ""}`)
                        .join(", ")
                    : "— everyone present (no approved leave)"}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* 2026-10-17 — daily record: kitne application aayi / kitni
            approved — one row per day, last 14 days. */}
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="mb-2 text-sm font-semibold text-slate-700">📅 Daily Leave Record (last 14 days)</p>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-slate-400">
                  <th className="py-1 pr-3">Day</th>
                  <th className="px-2 text-right">Applied</th>
                  <th className="px-2 text-right">Approved</th>
                  <th className="px-2 text-right">Rejected</th>
                  <th className="px-2 text-right">Cancelled</th>
                </tr>
              </thead>
              <tbody>
                {recordDays
                  .slice()
                  .reverse()
                  .map((d) => {
                    const row = dailyRecord.get(d)!;
                    return (
                      <tr key={d} className={`border-t border-slate-100 ${d === today ? "bg-amber-50/60" : ""}`}>
                        <td className="py-1 pr-3 font-medium text-slate-700">
                          {d}
                          {d === today && <span className="ml-1 rounded bg-amber-200 px-1 text-[10px]">TODAY</span>}
                        </td>
                        <td className="px-2 text-right font-semibold text-slate-800">{row.applied}</td>
                        <td className="px-2 text-right text-green-700">{row.approved}</td>
                        <td className="px-2 text-right text-red-600">{row.rejected}</td>
                        <td className="px-2 text-right text-slate-500">{row.cancelled}</td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[11px] text-slate-400">
            Counts are by the day the application arrived / the decision was made (IST).
          </p>
        </div>
      </div>

      {/* 2026-10-19 — "leave request nahi dikh rahi": the empty state below
          used to be shown even when the query itself had failed (missing
          2026-10-17 audit columns), which is exactly how approved and
          pending requests went invisible. Now a real failure says so, and a
          missing-migration read explains itself. */}
      {requestsError && (
        <p className="mb-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          Could not load leave requests: {requestsError}
        </p>
      )}
      {!requestsError && !(auditColumns && eventsAvailable) && (
        <p className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          {LEAVE_AUDIT_MIGRATION_HINT}
        </p>
      )}

      <div className="space-y-3">
        {sorted.map((r) => (
          <LeaveApprovalRow
            key={r.id}
            requestId={r.id}
            employeeName={requesterName.get(r.employee_id) ?? "—"}
            fromDate={r.from_date}
            toDate={r.to_date}
            reason={r.reason}
            status={r.status}
            requestedAt={r.requested_at}
            decisionRemark={r.decision_remark}
            decidedByName={r.decided_by_employee_id ? decisionActorName.get(r.decided_by_employee_id) ?? null : null}
            decidedAt={r.decided_at}
            approverName={r.approver_employee_id ? requesterName.get(r.approver_employee_id) ?? null : null}
            cancelledAt={r.cancelled_at}
            cancelledRemark={r.cancelled_remark}
            appliedLat={r.applied_lat}
            appliedLng={r.applied_lng}
            events={eventsByRequest.get(r.id) ?? []}
            today={today}
            leaveTypeName={r.leave_type_id ? leaveTypeName.get(r.leave_type_id) ?? null : null}
            attendanceNote={leaveRequestAttendanceNote({
              status: r.status,
              fromDate: r.from_date,
              toDate: r.to_date,
              weeklyOffDays:
                ((companies ?? []).find((c) => c.id === selectedCompanyId)?.weekly_off_days as number[] | undefined) ?? [0],
              holidayDates: new Set((leaveCalendarHolidays ?? []).map((h) => h.holiday_date)),
            })}
            employees={teamEmployees ?? []}
            stores={stores ?? []}
            coverage={coverageByRequest.get(r.id) ?? []}
          />
        ))}
        {sorted.length === 0 && (
          <p className="rounded-xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400">No leave requests for this company yet.</p>
        )}
      </div>

      {balanceTable.length > 0 && (
        <div className="mt-6 rounded-xl border border-slate-200 bg-white p-4">
          <p className="mb-3 text-sm font-semibold text-slate-700">📊 Team Leave Balances — {leaveYear}</p>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-slate-400">
                  <th className="py-1 pr-3">Employee</th>
                  {paidLeaveTypes.map((t) => (
                    <th key={t.id} className="px-2">{t.code ?? t.name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {balanceTable.map((row) => (
                  <tr key={row.employeeId} className="border-t border-slate-100">
                    <td className="py-1.5 pr-3 font-medium text-slate-800">{row.employeeName}</td>
                    {paidLeaveTypes.map((t) => {
                      const bal = row.balances.get(t.id) ?? 0;
                      return (
                        <td key={t.id} className={`px-2 ${bal > 0 ? "text-green-700" : "text-red-600"}`}>
                          {bal}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="mt-6">
        <LeaveApproversPanel
          companyId={selectedCompanyId}
          employees={(teamEmployees ?? []).map((e) => ({ id: e.id, name: e.name }))}
          approvers={currentApprovers}
          // 2026-10-20 — both halves of the 2026-10-19 migration are needed:
          // the assignments table AND leave_requests.approver_employee_id.
          available={approversAvailable && approverColumn}
          error={approversError}
        />
      </div>

      <div className="mt-6">
        <LeaveTypesPanel leaveTypes={leaveTypes} employees={teamEmployees ?? []} currentYear={leaveYear} />
      </div>
    </div>
  );
}

const selectClass =
  "rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500";
