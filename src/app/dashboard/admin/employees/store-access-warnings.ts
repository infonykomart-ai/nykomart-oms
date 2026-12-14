// 2026-12-14 — "Meta capability hai par ek bhi store nahi" warning.
// Meta Ads tabs (like Store Ad Spend) show a login ONLY the stores ticked for
// it under Employees → Store Access. A login that can open Meta Ads but has
// no ticked store in a company it can reach would see an empty Meta screen,
// so the Employees page calls it out before an admin discovers it there.
// Kept pure so the rule is testable without rendering the page.
export const META_CAPABILITIES = [
  "meta_ads_view",
  "meta_ads_entry",
  "meta_ads_review",
  "meta_ads_approve",
] as const;

export type StoreWarningFlags = {
  /** Ad Spend access but no reachable store ticked. */
  adSpend: boolean;
  /** Meta Ads access but no reachable store ticked. */
  meta: boolean;
};

export function storeWarnings({
  active,
  capabilities,
  storeIds,
  companyIds,
  storeCompanyId,
}: {
  active: boolean;
  capabilities: Set<string>;
  storeIds: string[];
  companyIds: string[];
  storeCompanyId: Map<string, string>;
}): StoreWarningFlags {
  if (!active) return { adSpend: false, meta: false };
  // A tick only helps when the store belongs to a company this employee can
  // reach — the strict rule intersects the two, so a tick from another
  // company still leaves the module empty and must not hide the warning.
  const hasReachableStore = storeIds.some((storeId) =>
    companyIds.includes(storeCompanyId.get(storeId) ?? "")
  );
  const reportAll = capabilities.has("ad_spend_report_all");
  if (hasReachableStore || reportAll) return { adSpend: false, meta: false };

  return {
    adSpend: capabilities.has("ad_spend_entry"),
    meta: META_CAPABILITIES.some((code) => capabilities.has(code)),
  };
}
