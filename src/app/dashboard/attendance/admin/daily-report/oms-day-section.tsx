// 2026-12-08 — the automatic OMS work report for the day, shown INSIDE the
// attendance Daily Report (one screen, one date filter). It answers "employee
// ne aaj kya kiya" in OMS terms: orders updated/created per store and in
// dollars, purchase bills with their bill numbers and which went to Finance,
// invoices with PO refs, bookings, tracking and weight/dimension updates —
// built from the recorded server actions, with the employee's previous active
// days as the improvement baseline.
//
// Nothing is typed in by hand, page views never count, and the date/company/
// employee scope come from the same filters as the attendance report above
// (so the two halves of the page always describe the same day and scope).
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { addDaysToDateStr, istDayOfWeek, todayIST } from "@/lib/attendance/ist-date";
import { buildOmsDailyReport, type EmployeeOmsDay, type OmsDayMetrics } from "@/lib/reports/oms-daily";

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const IST_LOCALE = { timeZone: "Asia/Kolkata", hour12: false } as const;

type SP = { [key: string]: string | string[] | undefined };

function one(value: string | string[] | undefined): string {
  return typeof value === "string" ? value : "";
}

function list(value: string | string[] | undefined): string[] {
  return one(value)
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

function timeHM(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString("en-IN", { ...IST_LOCALE, hour: "2-digit", minute: "2-digit" });
}

function formatISTDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", year: "numeric", month: "short", day: "numeric" });
}

