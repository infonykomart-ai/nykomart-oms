import { requireCapability } from "@/lib/auth/require-capability";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import { EmployeesHeader } from "./employees-header";
import { EmployeeForm } from "./employee-form";
import { EmployeeRowActions } from "./employee-row-actions";
import type { EmployeeDetails } from "./employee-details-form";
import { LockoutWarning } from "./lockout-warning";
import { MetaStoreWarning } from "./meta-store-warning";
import { storeWarnings } from "./store-access-warnings";
// 2026-09-30 — per-row Telegram connection status + one-click Test send,
// see employee-telegram-cell.tsx (replaced the WhatsApp cell the same day
// punch notifications switched to Telegram DMs).
import { EmployeeTelegramCell } from "./employee-telegram-cell";
// 2026-10-03 — the @handle for the copy-link deep link resolves from the
// token (getMe) when TELEGRAM_BOT_USERNAME isn't configured — see
// telegram-notify.ts.
import { resolveTelegramBotUsername } from "@/lib/attendance/telegram-notify";
import { formatISTShort } from "@/lib/format-ist";
import { todayIST } from "@/lib/attendance/ist-date";
import { activeStoreGrants, type StoreAccessGrant } from "./store-access-expiry";
import { employeeCompanyIds, storesForCompanies } from "./store-access-companies";
import Link from "next/link";

