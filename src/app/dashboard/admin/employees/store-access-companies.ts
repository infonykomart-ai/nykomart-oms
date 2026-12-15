// 2026-12-15 — Store Access company scope. A login can only be granted stores
// in the companies it can reach: its home company plus any
// employee_company_access grants. Shared by the Employees page (to filter the
// picker) and the save action (to validate the submitted store ids).
export type StoreOption = { id: string; name: string; company_id: string };

/** The companies an employee can reach: home company + extra company grants. */
export function employeeCompanyIds(homeCompanyId: string, extraCompanyIds: string[]): string[] {
  return Array.from(new Set([homeCompanyId, ...extraCompanyIds].filter(Boolean)));
}

/** Only the stores that belong to the given companies. */
export function storesForCompanies<T extends { company_id: string }>(stores: T[], companyIds: string[]): T[] {
  const allowed = new Set(companyIds);
  return stores.filter((store) => allowed.has(store.company_id));
}

/**
 * Store ids that are unknown or belong to a company the employee cannot reach.
 * Empty array means every ticked store is valid.
 */
export function invalidStoreIds(
  storeIds: string[],
  stores: { id: string; company_id: string }[],
  companyIds: string[]
): string[] {
  const allowed = new Set(companyIds);
  const companyByStore = new Map(stores.map((store) => [store.id, store.company_id]));
  return storeIds.filter((id) => {
    const company = companyByStore.get(id);
    return !company || !allowed.has(company);
  });
}