function minutesText(minutes: number): string {
  if (minutes <= 0) return "—";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function money(value: number): string {
  return `$${value.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
}

function rupees(value: number): string {
  return `₹${value.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
}

/** "+40% vs 6-day avg" / "new" / "—". */
function Delta({ current, baseline, label }: { current: number; baseline: number | undefined; label: string }) {
  if (baseline === undefined || baseline <= 0) {
    if (current > 0) return <span className="text-[11px] text-emerald-600">new this period</span>;
    return <span className="text-[11px] text-slate-400">—</span>;
  }
  const pct = Math.round(((current - baseline) / baseline) * 100);
  if (pct === 0) return <span className="text-[11px] text-slate-400">same as {label}</span>;
  const up = pct > 0;
  return (
    <span className={`text-[11px] font-medium ${up ? "text-emerald-600" : "text-rose-600"}`}>
      {up ? "▲" : "▼"} {Math.abs(pct)}% vs {label}
    </span>
  );
}

function Metric({
  label,
  value,
  current,
  baseline,
  baselineLabel,
  hint,
}: {
  label: string;
  value: string;
  current: number;
  baseline: number | undefined;
  baselineLabel: string;
  hint?: string;
}) {
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-2.5">
      <div className="text-[10px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-0.5 text-lg font-semibold text-slate-900">{value}</div>
      <div className="mt-0.5">
        <Delta current={current} baseline={baseline} label={baselineLabel} />
      </div>
      {hint ? <div className="mt-0.5 text-[10px] text-slate-400">{hint}</div> : null}
    </div>
  );
}

function ListLine({ label, items, empty = "—" }: { label: string; items: string[]; empty?: string }) {
  const shown = items.slice(0, 10);
  return (
    <div className="flex gap-2 text-xs">
      <span className="w-28 shrink-0 text-slate-500">{label}</span>
      <span className="text-slate-800">
        {shown.length === 0 ? empty : shown.join(", ")}
        {items.length > shown.length ? ` +${items.length - shown.length} more` : ""}
      </span>
    </div>
  );
}

function EmployeeCard({ row }: { row: EmployeeOmsDay }) {
  const c = row.current;
  const b = row.baseline;
  const baselineLabel = b ? `${b.days}-day avg` : "previous days";
  const bv = (key: keyof OmsDayMetrics) => (b ? b[key] : undefined);

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 pb-3">
        <div>
          <h3 className="text-base font-semibold text-slate-900">{row.name}</h3>
          <p className="text-xs text-slate-500">{row.designation || "—"}</p>
        </div>
        <div className="text-right text-xs text-slate-600">
          <div>
            <span className="text-slate-400">Login</span> <strong>{timeHM(c.loginAt)}</strong>
            <span className="mx-1 text-slate-300">→</span>
            <span className="text-slate-400">Last seen</span> <strong>{timeHM(c.lastSeenAt)}</strong>
          </div>
          <div className="mt-0.5">
            <span className="text-slate-400">Active</span> <strong>{minutesText(c.activeMinutes)}</strong>
            <span className="text-slate-400"> ({c.activeMinutes} min with an action)</span>
          </div>
        </div>
      </div>

      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Metric
          label="Orders updated"
          value={String(c.ordersUpdated)}
          current={c.ordersUpdated}
          baseline={bv("ordersUpdated")}
          baselineLabel={baselineLabel}
        />
        <Metric
          label="Orders created"
          value={String(c.ordersCreated)}
          current={c.ordersCreated}
          baseline={bv("ordersCreated")}
          baselineLabel={baselineLabel}
        />
        <Metric
          label="Order value touched"
          value={money(c.orderUsd)}
          current={c.orderUsd}
          baseline={bv("orderUsd")}
          baselineLabel={baselineLabel}
          hint="USD of the orders created/updated"
        />
        <Metric
          label="Purchase bills entered"
          value={String(c.purchaseBills)}
          current={c.purchaseBills}
          baseline={bv("purchaseBills")}
          baselineLabel={baselineLabel}
          hint={c.purchaseBillValue > 0 ? rupees(c.purchaseBillValue) : undefined}
        />
        <Metric
          label="Sent to Finance"
          value={String(c.sentToFinance)}
          current={c.sentToFinance}
          baseline={bv("sentToFinance")}
          baselineLabel={baselineLabel}
        />
        <Metric
          label="Invoices created"
          value={String(c.invoices)}
          current={c.invoices}
          baseline={bv("invoices")}
          baselineLabel={baselineLabel}
          hint={c.poRefs.length > 0 ? `${c.poRefs.length} PO ref(s)` : undefined}
        />
        <Metric
          label="Courier bookings"
          value={String(c.bookings)}
          current={c.bookings}
          baseline={bv("bookings")}
          baselineLabel={baselineLabel}
        />
        <Metric
          label="Tracking updates"
          value={String(c.trackingUpdates)}
          current={c.trackingUpdates}
          baseline={bv("trackingUpdates")}
          baselineLabel={baselineLabel}
          hint={`${c.weightDimUpdates} weight/dimension update(s)`}
        />
      </div>

      <div className="mt-3 space-y-1 rounded-lg bg-slate-50 p-2.5">
        <ListLine
          label="Stores touched"
          items={c.stores.map((s) => `${s.name} (${s.orders})`)}
          empty="No store order touched"
        />
        <ListLine
          label="Parties billed"
          items={c.parties.map((p) => `${p.name} (${p.bills})`)}
          empty="No purchase bill entered"
        />
        <ListLine label="Bill numbers" items={c.purchaseBillNos} empty="No purchase bill entered" />
        {c.missingBillNos.length > 0 ? (
          <div className="flex gap-2 text-xs">
            <span className="w-28 shrink-0 text-slate-500">Missing bill no.</span>
            <span className="font-medium text-rose-700">
              {c.missingBillNos.length} bill(s) without a number ({c.missingBillNos.join(", ")})
            </span>
          </div>
        ) : null}
        <ListLine label="Invoice nos" items={c.invoiceNos} empty="No invoice created" />
        <ListLine label="PO refs" items={c.poRefs} empty="—" />
      </div>
    </section>
  );
}