// 2026-09-29 — FedEx-style upgrade: the bare "Employees" h1 row became a
// card-style identity header for the whole ROSTER (Employee Roster, big
// count, photo strip, active/inactive split) — the same visual language
// the redesigned My Profile uses (see my-profile-form.tsx), plus the
// user's bulk-download buttons ("sabhi employe ka data ek sath download"):
// ⬇ Export All (Excel) and 📄 Directory PDF, both gated to this page's
// existing employee_admin capability (see export-actions.ts).
//
// The create-form + table + row-actions layout below is UNCHANGED — only
// the header block was replaced.
export default async function EmployeesAdminPage() {
  await requireCapability("employee_admin");
  const supabase = await createClient();
  // 2026-08-12 (round 7): "agar kisi ne advance liya hai to HR section se
  // connect hokar yaha reflact hona chahiye" — employee_advances is
  // brand-new this round (no RLS policy on it yet, same reasoning as the
  // salary page), so read it via the service-role client.
  const finSupabase = createServiceRoleClient();

  const [{ data: employees }, { data: roles }, { data: roleCaps }, { data: companies }, { data: companyAccess }, { data: stores }, storeAccess, { data: advances }, { data: documentsRaw }, { data: departments }, { data: storeAccessLog }] =
    await Promise.all([
      // 2026-12-09 — explicit list, never `*`: this row is handed to a client
      // component, and `*` would ship password_hash (and auth ids) to the
      // browser. Only the columns this page and its Edit Details form read.
      supabase
        .from("employees")
        .select(
          "id, name, email, active, company_id, role_id, department_id, employee_code, designation, date_of_joining, date_of_leaving, reports_to_employee_id, telegram_chat_id, photo_url, created_at, whatsapp_no, gender, marital_status, dob, anniversary_date, family_contact_1_name, family_contact_1_relation, family_contact_1_number, family_contact_2_name, family_contact_2_relation, family_contact_2_number, pan_number, uan_number, pf_number, esi_number, bank_account_holder_name, bank_account_no, bank_ifsc, bank_name"
        )
        .order("created_at", { ascending: false }),
      supabase.from("roles").select("id, name").order("name"),
      // 2026-11-21 — role capabilities, so this page can warn about logins
      // that the strict Ad Spend store rule would lock out (ad_spend_entry
      // but no ad_spend_report_all and no store ticked).
      supabase.from("role_capabilities").select("role_id, capability_code"),
      // 2026-10-13 — ALL companies now (active filter moved to the create
      // form's own list below): the Edit Details home-company select must
      // be able to render an inactive company this employee already sits
      // in, or a save would silently move them to the first option.
      supabase.from("companies").select("id, name, active").order("name"),
      // 2026-10-13 — "puri trah se edit": current per-employee company
      // grants for the Edit Details checkboxes.
      supabase.from("employee_company_access").select("employee_id, company_id"),
      // 2026-08-08: store-scoped Ad Spend — see employee-store-access-form.tsx.
      supabase.from("stores").select("id, name, company_id").order("name"),
      // 2026-12-15 — read valid_until too, so expired temporary grants are not
      // shown as active ticks or allowed to hide the no-store warning.
      (async () => {
        const res = await supabase
          .from("employee_store_access")
          .select("employee_id, store_id, valid_until");
        if (!res.error) return res.data ?? [];
        const fallback = await supabase.from("employee_store_access").select("employee_id, store_id");
        return (fallback.data ?? []).map((r) => ({ ...r, valid_until: null as string | null }));
      })(),
      finSupabase.from("employee_advances").select("employee_id, outstanding_amount").gt("outstanding_amount", 0),
      // 2026-09-11 (Payroll Phase 3) — see employee-documents-panel.tsx.
      finSupabase
        .from("employee_documents")
        .select("id, employee_id, doc_type, file_name, file_size, notes, uploaded_at")
        .order("uploaded_at", { ascending: false }),
      // 2026-10-02b — structured department master (all companies this
      // admin can see; per-company filtering happens at each usage).
      supabase.from("departments").select("id, name, company_id, active").order("name"),
      // 2026-11-21 (round 2) — Store Access audit trail (its own migration;
      // a missing table just means no history to show yet).
      supabase
        .from("employee_store_access_log")
        .select("id, employee_id, store_id, actor_employee_id, action, created_at")
        .order("created_at", { ascending: false })
        .limit(25),
    ]);

  // 2026-10-03 — resolved ONCE for the whole page (the row map is a sync
  // callback, so it can't await): the bot's @handle for the copy-link deep
  // link, from env or auto via getMe — see telegram-notify.ts.
  const botUsername = await resolveTelegramBotUsername();

  const outstandingAdvanceByEmployee = new Map<string, number>();
  for (const a of advances ?? []) {
    const prev = outstandingAdvanceByEmployee.get(a.employee_id) ?? 0;
    outstandingAdvanceByEmployee.set(a.employee_id, prev + Number(a.outstanding_amount));
  }

  const roleName = new Map((roles ?? []).map((r) => [r.id, r.name]));
  const companyName = new Map((companies ?? []).map((c) => [c.id, c.name]));
  // 2026-10-02b — resolve employees.department_id -> name for the table.
  const departmentName = new Map((departments ?? []).map((d) => [d.id, d.name]));
  // 2026-10-13 — create form keeps the ACTIVE-companies-only list (you
  // can't hire someone into a shut company); the edit form gets ALL.
  const activeCompanies = (companies ?? []).filter((c) => c.active);
  const companyAccessByEmployee = new Map<string, string[]>();
  for (const row of companyAccess ?? []) {
    const list = companyAccessByEmployee.get(row.employee_id) ?? [];
    list.push(row.company_id);
    companyAccessByEmployee.set(row.employee_id, list);
  }
  const today = todayIST();
  const storeAccessByEmployee = new Map<string, StoreAccessGrant[]>();
  for (const row of storeAccess ?? []) {
    const list = storeAccessByEmployee.get(row.employee_id) ?? [];
    list.push({ store_id: row.store_id, valid_until: row.valid_until });
    storeAccessByEmployee.set(row.employee_id, list);
  }
  // Expired grants stay in the map so the Store Access panel can show the
  // old expiry, but only grants valid today count as active access here.
  const activeStoreIdsByEmployee = new Map<string, string[]>();
  for (const [employeeId, grants] of storeAccessByEmployee) {
    activeStoreIdsByEmployee.set(
      employeeId,
      activeStoreGrants(grants, today).map((grant) => grant.store_id)
    );
  }

  // 2026-11-21 — "STRICT RULE SE KOI LOCK OUT NA HO": Store Ad Spend now
  // shows a login ONLY the stores ticked for it (store-scope.ts). A login
  // whose role can use Ad Spend (ad_spend_entry) but that has neither the
  // complete-report capability (ad_spend_report_all) nor a single store tick
  // would see an empty module, so those employees are called out here before
  // anyone discovers it from an empty screen. Inactive logins are skipped:
  // they cannot sign in, and are flagged the moment they are reactivated.
  const capsByRole = new Map<string, Set<string>>();
  for (const row of roleCaps ?? []) {
    const set = capsByRole.get(row.role_id) ?? new Set<string>();
    set.add(row.capability_code);
    capsByRole.set(row.role_id, set);
  }
  const storeCompanyId = new Map((stores ?? []).map((s) => [s.id, s.company_id]));
  const storeName = new Map((stores ?? []).map((s) => [s.id, s.name]));
  const employeeName = new Map((employees ?? []).map((e) => [e.id, e.name]));
  // 2026-12-14 — the same rule now also flags Meta Ads logins with no store
  // ticked (they would see an empty Meta screen). See store-access-warnings.ts.
  const warningsByEmployee = new Map(
    (employees ?? []).map((e) => [
      e.id,
      storeWarnings({
        active: e.active,
        capabilities: capsByRole.get(e.role_id) ?? new Set<string>(),
        storeIds: activeStoreIdsByEmployee.get(e.id) ?? [],
        companyIds: [e.company_id, ...(companyAccessByEmployee.get(e.id) ?? [])],
        storeCompanyId,
      }),
    ])
  );
  const lockedOutEmployees = (employees ?? []).filter((e) => warningsByEmployee.get(e.id)?.adSpend);
  const lockedOutIds = new Set(lockedOutEmployees.map((e) => e.id));
  const metaWarningEmployees = (employees ?? []).filter((e) => warningsByEmployee.get(e.id)?.meta);
  const metaWarningIds = new Set(metaWarningEmployees.map((e) => e.id));
  // 2026-11-21 — the banner fixes the assignment inline, so it needs each
  // flagged login's current ticks + companies (see lockout-warning.tsx).
  const lockedOutProps = lockedOutEmployees.map((e) => ({
    id: e.id,
    name: e.name,
    access: storeAccessByEmployee.get(e.id) ?? [],
    companyIds: [e.company_id, ...(companyAccessByEmployee.get(e.id) ?? [])],
  }));

  // 2026-09-11 (Payroll Phase 3) — "Reports To" options stay scoped to
  // the SAME company as the employee (an org chart spanning companies
  // isn't meaningful here), excluding the employee themselves. Since
  // 2026-10-13 the home company itself is editable, the page hands the
  // form the flat list WITH company_id and the form re-filters live.
  const employeeOptions = (employees ?? []).map((e) => ({ id: e.id, name: e.name, company_id: e.company_id }));
  const documentsByEmployee = new Map<string, typeof documentsRaw>();
  for (const d of documentsRaw ?? []) {
    const list = documentsByEmployee.get(d.employee_id) ?? [];
    list.push(d);
    documentsByEmployee.set(d.employee_id, list);
  }

  // Header stats — computed once here, props-only from the client's view.
  const list = employees ?? [];
  const activeCount = list.filter((e) => e.active).length;

  // 2026-12-09 — the client form gets ONLY the fields it edits. Passing the
  // whole database row shipped every selected column to the browser, which is
  // how password_hash could leak even with a safe SELECT.
  type EmployeeListRow = NonNullable<typeof employees>[number];
  const toEmployeeDetails = (e: EmployeeListRow): EmployeeDetails => ({
    id: e.id,
    name: e.name,
    email: e.email,
    company_id: e.company_id,
    designation: e.designation,
    department_id: e.department_id,
    employee_code: e.employee_code,
    date_of_joining: e.date_of_joining,
    date_of_leaving: e.date_of_leaving,
    reports_to_employee_id: e.reports_to_employee_id,
    whatsapp_no: e.whatsapp_no,
    gender: e.gender,
    marital_status: e.marital_status,
    dob: e.dob,
    anniversary_date: e.anniversary_date,
    photo_url: e.photo_url,
    family_contact_1_name: e.family_contact_1_name,
    family_contact_1_relation: e.family_contact_1_relation,
    family_contact_1_number: e.family_contact_1_number,
    family_contact_2_name: e.family_contact_2_name,
    family_contact_2_relation: e.family_contact_2_relation,
    family_contact_2_number: e.family_contact_2_number,
    pan_number: e.pan_number,
    uan_number: e.uan_number,
    pf_number: e.pf_number,
    esi_number: e.esi_number,
    bank_account_holder_name: e.bank_account_holder_name,
    bank_account_no: e.bank_account_no,
    bank_ifsc: e.bank_ifsc,
    bank_name: e.bank_name,
  });

  return (
    <div className="pb-6">
      <EmployeesHeader
        total={list.length}
        activeCount={activeCount}
        inactiveCount={list.length - activeCount}
        photoUrls={list.map((e) => e.photo_url)}
      />

      {/* 2026-11-21 — strict store access warning, visible before the table
          and fixable from the banner itself (assign stores inline). The id is
          the anchor the Ad Spend empty-module messages link to. */}
      <div id="store-access" className="scroll-mt-24">
        <LockoutWarning employees={lockedOutProps} stores={stores ?? []} today={today} />
        <MetaStoreWarning employees={metaWarningEmployees.map((e) => ({ id: e.id, name: e.name }))} />
        {(storeAccessLog ?? []).length > 0 && (
          <details className="mt-3 rounded-xl border border-slate-200 bg-white p-3">
            <summary className="cursor-pointer text-xs font-semibold text-slate-600">
              🧾 Store access change log (last 25)
            </summary>
            <ul className="mt-2 space-y-1 text-[11px] text-slate-600">
              {(storeAccessLog ?? []).map((l) => (
                <li key={l.id} className="flex flex-wrap items-baseline gap-1 border-b border-slate-100 pb-1 last:border-0">
                  <span
                    className={`rounded px-1.5 py-0.5 font-semibold ${
                      l.action === "revoked" ? "bg-red-50 text-red-700" : "bg-emerald-50 text-emerald-700"
                    }`}
                  >
                    {l.action}
                  </span>
                  <b>{l.store_id ? storeName.get(l.store_id) ?? "—" : "—"}</b>
                  <span>→ {l.employee_id ? employeeName.get(l.employee_id) ?? "—" : "—"}</span>
                  <span className="text-slate-400">by {l.actor_employee_id ? employeeName.get(l.actor_employee_id) ?? "—" : "—"}</span>
                  <span className="ml-auto text-slate-400">{formatISTShort(l.created_at)}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>

      {/* 2026-09-15 — "screen auto adjust hojaye": @lg: variants respond to
          THIS page's own width (DashboardMain is a CSS container), not the
          browser window — with the sidebar taking 240-288px the old
          window-based lg: breakpoint stacked the form over the table far
          too late on tablets. The table also scrolls horizontally below
          @3xl instead of clipping under overflow-hidden. */}
      <div className="mt-6 grid grid-cols-1 gap-6 @lg:grid-cols-3">
        <div className="@lg:col-span-1">
          <div className="mb-3 flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">Department master</span>
            <Link
              href="/dashboard/admin/departments"
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              🏢 Manage Departments
            </Link>
          </div>
          <EmployeeForm roles={roles ?? []} companies={activeCompanies} stores={stores ?? []} departments={departments ?? []} />
        </div>

        <div className="@lg:col-span-2">
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Name</th>
                  <th className="px-4 py-3">Role / Company</th>
                  <th className="px-4 py-3">Telegram</th>
                  <th className="px-4 py-3">Status</th>
                  {/* 2026-10-19 — when the row was created in the system. */}
                  <th className="px-4 py-3">Added</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {list.map((e) => (
                  <tr key={e.id}>
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-900">{e.name}</div>
                      <div className="text-xs text-slate-400">{e.email ?? "—"}</div>
                    </td>
                    <td className="px-4 py-3 text-slate-600">
                      <div>{roleName.get(e.role_id) ?? "—"}</div>
                      <div className="text-xs text-slate-400">{companyName.get(e.company_id) ?? "—"}</div>
                      {/* 2026-10-02b — resolved from the departments
                          master (structured entity, not free text). */}
                      <div className="text-xs text-slate-400">{(e.department_id && departmentName.get(e.department_id)) ?? "—"}</div>
                    </td>
                    <td className="px-4 py-3">
                      <EmployeeTelegramCell employeeId={e.id} raw={e.telegram_chat_id} botUsername={botUsername} />
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                          e.active ? "bg-green-50 text-green-700" : "bg-slate-100 text-slate-500"
                        }`}
                      >
                        {e.active ? "Active" : "Inactive"}
                      </span>
                      {/* 2026-08-12: "advance liya hai to HR section se
                          connect hokar yaha reflact hona chahiye" — read
                          directly off employee_advances, same rows Salary
                          & Advances (/dashboard/salary) manages. */}
                      {(outstandingAdvanceByEmployee.get(e.id) ?? 0) > 0 && (
                        <div className="mt-1">
                          <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">
                            Advance Due: ₹{outstandingAdvanceByEmployee.get(e.id)!.toFixed(2)}
                          </span>
                        </div>
                      )}
                      {/* 2026-11-21 — same strict-store warning, on the row it
                          applies to. */}
                      {lockedOutIds.has(e.id) && (
                        <div className="mt-1">
                          <span
                            className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800"
                            title="Ad Spend access but no store ticked — this login would see an empty Ad Spend module"
                          >
                            ⚠️ No store access
                          </span>
                        </div>
                      )}
                      {/* 2026-12-14 — Meta Ads access but no store ticked. */}
                      {metaWarningIds.has(e.id) && (
                        <div className="mt-1">
                          <span
                            className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800"
                            title="Meta Ads access but no store ticked — this login would see an empty Meta screen"
                          >
                            ⚠️ No Meta store access
                          </span>
                        </div>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-500">
                      {formatISTShort(e.created_at)}
                    </td>
                    <td className="px-4 py-3">
                      <EmployeeRowActions
                        employeeId={e.id}
                        employeeName={e.name}
                        active={e.active}
                        details={toEmployeeDetails(e)}
                        roleId={e.role_id}
                        roles={roles ?? []}
                        stores={storesForCompanies(
                          stores ?? [],
                          employeeCompanyIds(e.company_id, companyAccessByEmployee.get(e.id) ?? [])
                        )}
                        currentAccess={storeAccessByEmployee.get(e.id) ?? []}
                        today={today}
                        companies={companies ?? []}
                        companyAccess={companyAccessByEmployee.get(e.id) ?? []}
                        reportsToOptions={employeeOptions.filter((o) => o.id !== e.id)}
                        departments={departments ?? []}
                        documents={documentsByEmployee.get(e.id) ?? []}
                      />
                    </td>
                  </tr>
                ))}
                {list.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-4 py-6 text-center text-sm text-slate-400">
                      No employees yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
