import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import type { AuthedEmployee } from "@/lib/auth/require-capability";
import { buildOrderFilterExpression, parseColumnFilters } from "@/lib/orders/order-column-filters";

// 2026-12-24 — shared server-side filter builder for the Orders list, used by
// the "export all matching" action and the "print all matching" page. It
// mirrors orders/page.tsx's query filters exactly (company, status, date
// range, late, search term and in-table column filters) so an export or print
// covers the same rows the Paginated Orders hub shows, not only page 1.
export type OrdersSearchParams = Record<string, string | string[] | undefined>;

type Client = SupabaseClient<Database>;

export async function createOrdersListFilter(
  supabase: Client,
  employee: AuthedEmployee,
  sp: OrdersSearchParams
): Promise<{
  apply: <T extends { in: Function; eq: Function; gte: Function; lte: Function; lt: Function; not: Function; or: Function }>(query: T) => T;
  effectiveCompanyIds: string[];
  categoryName: Map<string, string>;
}> {
  const companyId = typeof sp.company === "string" && sp.company ? sp.company : "";
  const companyParamPresent = "company" in sp;
  const effectiveCompanyIds = companyId
    ? [companyId]
    : companyParamPresent
      ? employee.companyIds
      : [employee.currentCompanyId];
  const status = typeof sp.status === "string" && sp.status ? sp.status : "";
  const q = typeof sp.q === "string" ? sp.q.trim() : "";
  const fromDate = typeof sp.from === "string" ? sp.from : "";
  const toDate = typeof sp.to === "string" ? sp.to : "";
  const lateOnly = sp.late === "1";
  const todayStr = new Date().toISOString().slice(0, 10);
  const columnFilters = parseColumnFilters(sp.f);

  const [{ data: itemCategories }, { data: parties }, { data: stores }] = await Promise.all([
    supabase.from("item_categories").select("id, name").order("name"),
    supabase.from("parties").select("id, name").order("name"),
    supabase.from("stores").select("id, name").in("company_id", employee.companyIds).order("name"),
  ]);

  const { expression: filterExpression, matchesNothing } = buildOrderFilterExpression(q, columnFilters, {
    stores: stores ?? [],
    itemCategories: itemCategories ?? [],
    parties: parties ?? [],
  });

  return {
    effectiveCompanyIds,
    categoryName: new Map((itemCategories ?? []).map((c) => [c.id, c.name])),
    apply: (query) => {
      let out = query.in("company_id", effectiveCompanyIds) as typeof query;
      if (status) out = out.eq("status", status) as typeof query;
      if (fromDate) out = out.gte("order_date", fromDate) as typeof query;
      if (toDate) out = out.lte("order_date", toDate) as typeof query;
      if (lateOnly) {
        out = out
          .lt("dispatch_date", todayStr)
          .not("status", "in", "(Dispatched,Delivered,Cancelled,Returned)") as typeof query;
      }
      if (filterExpression) out = out.or(filterExpression) as typeof query;
      if (matchesNothing) out = out.eq("id", "00000000-0000-0000-0000-000000000000") as typeof query;
      return out;
    },
  };
}