export async function OmsDaySection({ searchParams }: { searchParams: Promise<SP> }) {
  const authed = await requireCapability("attendance_admin");
  const sp = await searchParams;
  const today = todayIST();
  const rawDate = one(sp.date);
  const date = DATE_SHAPE.test(rawDate) ? rawDate : today;

  // Same scope as the attendance report: never wider than the user's companies,
  // narrowed further by the "Few Company"/"Few Employee" filters when set.
  const requestedCompanies = list(sp.companyIds);
  const companyIds =
    requestedCompanies.length > 0
      ? authed.companyIds.filter((id) => requestedCompanies.includes(id))
      : authed.companyIds;
  const employeeIds = list(sp.employeeIds);

  const db = createServiceRoleClientUnchecked();
  const report = await buildOmsDailyReport(db, {
    companyIds,
    date,
    employeeIds: employeeIds.length > 0 ? employeeIds : null,
  });

  // 2026-12-12 — a Sunday (or a declared holiday) has no OMS work to show. The
  // empty state must say that plainly instead of the amber "nothing was
  // recorded" warning, which read like a missing report.
  const [{ data: companyRows }, { data: holidayRows }] = await Promise.all([
    companyIds.length ? db.from("companies").select("id, weekly_off_days").in("id", companyIds) : Promise.resolve({ data: [] }),
    companyIds.length
      ? db
          .from("holidays")
          .select("company_id")
          .or(`company_id.is.null,company_id.in.(${companyIds.join(",")})`)
          .eq("holiday_date", date)
      : Promise.resolve({ data: [] }),
  ]);
  const dow = istDayOfWeek(date);
  const companiesWithOff = (companyRows ?? []).filter((c) =>
    (((c as { weekly_off_days: number[] | null }).weekly_off_days ?? []) as number[]).map(Number).includes(dow)
  );
  const allCompaniesOff = (companyRows ?? []).length > 0 && companiesWithOff.length === (companyRows ?? []).length;
  const isHoliday = (holidayRows ?? []).length > 0;
  const weekdayName = new Date(`${date}T12:00:00+05:30`).toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "long",
  });
  const offLabel = isHoliday ? "Holiday" : allCompaniesOff ? "Weekly off" : null;

  const totals = report.employees.reduce(
    (acc, row) => ({
      ordersUpdated: acc.ordersUpdated + row.current.ordersUpdated,
      ordersCreated: acc.ordersCreated + row.current.ordersCreated,
      orderUsd: acc.orderUsd + row.current.orderUsd,
      bills: acc.bills + row.current.purchaseBills,
      finance: acc.finance + row.current.sentToFinance,
      invoices: acc.invoices + row.current.invoices,
      bookings: acc.bookings + row.current.bookings,
      tracking: acc.tracking + row.current.trackingUpdates,
    }),
    { ordersUpdated: 0, ordersCreated: 0, orderUsd: 0, bills: 0, finance: 0, invoices: 0, bookings: 0, tracking: 0 }
  );

  return (
    <section className="space-y-4 px-4 pb-8 md:px-6">
      <div className="border-t border-slate-200 pt-5">
        <h2 className="text-lg font-semibold text-slate-900">🧾 OMS Work Report — {date}</h2>
        <p className="mt-1 max-w-3xl text-sm text-slate-500">
          Automatic, from the same date/company/employee filters above — built from the actions recorded in the OMS
          for {date}. Orders (store + dollar value), purchase bills and bill numbers, Finance sends, invoices and POs,
          bookings, tracking and weight/dimension updates, with the change against the previous working days.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {[
          { label: "Employees with activity", value: String(report.employees.length) },
          { label: "Orders updated / created", value: `${totals.ordersUpdated} / ${totals.ordersCreated}` },
          { label: "Order value touched", value: money(totals.orderUsd) },
          { label: "Purchase bills entered", value: String(totals.bills) },
          { label: "Sent to Finance", value: String(totals.finance) },
          { label: "Invoices created", value: String(totals.invoices) },
          { label: "Courier bookings", value: String(totals.bookings) },
          { label: "Tracking updates", value: String(totals.tracking) },
        ].map((card) => (
          <div key={card.label} className="rounded-lg border border-slate-200 bg-white p-3">
            <div className="text-[11px] uppercase tracking-wide text-slate-500">{card.label}</div>
            <div className="mt-1 text-xl font-semibold text-slate-900">{card.value}</div>
          </div>
        ))}
      </div>

      {report.employees.length === 0 ? (
        offLabel ? (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">
            <strong>
              {weekdayName}, {date} — {offLabel}.
            </strong>{" "}
            No OMS work is expected on this day, so no daily report is missing.
          </div>
        ) : (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
            No employee OMS activity was recorded for {date}. Pick another date above, or make sure the activity
            capture migration is applied. New actions appear here automatically — nothing is typed in.
          </div>
        )
      ) : (
        <div className="space-y-4">
          {report.employees.map((row) => (
            <EmployeeCard key={row.employeeId} row={row} />
          ))}
        </div>
      )}

      <p className="text-[11px] text-slate-400">
        {report.idleEmployees > 0
          ? `${report.idleEmployees} employee(s) had no recorded action on this date and are not listed. `
          : ""}
        Login/last seen come from the session heartbeat; active time counts minutes with at least one saved action,
        not a guessed timer. Page views never count as work. Baseline is the employee&apos;s previous active days from{" "}
        {formatISTDate(addDaysToDateStr(date, -6))} — {formatISTDate(date)}.
      </p>
    </section>
  );
}
