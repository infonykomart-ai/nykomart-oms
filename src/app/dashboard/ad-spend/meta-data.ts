// 2026-12-11 — reads for the Meta Ads tabs. One place, so the dashboard, the
// entry list, the approval queue and the report all read the same rows with
// the same scope (the login's companies, deleted rows excluded).
//
// Migration tolerance: every read is wrapped so a database that has NOT run
// db/2026-12-11a-meta-ads-manual.sql shows the honest "pending migration"
// state instead of a crash. Nothing here guesses a value.
// Type-only: this loader never calls the factory; the page passes its own
// client in. Keeping it type-only lets the loader be unit-tested with a
// fake client, with no Supabase or Next runtime pulled in.
import type { createServiceRoleClient } from "@/lib/supabase/server";
import { summarize, summarizeApproved, summarizePending, type SpendStatus, type SpendTotals } from "@/lib/meta-ads/spend-rules";
import type { MetaAccountOption, MetaApprovalRow, MetaCampaignOption, MetaEntryRow } from "./meta-types";
import type { MetaReportRow } from "./meta-reports";
import type { MetaCampaignSummary, MetaDailyPoint } from "./meta-dashboard";
import type { CampaignListRow } from "./meta-campaigns";
import { canAccessMetaStore, visibleMetaStoreId, type AdSpendStoreScope } from "./store-scope";
import { buildStoreRoas, type MetaStoreRoasRow } from "./meta-store-roas";

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

export type MetaData = {
  ok: boolean;
  error: string | null;
  accounts: MetaAccountOption[];
  campaigns: MetaCampaignOption[];
  campaignRows: CampaignListRow[];
  entries: MetaEntryRow[];
  reportRows: MetaReportRow[];
  approvals: MetaApprovalRow[];
  totals: SpendTotals;
  /** 2026-12-12 — pending (not-yet-approved, not rejected) rows, kept
   *  separate so draft/submitted spend never inflates the official total. */
  pendingTotals: SpendTotals;
  daily: MetaDailyPoint[];
  campaignSummaries: MetaCampaignSummary[];
  attributedRevenueInr: number | null;
  attributedOrders: number | null;
  /** 2026-12-12 — per-store OMS orders vs APPROVED Meta spend (ROAS/CPA).
   *  Store + effective-date join: orders carry no click/UTM marker.
   *  Company-wide spend keeps its own row (storeId null). */
  storeRoas: MetaStoreRoasRow[];
  /** Live 1-USD-in-INR used for the revenue conversion, or null. */
  revenueUsdToInr: number | null;
};

const EMPTY_TOTALS = summarize([]);

