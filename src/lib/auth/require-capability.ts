// Direct port of the old system's requireCapability_() (Code.gs) — every
// privileged Server Function must call this FIRST, before touching any
// data. It is the server-side re-check; never trust a client-side
// capability check alone (the old system's own comment on this point still
// applies: a client can be tampered with, this cannot).
//
// Unlike the old ROLE_CAPABILITIES hardcoded object, capabilities are now a
// real roles/capabilities/role_capabilities join — see db/schema.sql — so
// granting a role a new capability is a data change, not a redeploy.
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { unstable_cache, revalidateTag } from "next/cache";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import { todayIST } from "@/lib/attendance/ist-date";

export class UnauthorizedError extends Error {
  constructor(message = "Not signed in.") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

/**
 * 2026-08-24 — the signed-in user has a verified 2FA (TOTP) factor enrolled
 * but the current session hasn't completed that second factor yet
 * (Supabase's "AAL1 but AAL2 required" state — see
 * src/app/dashboard/profile/two-factor-actions.ts for enrollment and
 * src/app/login/verify-2fa/ for the challenge step).
 *
 * 2026-08-27 fix: getAuthedEmployee() used to `throw new MfaRequiredError()`
 * here and leave every CALLER responsible for catching it and redirecting.
 * dashboard/layout.tsx did (see its old comment), but that's only one of
 * 100+ call sites — every Server Action and every page.tsx that calls
 * requireCapability()/getAuthedEmployee() directly (not just through the
 * layout) had no such catch, so an AAL1 session hitting any of them (e.g.
 * submitting a form, or a page whose own redundant requireCapability() call
 * runs before/independent of the layout's) surfaced this as a raw unhandled
 * server error instead of a redirect to the 2FA challenge. Fixed by having
 * getAuthedEmployee() redirect() here directly — Next.js's redirect() is
 * safe to call from Server Components, Server Actions, and Route Handlers
 * alike, so this now protects every caller in one place. The class is kept
 * exported (still useful for an explicit instanceof check if ever needed)
 * but nothing in this codebase should expect to catch it anymore.
 */
export class MfaRequiredError extends Error {
  constructor(message = "Two-factor verification required.") {
    super(message);
    this.name = "MfaRequiredError";
  }
}

export class ForbiddenError extends Error {
  constructor(capability: string) {
    super(`Your role does not have the "${capability}" capability.`);
    this.name = "ForbiddenError";
  }
}

// 2026-08-05: user confirmed real staff work across all 3 companies from
// ONE login — this cookie holds "which company is this login currently
// acting as", switchable via the header's company dropdown (see
// src/lib/auth/switch-company.ts + src/components/company-switcher.tsx).
// It's read-only in most places (Server Components can't set cookies —
// see supabase/server.ts's same caveat) so a stale/tampered value simply
// falls back to the employee's home company below; it's never trusted for
// anything beyond "which company's data to show".
export const CURRENT_COMPANY_COOKIE = "oms_company_id";

export type AuthedEmployee = {
  id: string;
  homeCompanyId: string;
  currentCompanyId: string;
  companyIds: string[];
  storeIds: string[];
  name: string;
  photoUrl: string | null;
  roleId: string;
  roleName: string;
  capabilities: string[];
};

/**
 * Resolves the currently-signed-in employee (via Supabase Auth session),
 * their role's capabilities, and which company they're currently acting as.
 * Throws UnauthorizedError if no session / no matching active employee row.
 *
 * 2026-10-20 — PER-REQUEST MEMOIZED (React `cache`, Next's documented way to
 * dedupe non-`fetch` data access — see "Deduplicating requests" in the App
 * Router docs). This function costs ~3-4 network round-trips: auth.getUser()
 * (a call to the Auth server, not a local JWT check), the MFA level, the
 * employees row, then roles + capabilities + company/store access +
 * leave-coverage in parallel. It used to run ONCE PER CALLER, and a single
 * dashboard navigation has two: dashboard/layout.tsx, then the page's own
 * requireCapability()/requireAnyCapability(). 102 dashboard pages do the
 * second one, so every page load paid for the same identity lookup twice —
 * plus a third and fourth time for any helper a page calls that guards
 * itself too. `cache()` collapses all of them into one execution per
 * request (the same request-scoped memoization `cookies()` gets), which is
 * the single biggest latency win available here without touching auth.
 *
 * Safe by construction: it reads the request's cookies, and every COMPANY
 * SWITCH happens in switchCompanyAction (a Server Action = its own request,
 * its own cache scope) — nothing re-reads this after mutating the cookie
 * within one render.
 */
// 2026-12-24 (load) — role/access lookups are cached for 60 seconds in Next's
// data cache, keyed per user/employee. Before this, every page load and every
// server action repeated the same employee, role, capability, company, store
// and leave-coverage queries, even when nothing had changed. A role or access
// change now takes effect within 60 seconds; deactivating an employee also
// takes effect within 60 seconds.
// Still request-memoized with React `cache` below, so one request never hits
// the cache/network twice. These helpers use the service-role client and read
// only the explicit userId/employeeId row, never cookies, so they are safe
// inside unstable_cache (same pattern as dashboard/layout.tsx).
type CachedIdentity = {
  id: string;
  company_id: string;
  name: string;
  role_id: string;
  active: boolean | null;
  photo_url: string | null;
};

type RawIdentity = {
  id: string;
  company_id: string;
  name: string;
  role_id: string;
  active: boolean | null;
  photo_url: string | null;
};

async function readEmployeeIdentity(userId: string): Promise<RawIdentity | null> {
  const { data, error } = await createServiceRoleClient()
    .from("employees")
    .select("id, company_id, name, role_id, active, photo_url")
    .eq("auth_user_id", userId)
    .maybeSingle();
  if (error) return null;
  return (data as RawIdentity | null) ?? null;
}

/**
 * 2026-12-24 — clears the 60-second auth/access cache. Call this after any
 * change to an employee's active flag, role, capabilities, company access,
 * store access or leave coverage, so the change applies on the next request
 * instead of waiting for the cache to expire.
 */
export function revalidateAuthAccess(): void {
  revalidateTag("auth-access", { expire: 0 });
  revalidateTag("employees", { expire: 0 });
}

const getCachedEmployeeIdentity = unstable_cache(
  async (userId: string): Promise<CachedIdentity | null> => readEmployeeIdentity(userId),
  ["auth-employee-identity"],
  { revalidate: 60, tags: ["employees", "auth-access"] }
);

/**
 * A missing or inactive row from the cache is re-checked directly in the
 * database. That way a just-activated or just-created employee is never kept
 * out by a cached "no employee" result (which would bounce between
 * /dashboard -> /login -> /dashboard).
 */
async function resolveEmployeeIdentity(userId: string): Promise<RawIdentity | null> {
  const cached = await getCachedEmployeeIdentity(userId);
  if (cached && cached.active !== false) return cached;
  return readEmployeeIdentity(userId);
}

type CachedAccess = {
  roleName: string;
  capabilities: string[];
  companyAccessIds: string[];
  storeAccessRows: { store_id: string; valid_until: string | null }[];
  coverageStoreIds: string[];
  coverageCompanyIds: string[];
};

const getCachedEmployeeAccess = unstable_cache(
  async (employeeId: string, roleId: string, today: string): Promise<CachedAccess> => {
    const supabase = createServiceRoleClient();
    const [storeAccessRes, { data: role }, { data: caps }, { data: access }, { data: coverage }] = await Promise.all([
      supabase.from("employee_store_access").select("store_id, valid_until").eq("employee_id", employeeId),
      supabase.from("roles").select("name").eq("id", roleId).maybeSingle(),
      supabase.from("role_capabilities").select("capability_code").eq("role_id", roleId),
      supabase.from("employee_company_access").select("company_id").eq("employee_id", employeeId),
      supabase
        .from("leave_coverage_assignments")
        .select("store_id")
        .eq("covering_employee_id", employeeId)
        .lte("from_date", today)
        .gte("to_date", today),
    ]);

    let storeAccessRows: { store_id: string; valid_until: string | null }[];
    if (!storeAccessRes.error) {
      storeAccessRows = (storeAccessRes.data ?? []) as { store_id: string; valid_until: string | null }[];
    } else {
      const fallback = await supabase.from("employee_store_access").select("store_id").eq("employee_id", employeeId);
      storeAccessRows = (fallback.data ?? []).map((r) => ({ ...r, valid_until: null as string | null }));
    }

    const coverageStoreIds = Array.from(new Set((coverage ?? []).map((c) => c.store_id)));
    const coverageCompanyIds =
      coverageStoreIds.length > 0
        ? ((await supabase.from("stores").select("company_id").in("id", coverageStoreIds)).data ?? []).map(
            (s) => s.company_id
          )
        : [];

    return {
      roleName: (role as { name: string } | null)?.name ?? "",
      capabilities: (caps ?? []).map((c) => c.capability_code),
      companyAccessIds: (access ?? []).map((a) => a.company_id),
      storeAccessRows,
      coverageStoreIds,
      coverageCompanyIds,
    };
  },
  ["auth-employee-access"],
  { revalidate: 60, tags: ["auth-access"] }
);

export const getAuthedEmployee = cache(async (): Promise<AuthedEmployee> => {
  const supabase = await createClient();
  // 2026-12-23 (speed) — verify the session JWT locally (cached signing key)
  // instead of calling the Auth server on every page load. Falls back to
  // getUser() internally when the project uses a symmetric signing key.
  const { data: claimsData } = await supabase.auth.getClaims();
  const userId = claimsData?.claims?.sub ?? null;

  if (!userId) throw new UnauthorizedError();

  // 2026-08-24 — 2FA enforcement. A password-only sign-in leaves the
  // session at AAL1; if this account has since enrolled a verified TOTP
  // factor, Supabase reports nextLevel: "aal2" until the second factor is
  // also verified this session. Every /dashboard page and Server Action
  // goes through getAuthedEmployee() (this function), so this is the single
  // choke point — see the MfaRequiredError doc comment above for why this
  // redirects directly rather than throwing.
  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal && aal.nextLevel === "aal2" && aal.currentLevel !== "aal2") {
    redirect("/login/verify-2fa");
  }

  // 2026-12-24 — identity and role/access lookups come from the 60-second
  // data cache (see the helpers above), so most page loads skip these
  // round-trips completely.
  const employee = await resolveEmployeeIdentity(userId);

  if (!employee || employee.active === false) {
    throw new UnauthorizedError("No active employee record for this account.");
  }

  const today = todayIST();
  // 2026-08-12 (round 8): "MD ADMIN KE APPROVE KARTE HI HO JAYE" — a Leave
  // Coverage assignment (leave_coverage_assignments — see
  // db/2026-08-12-leave-requests-coverage.sql) grants the covering
  // employee TEMPORARY access to a store, computed fresh on every request
  // rather than by writing/deleting rows elsewhere: any row here where
  // today falls within [from_date, to_date] is active right now. This is
  // what makes the grant start the instant MD/Admin saves the assignment
  // and end automatically after to_date, with no cleanup job. Read via the
  // service-role client — same RLS-vs-service-role reasoning as every
  // other brand-new table this project (this query runs on literally every
  // page load, so it must never silently return empty because of a
  // missing RLS policy on a table that legitimately has rows).
  // 2026-11-21 (round 2) — temporary Store Access: valid_until ships in
  // db/2026-11-21b-ad-spend-report-upgrades.sql. Read it when the column
  // exists and fall back to the old two-column read before that migration is
  // run, so no page can break on it. The cached helper above keeps that
  // fallback.
  const cachedAccess = await getCachedEmployeeAccess(employee.id, employee.role_id, today);
  // An expired grant stops granting access on its own — no cleanup job.
  const activeStoreAccess = cachedAccess.storeAccessRows.filter((r) => !r.valid_until || r.valid_until >= today);

  const companyIds = Array.from(
    new Set([employee.company_id, ...cachedAccess.companyAccessIds, ...cachedAccess.coverageCompanyIds])
  );
  const storeIds = Array.from(
    new Set([...activeStoreAccess.map((a) => a.store_id), ...cachedAccess.coverageStoreIds])
  );

  const cookieStore = await cookies();
  const requested = cookieStore.get(CURRENT_COMPANY_COOKIE)?.value;
  const currentCompanyId = requested && companyIds.includes(requested) ? requested : employee.company_id;

  return {
    id: employee.id,
    homeCompanyId: employee.company_id,
    currentCompanyId,
    companyIds,
    storeIds,
    name: employee.name,
    photoUrl: employee.photo_url,
    roleId: employee.role_id,
    roleName: cachedAccess.roleName,
    capabilities: cachedAccess.capabilities,
  };
});

/**
 * The one-line guard every capability-gated Server Function should start
 * with — mirrors requireCapability_(p, capability) exactly:
 *
 *   export async function saveCreditNote(input: CreditNoteInput) {
 *     'use server'
 *     const employee = await requireCapability('doc_entry')
 *     ...
 *   }
 */
export async function requireCapability(capability: string): Promise<AuthedEmployee> {
  const employee = await getAuthedEmployee();
  if (!employee.capabilities.includes(capability)) {
    throw new ForbiddenError(capability);
  }
  return employee;
}

/**
 * 2026-09-13 — same guard, but passes when the employee has ANY of the
 * listed capabilities. Exists for cross-module pages/actions: the Credit
 * Note Register + its actions live under Bill Payment's entry point but
 * were gated on doc_entry (Documents' capability) — a bill_payment-only
 * role clicking the register link got a ForbiddenError screen instead of
 * the page ("bill payment vala link to open hi nahi ho raha"). Reading a
 * credit-note register and applying a note against a bill is squarely
 * within bill-payment work, so either capability now grants it. Not a
 * loosening of any single-module gate — it widens access only across
 * these two explicitly-related modules.
 */
export async function requireAnyCapability(...capabilities: string[]): Promise<AuthedEmployee> {
  const employee = await getAuthedEmployee();
  if (!capabilities.some((c) => employee.capabilities.includes(c))) {
    throw new ForbiddenError(capabilities.join(" or "));
  }
  return employee;
}