// 2026-12-12 — Meta calculations follow Store Access, the same rule as the
// other Ad Spend tabs (store-scope.ts): a login with ad_spend_report_all sees
// every store; everyone else sees ONLY the stores ticked under Employees →
// Store Access (employee.storeIds, incl. leave coverage). `storeScope` is
// optional only so any other future caller can keep the old company-only read;
// the ad-spend page always passes it, and every total / entry / approval /
// report row below is derived from the already-scoped rows, so the dashboard
// cards, daily series, campaign summaries and reports all agree.
export async function loadMetaData(
  supabase: ServiceClient,
  companyIds: string[],
  from: string,
  to: string,
  storeScope?: AdSpendStoreScope,
  /** Live 1-USD-in-INR rate (page loads it via loadFxSnapshot). Null keeps
   *  the revenue column blank instead of a converted guess. */
  usdToInr: number | null = null,
): Promise<MetaData> {
  const base: MetaData = {
    ok: true,
    error: null,
    accounts: [],
    campaigns: [],
    campaignRows: [],
    entries: [],
    reportRows: [],
    approvals: [],
    totals: EMPTY_TOTALS,
    pendingTotals: EMPTY_TOTALS,
    daily: [],
    campaignSummaries: [],
    attributedRevenueInr: null,
    attributedOrders: null,
    storeRoas: [],
    revenueUsdToInr: null,
  };
  if (companyIds.length === 0) return base;

  const [accountsRes, campaignsRes] = await Promise.all([
    supabase
      .from("ad_accounts")
      .select("id, company_id, name, currency")
      .in("company_id", companyIds)
      .is("deleted_at", null)
      .order("name"),
    supabase
      .from("ad_campaigns")
      .select("id, name, ad_account_id, store_id, status, objective, currency, daily_budget, lifetime_budget, start_date, end_date")
      .in("company_id", companyIds)
      .is("deleted_at", null)
      .order("name"),
  ]);

  if (accountsRes.error || campaignsRes.error) {
    return { ...base, ok: false, error: (accountsRes.error ?? campaignsRes.error)?.message ?? "Meta tables are not ready." };
  }

  const [storesRes, entriesRes] = await Promise.all([
    supabase.from("stores").select("id, name").in("company_id", companyIds),
    supabase
      .from("ad_spend_entries")
      .select(
        "id, spend_date, campaign_id, store_id, ad_account_id, currency, amount_spent, exchange_rate, tax_rate, payment_method, billing_reference, amount_inr, tax_amount_inr, total_expense_inr, impressions, reach, clicks, link_clicks, meta_purchases, meta_purchase_value, status, status_note, created_by_employee_id, created_at",
      )
      .in("company_id", companyIds)
      .gte("spend_date", from)
      .lte("spend_date", to)
      .is("deleted_at", null)
      .order("spend_date", { ascending: false })
      .limit(500),
  ]);

  if (entriesRes.error) {
    return { ...base, ok: false, error: entriesRes.error.message };
  }

  const stores = storesRes.data ?? [];
  const accountName = new Map((accountsRes.data ?? []).map((a) => [a.id, a.name]));

  const storeName = new Map(stores.map((s) => [s.id, s.name]));
  const campaignById = new Map((campaignsRes.data ?? []).map((c) => [c.id, c]));

  // 2026-12-12 — Store Access scope: only campaigns of the login's stores
  // (company-wide campaigns, store_id null, are seen only by
  // ad_spend_report_all logins). Accounts stay company-level: the entry form
  // needs them even for one store, and an account alone is not a calculation.
  const visibleCampaigns = (campaignsRes.data ?? []).filter(
    (c) => !storeScope || canAccessMetaStore(c.store_id, storeScope),
  );
  const visibleCampaignIds = new Set(visibleCampaigns.map((c) => c.id));

  const allEntries = entriesRes.data ?? [];
  type EntryDbRow = (typeof allEntries)[number];
  // An entry's store is the one copied at save time; a legacy null falls
  // back to its campaign's store, so it cannot slip past the scope.
  const entries = storeScope
    ? allEntries.filter((e) =>
        canAccessMetaStore(
          visibleMetaStoreId(e.store_id, campaignById.get(e.campaign_id)?.store_id),
          storeScope,
        ),
      )
    : allEntries;
  const creatorIds = Array.from(new Set(entries.map((e) => e.created_by_employee_id)));
  const { data: creators } = creatorIds.length
    ? await supabase.from("employees").select("id, name").in("id", creatorIds)
    : { data: [] as { id: string; name: string }[] };
  const creatorName = new Map((creators ?? []).map((e) => [e.id, e.name]));

  const buildRow = (e: EntryDbRow) => {
    const campaign = campaignById.get(e.campaign_id);
    return {
      id: e.id,
      campaignId: e.campaign_id,
      spendDate: e.spend_date,
      campaignName: campaign?.name ?? "—",
      accountName: accountName.get(e.ad_account_id) ?? "—",
      currency: e.currency,
      amountSpent: Number(e.amount_spent ?? 0),
      exchangeRate: Number(e.exchange_rate ?? 1),
      taxRate: e.tax_rate == null ? null : Number(e.tax_rate),
      paymentMethod: e.payment_method,
      billingReference: e.billing_reference,
      amountInr: Number(e.amount_inr ?? 0),
      taxAmountInr: Number(e.tax_amount_inr ?? 0),
      totalExpenseInr: Number(e.total_expense_inr ?? 0),
      impressions: e.impressions,
      reach: e.reach,
      clicks: e.clicks,
      linkClicks: e.link_clicks,
      metaPurchases: e.meta_purchases,
      metaPurchaseValue: e.meta_purchase_value == null ? null : Number(e.meta_purchase_value),
      status: e.status as SpendStatus,
      note: e.status_note,
      creatorName: creatorName.get(e.created_by_employee_id) ?? "—",
      createdAt: e.created_at,
    };
  };

  const rows = entries.map(buildRow);

  const totalsInput = rows.map((r) => ({
    totalExpenseInr: r.totalExpenseInr,
    amountInr: r.amountInr,
    taxAmountInr: r.taxAmountInr,
    impressions: r.impressions,
    reach: r.reach,
    clicks: r.clicks,
    linkClicks: r.linkClicks,
    metaPurchases: r.metaPurchases,
    metaPurchaseValue: r.metaPurchaseValue,
    status: r.status,
  }));
  // 2026-12-12 — official totals are APPROVED entries only; pending rows
  // get their own total and REJECTED rows count nowhere.
  const totals = summarizeApproved(totalsInput);
  const pendingTotals = summarizePending(totalsInput);

  // Daily and campaign roll-ups, from the same rows (no second query).
  // 2026-12-12 — APPROVED rows only, like the official totals: a draft or
  // rejected row must not move the official daily chart or campaign table.
  const dailyMap = new Map<string, MetaDailyPoint>();
  const campaignMap = new Map<string, MetaCampaignSummary>();
  for (const r of rows) {
    if (r.status !== "APPROVED") continue;
    const day = dailyMap.get(r.spendDate) ?? { date: r.spendDate, totalInr: 0, spendInr: 0 };
    day.totalInr += r.totalExpenseInr;
    day.spendInr += r.amountInr;
    dailyMap.set(r.spendDate, day);

    const key = r.campaignName;
    const c = campaignMap.get(key) ?? {
      campaignId: key,
      name: key,
      totalInr: 0,
      impressions: 0,
      clicks: 0,
      entries: 0,
    };
    c.totalInr += r.totalExpenseInr;
    c.impressions += r.impressions ?? 0;
    c.clicks += r.clicks ?? 0;
    c.entries += 1;
    campaignMap.set(key, c);
  }

  const campaignOptions: MetaCampaignOption[] = visibleCampaigns.map((c) => ({
    id: c.id,
    name: c.name,
    currency: c.currency,
    accountName: accountName.get(c.ad_account_id) ?? "—",
    storeId: c.store_id ?? null,
    storeName: c.store_id ? storeName.get(c.store_id) ?? "" : "",
    status: c.status,
  }));

  const campaignRows: CampaignListRow[] = visibleCampaigns.map((c) => ({
    id: c.id,
    name: c.name,
    accountName: accountName.get(c.ad_account_id) ?? "—",
    storeName: c.store_id ? storeName.get(c.store_id) ?? "" : "",
    status: c.status,
    objective: c.objective,
    currency: c.currency,
    dailyBudget: c.daily_budget == null ? null : Number(c.daily_budget),
    lifetimeBudget: c.lifetime_budget == null ? null : Number(c.lifetime_budget),
    startDate: c.start_date,
    endDate: c.end_date,
  }));

  // Attribution is optional at this stage — the table exists but is empty.
  // A failure here must not blank the spend screens.
  let attributedRevenueInr: number | null = null;
  let attributedOrders: number | null = null;
  try {
    const { data: attributions, error } = await supabase
      .from("ad_order_attributions")
      .select("revenue_inr, status, campaign_id")
      .in("company_id", companyIds)
      .eq("status", "ACTIVE");
    if (!error && attributions) {
      // 2026-12-12 — attribution money follows the same Store Access scope,
      // through the campaign it belongs to (the attribution row itself has
      // no store column).
      const scopedAttributions = storeScope
        ? attributions.filter((a) => visibleCampaignIds.has(a.campaign_id))
        : attributions;
      attributedOrders = scopedAttributions.length;
      attributedRevenueInr = scopedAttributions.reduce((s, a) => s + Number(a.revenue_inr ?? 0), 0);
      // An empty attribution list means "not connected yet", not "zero revenue".
      if (attributedOrders === 0) {
        attributedRevenueInr = null;
        attributedOrders = null;
      }
    }
  } catch {
    // leave null — the dashboard says "not connected"
  }

  // 2026-12-12 — per-store ROAS/CPA: OMS orders joined to spend by store +
  // effective date (po_date ?? order_date). Orders are read for the SAME
  // visible stores as the spend scope above — a restricted login never
  // even reads another store's revenue. The fetch widens to either date
  // in range (like page.tsx's reads); buildStoreRoas applies the exact
  // effective-date rule. A failed read degrades to spend-only rows — the
  // dashboard must not blank because of it.
  const visibleStoreIds = storeScope
    ? stores.filter((s) => canAccessMetaStore(s.id, storeScope)).map((s) => s.id)
    : stores.map((s) => s.id);
  let storeOrders: { id: string; ref_no: string | null; store_id: string; order_date: string | null; po_date: string | null; order_value_usd: number | null }[] = [];
  if (visibleStoreIds.length > 0) {
    try {
      const { data: orderRows, error: orderError } = await supabase
        .from("orders")
        .select("id, ref_no, store_id, order_date, po_date, order_value_usd")
        .in("store_id", visibleStoreIds)
        .or(`and(po_date.gte.${from},po_date.lte.${to}),and(order_date.gte.${from},order_date.lte.${to})`);
      if (!orderError && orderRows) {
        // Defence in depth: re-check scope here, never trust the DB filter
        // alone (the unit-test fake client ignores .in()).
        const visibleSet = new Set(visibleStoreIds);
        storeOrders = orderRows.filter((o) => visibleSet.has(o.store_id));
      }
    } catch {
      storeOrders = [];
    }
  }
  const approvedSpendByStore = new Map<string | null, number>();
  for (const e of entries) {
    if (e.status !== "APPROVED") continue;
    const key = visibleMetaStoreId(e.store_id, campaignById.get(e.campaign_id)?.store_id);
    approvedSpendByStore.set(key, (approvedSpendByStore.get(key) ?? 0) + Number(e.total_expense_inr ?? 0));
  }
  const storeRoas = buildStoreRoas({
    orders: storeOrders,
    approvedSpendByStore,
    storeName,
    from,
    to,
    usdToInr,
  });

  return {
    ...base,
    accounts: (accountsRes.data ?? []).map((a) => ({ id: a.id, companyId: a.company_id, name: a.name, currency: a.currency })),
    campaigns: campaignOptions,
    campaignRows,
    entries: rows.filter((r) => r.status !== "APPROVED").slice(0, 100),
    reportRows: rows.map((r) => ({
      id: r.id,
      spendDate: r.spendDate,
      campaignName: r.campaignName,
      accountName: r.accountName,
      currency: r.currency,
      amountSpent: r.amountSpent,
      exchangeRate: r.exchangeRate,
      amountInr: r.amountInr,
      taxAmountInr: r.taxAmountInr,
      totalExpenseInr: r.totalExpenseInr,
      impressions: r.impressions,
      reach: r.reach,
      clicks: r.clicks,
      linkClicks: r.linkClicks,
      metaPurchases: r.metaPurchases,
      status: r.status,
      creatorName: r.creatorName,
    })),
    approvals: rows
      .filter((r) => r.status === "SUBMITTED" || r.status === "UNDER_REVIEW" || r.status === "VERIFIED")
      .map((r) => ({
        id: r.id,
        spendDate: r.spendDate,
        campaignName: r.campaignName,
        creatorName: r.creatorName,
        currency: r.currency,
        amountSpent: r.amountSpent,
        amountInr: r.amountInr,
        taxAmountInr: r.taxAmountInr,
        totalExpenseInr: r.totalExpenseInr,
        status: r.status,
        note: r.note,
        createdAt: r.createdAt,
      })),
    totals,
    pendingTotals,
    daily: Array.from(dailyMap.values()).sort((a, b) => (a.date < b.date ? -1 : 1)),
    campaignSummaries: Array.from(campaignMap.values()).sort((a, b) => b.totalInr - a.totalInr),
    attributedRevenueInr,
    attributedOrders,
    storeRoas,
    revenueUsdToInr: usdToInr,
  };
}
