import Link from "next/link";
import { requireAnyCapability } from "@/lib/auth/require-capability";
import { redirect } from "next/navigation";
// 2026-12-11 — Meta Ads screens: same page, own tabs (owner's placement
// choice: "📣 Meta Ads ... order ad spend vale option ke sath rakho").
import { MetaSpendForm } from "./meta-spend-form";
import { MetaCampaigns } from "./meta-campaigns";
import { MetaDashboard } from "./meta-dashboard";
import { MetaReports } from "./meta-reports";
import { MetaApprovalQueue, MetaEntriesTable } from "./meta-entries-table";
// 2026-12-12 — "DAILY ENTRY VALE SECTION ME HI ADD KARNA PADE": setup +
// daily spend + approvals now sit inside the Daily Entry tab, so there is one
// advertising screen to learn instead of five.
import { MetaEntryPanel } from "./meta-entry-panel";
import { loadMetaData } from "./meta-data";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { AdSpendEntrySection } from "./ad-spend-entry-section";
import { AdSpendReportTable } from "./ad-spend-report-table";
// 2026-11-21 (part 2) — "DAILY ENTRY VALE SECTION SE NIKAL KAR ALAG TAB
// BANAO ... DAILY ORDER SHEET KE RIGHT ME": the daily advertisement sheet is
// its own fourth tab now, scoped to the same Store Access as the other three.
import { DailyAdReport } from "./daily-ad-report-table";
// 2026-11-21 (round 2) — "MONTH SELECT KARNE KA ... TOTAL BHI AAJAYE": the
// daily tab is month-based now (the current month stops at today), and its
// per-store targets live in store_ad_targets.
import { isoDaysBack, isoMonthDates, monthOptions, type DailyAdTarget } from "./daily-ad-report";
// 2026-10-15 — the Report tab's math (Amazon country split + statement
// verification) lives in its own module, same as the Daily Order Sheet's
// daily-sheet-stats.ts: page.tsx fetches/scopes, the module decides numbers.
import { buildAdSpendReport, type AdSpendReport, type AdSpendSpendRow } from "./ad-spend-stats";
// 2026-10-15b — live FX snapshot for the Amazon country-wise totals
// ("ACTUAL CONVERSION KE HISAB SE JO DAILY BASIS PAR UPDATE HO AUTOMATICLLY").
import { loadFxSnapshot } from "@/lib/fx/rates";
import { AMAZON_CURRENCIES } from "./amazon-countries";
// 2026-10-15 — "STORE KI MONTHLY STATEMENT SE BHI VERFY... OR LINK HO
// JAYE": the statement match is the SAME helper the Orders hub and the
// Store Expense Report use, so "verified" means the same thing everywhere.
import { matchMarketplaceFees } from "@/lib/orders/marketplace-fees";
// 2026-10-13 — Daily Order Sheet (third tab) + the PO-date month rule.
import { DailyOrderSheet, type DailyOrderSheetData } from "./daily-order-sheet";
// 2026-10-13 (part 2) — "1/2 2/2 JESE ORDER EK HI MANA JAYE": the sheet's
// numbers (base-PO order dedup + every breakdown) live in one pure module
// so the math can be stub-tested; this page only fetches and scopes.
import { buildDailySheet } from "./daily-sheet-stats";
import { todayIST } from "@/lib/attendance/ist-date";
import { storesForAdSpend } from "./store-scope";
// 2026-11-21 — the Daily Entry's channel metrics (Amazon / eBay / Etsy) and
// their 14-day chart read the same stored columns the save action writes.
import type { DailyAdMetaRow, DailyAdOrderRow, DailyAdSpendRow } from "./daily-ad-report";
// 2026-11-25 — one filtered+paged read for the entry list and its export.
import { listAdSpendEntries, parseEntryFilters } from "@/lib/ad-spend/entries";

/** The columns the Recent Entries list reads; ad_orders is optional because
 *  it ships in its own migration (db/2026-11-20e-…). */
type AdSpendListRow = {
  id: string;
  store_id: string;
  spend_date: string;
  country_code: string;
  budget_usd: number;
  spend_usd: number;
  updated_at: string;
  created_at?: string | null;
  deleted_at?: string | null;
  ad_orders?: number | null;
  clicks?: number | null;
  impressions?: number | null;
  visits?: number | null;
  etsy_visits_daily?: number | null;
  etsy_visits_monthly?: number | null;
  etsy_conversion_rate_monthly?: number | null;
  etsy_revenue_usd?: number | null;
  etsy_orders?: number | null;
  etsy_ad_clicks?: number | null;
  ad_revenue_usd?: number | null;
};

// Store-level Daily Spend tracking (pending item 3, 2026-08-08 —
// "STORE KI REPORT NIKALENGE TO EASY WAY MIL JAYEGI SABHI CHIJE EK DUSRE SE
// CONNECT RAHEGI"). Design confirmed with the user: QTY ORD and USD (order
// count / order value) are computed LIVE by joining `orders` here — never
// stored. Only Budget/Spend (USD) are genuinely external ad-platform
// numbers, entered manually per store per day into store_ad_spend (see
// db/2026-08-08-store-ad-spend.sql). Three tabs: Entry (today's/any day's
// Budget+Spend per store), Report (Daily master + Monthly roll-up, matching
// the old system's SUMMERY2026.html / MONTHLY REPORT.html shapes) and the
// Daily Order Sheet, and (2026-11-21) the Daily Ad Report.
//
// 2026-10-15 — two user-requested additions, both scoped exactly as asked:
//  (1) an AMAZON-only Country dimension — "AMAZON ME ALAG ALAG COUNTRY KE
//      HISAB SE BUDGT & SPEND HOTA HAI TO USKA MERE HISAB SE COUNTRY SECTION
//      OR BAN JAYE JO SIRF AMAZON PAR WORK KARE" (12 marketplace countries,
//      see amazon-countries.ts + db/2026-10-15-ad-spend-amazon-country.sql),
//  (2) a per-row STATEMENT VERIFICATION with a link into that store's own
//      statement for the month — "ETSY EBAY WEBSITE KA TO SAHI DATA HOTA HAI
//      BS YE STORE KI MONTHLY STATEMENT SE BHI VERFY NAHI HOTA HAI TO YE US
//      SE BHI VERFY HO JAYE TO SAHI HOYEGA OR LINK HO JAYE".
// The numbers themselves now live in ad-spend-stats.ts (pure, like
// daily-sheet-stats.ts), so screen / print / exports cannot disagree.
export default async function AdSpendPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  // 2026-12-11 — a Meta Ads reviewer/approver may not hold the Store Ad Spend
  // capability, so the page opens for either capability and a login without
  // ad_spend_entry is sent to the Meta tab instead of a Forbidden screen.
  const employee = await requireAnyCapability("ad_spend_entry", "meta_ads_view");
  const supabase = createServiceRoleClient();
  const sp = await searchParams;

  const META_TABS = ["meta", "meta-spend", "meta-approval", "meta-reports", "meta-campaigns"] as const;
  type Tab = "entry" | "report" | "sheet" | "daily" | (typeof META_TABS)[number];
  const requestedTab = typeof sp.tab === "string" ? sp.tab : "";
  const tab: Tab = (META_TABS as readonly string[]).includes(requestedTab)
    ? (requestedTab as Tab)
    : sp.tab === "report"
      ? "report"
      : sp.tab === "sheet"
        ? "sheet"
        : sp.tab === "daily"
          ? "daily"
          : "entry";
  const isMetaTab = (META_TABS as readonly string[]).includes(tab);
  if (!employee.capabilities.includes("ad_spend_entry") && !isMetaTab) {
    redirect("/dashboard/ad-spend?tab=meta");
  }
  const canSeeMeta = employee.capabilities.includes("meta_ads_view");
  const canMetaEntry = employee.capabilities.includes("meta_ads_entry");
  const canMetaReview = employee.capabilities.includes("meta_ads_review");
  const canMetaApprove = employee.capabilities.includes("meta_ads_approve");
  const companyFilter = typeof sp.company === "string" && sp.company ? sp.company : "";
  // 2026-11-21 — "store wise filter karne ka option nahi hai total filter ke
  // according update ho": an optional store filter. Applied HERE (server side)
  // so the report module never sees another store's rows — the tables, footer
  // totals and summary tiles all follow the filter by construction.
  const storeParam = typeof sp.store === "string" ? sp.store : "";
  // Daily Order Sheet's date: ?date=YYYY-MM-DD, defaulting to today (IST).
  const dateParam = typeof sp.date === "string" ? sp.date : "";
  const sheetDate = /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : todayIST();

  // 2026-08-08: "AD SPEND VALI JO ENTRY HAI VO SIRF UTNI HI ENTRY DIKHNI
  // CHAHIYE JIS BANDE KO JIS STORE PAR KAAM KAR RAHA HAI, BAKI JISKO APN
  // PERMISION DE USKO DIKHE COMPLEATE REPORT — ADMIN MD FINANCE KO DIKHE
  // JISME SABHI COMPANY STORE KA DATA DEKHA JA SAKE." Anyone with the
  // separate ad_spend_report_all capability (Finance/Higher Authority/MD/
  // Admin, or any role an Admin grants it to) sees everything. Everyone else
  // sees ONLY the store(s) ticked for them under Employees → Store Access
  // (employee_store_access, db/2026-08-08-employee-store-access.sql) —
  // 2026-11-21: "JISKE PASS JO STORE HO VAHI DIKHE SARE STORE NAHI", so a
  // company with no explicit store grant now shows no store at all instead
  // of every store of the company. The whole rule lives in store-scope.ts so
  // the three tabs and the save/delete actions can never disagree.
  // 2026-12-12 — the Meta setup (account + store campaigns) and its daily spend
  // entry live inside the Daily Entry tab, so that tab loads the Meta data too.
  const canSeeMetaOnEntry = canSeeMeta && tab === "entry";
  const canSeeAllStores = employee.capabilities.includes("ad_spend_report_all");
  // 2026-11-21 — the empty-module messages point straight at the Employees
  // page's Store Access banner (only admins can open that page).
  const storeAccessHref = employee.capabilities.includes("employee_admin")
    ? "/dashboard/admin/employees#store-access"
    : null;
  const storeScope = {
    companyIds: employee.companyIds,
    assignedStoreIds: employee.storeIds,
    canSeeAllStores,
  };

  const [{ data: companies }, { data: allStores }] = await Promise.all([
    supabase.from("companies").select("id, name").in("id", employee.companyIds).order("name"),
    supabase.from("stores").select("id, name, company_id").in("company_id", employee.companyIds).order("name"),
  ]);

  const stores = storesForAdSpend(allStores ?? [], storeScope);
  // Only companies that actually hold a store this login may work on are
  // offered as filters — an empty company would just show an empty Store
  // dropdown on all three tabs.
  const visibleCompanies = (companies ?? []).filter((c) => stores.some((s) => s.company_id === c.id));

  const entryFilters = parseEntryFilters(sp as Record<string, string | string[] | undefined>, stores.map((s) => s.id));

  const storeName = new Map((allStores ?? []).map((s) => [s.id, s.name]));
  const companyName = new Map((companies ?? []).map((c) => [c.id, c.name]));
  const storeCompanyId = new Map((allStores ?? []).map((s) => [s.id, s.company_id]));
  // The company filter narrows both the store list AND the report rows —
  // kept as the store rows themselves (not just their ids) so the report
  // module can tell an Amazon store from an Etsy/eBay/Website one.
  // An unknown/foreign store id is ignored (never widens the scope).
  const storeFilter = stores.some((s) => s.id === storeParam) ? storeParam : "";
  const scopedStores = stores.filter(
    (s) => (!companyFilter || s.company_id === companyFilter) && (!storeFilter || s.id === storeFilter)
  );
  const relevantStoreIds = scopedStores.map((s) => s.id);

  let report: AdSpendReport | null = null;
  let fx: Awaited<ReturnType<typeof loadFxSnapshot>> | null = null;
  let sheet: DailyOrderSheetData | null = null;
  const now = new Date(); // fine here — server-render time, not inside a workflow script
  const defaultMonth = now.toISOString().slice(0, 7);
  const month = typeof sp.month === "string" && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : defaultMonth;

  // 2026-12-23 (speed) — Meta data is independent of the Store Ad Spend tab
  // blocks, so its promise starts here and is awaited only where metaData is
  // needed. On the Daily Entry tab (which loads Meta setup + daily spend) this
  // saves a whole chain of serial queries per page load.
  let metaFrom = `${defaultMonth}-01`;
  let metaTo = todayIST();
  const metaPromise: Promise<Awaited<ReturnType<typeof loadMetaData>> | null> =
    (isMetaTab || canSeeMetaOnEntry) && canSeeMeta
      ? (async () => {
          const fromParam = typeof sp.from === "string" ? sp.from : "";
          const toParam = typeof sp.to === "string" ? sp.to : "";
          if (/^\d{4}-\d{2}-\d{2}$/.test(fromParam)) metaFrom = fromParam;
          if (/^\d{4}-\d{2}-\d{2}$/.test(toParam)) metaTo = toParam;
          if (sp.range === "7" || sp.range === "30") metaFrom = isoDaysBack(metaTo, Number(sp.range))[0] ?? metaFrom;
          // 2026-12-12 — Meta totals follow the same Store Access as the other tabs:
          // `stores` is already storesForAdSpend-scoped above, so its ids are exactly
          // what this login may work on (all stores only with ad_spend_report_all).
          // 2026-12-12 (ROAS) — the Meta dashboard's per-store revenue converts
          // order USD at the same live rate the Amazon country strip uses. Loaded
          // for the Meta dashboard only (daily reads unchanged); a failed load
          // leaves revenue blank rather than breaking the page.
          let metaUsdToInr: number | null = null;
          if (tab === "meta") {
            try {
              metaUsdToInr = (await loadFxSnapshot(supabase, ["USD"])).usdToInr;
            } catch {
              metaUsdToInr = null;
            }
          }
          return loadMetaData(supabase, employee.companyIds, metaFrom, metaTo, storeScope, metaUsdToInr);
        })()
      : Promise.resolve(null);

  let recentEntries: {
    id: string;
    storeId: string;
    storeName: string;
    companyName: string;
    date: string;
    countryCode: string;
    budget: number;
    spend: number;
    adOrders: number | null;
    clicks: number | null;
    impressions: number | null;
    visits: number | null;
    etsyVisitsDaily: number | null;
    etsyVisitsMonthly: number | null;
    etsyConversionRateMonthly: number | null;
    etsyRevenueUsd: number | null;
    etsyOrders: number | null;
    etsyAdClicks: number | null;
    adRevenueUsd: number | null;
    enteredAt: string;
    created: string;
    updated: string;
  }[] = [];
  // 2026-11-25 — the entry list is filtered + paged by the URL (store, date
  // range, search) and the same filter set drives the CSV/Excel export.
  let recentTotal = 0;
  let recentPage = 1;
  let deletedEntries: typeof recentEntries = [];
  // 2026-11-21 — the channel chart's history (last 14 days) and the Etsy
  // monthly spend % (this month's summed spend) share this read.
  let channelRows: DailyAdSpendRow[] = [];
  // The Daily Ad Report tab's own 30-day read (spend rows + our orders),
  // scoped exactly like every other tab: the login's stores only, unless the
  // login holds ad_spend_report_all (MD/Admin/Finance) and therefore sees all.
  let dailySpendRows: DailyAdSpendRow[] = [];
  let dailyOrderRows: DailyAdOrderRow[] = [];
  // Meta (Facebook/Instagram) reach for the same stores/days — a people
  // count, so no currency conversion touches it. Read even when the login
  // lacks meta_ads_view: reach belongs to the sheet, not the Meta tab.
  let dailyMetaRows: DailyAdMetaRow[] = [];
  // 2026-12-12 — live 1-USD-in-INR for the daily sheet's INR Meta entries.
  // The builder converts them into the USD sheet (and ROAS spend); without
  // a rate it keeps the ₹ amount separate and flags the row instead.
  let dailyMetaUsdToInr: number | null = null;
  // 2026-12-23 — store_id → date its Meta campaign was closed, so the sheet
  // and its CSV can say "CLOSED on …" instead of looking like a live one.
  let dailyMetaClosedOn: Record<string, string> = {};
  // 2026-11-21 (round 2) — the month the daily tab is showing. Validated
  // here; a past month is whole, the current month stops at today.
  const dailyMonth =
    typeof sp.month === "string" && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : defaultMonth;
  // 2026-11-21 (round 3) — quick rolling windows next to the month select:
  // ?range=7 / 30 / 90. A range and a month are mutually exclusive; a range
  // wins because it is the more specific choice in the URL. Pacing is only
  // shown for a calendar month (a rolling window has no "month budget").
  const dailyRange =
    sp.range === "7" ? 7 : sp.range === "30" ? 30 : sp.range === "90" ? 90 : null;
  const dailyDates = dailyRange ? isoDaysBack(todayIST(), dailyRange) : isoMonthDates(dailyMonth, todayIST());
  const dailyMonthOptions = monthOptions(todayIST(), 12);
  const dailyTargets: Record<string, DailyAdTarget> = {};
  if (tab === "entry") {
    const allStoreIds = (stores ?? []).map((s) => s.id);
    const today = todayIST();
    const chartFromDate = new Date(`${today}T00:00:00Z`);
    // 30 days feeds the daily advertisement report; the trend chart slices
    // its own last 14 out of the same rows.
    chartFromDate.setUTCDate(chartFromDate.getUTCDate() - 29);
    const chartFrom = chartFromDate.toISOString().slice(0, 10);
    const monthFrom = `${defaultMonth}-01`;
    const from = chartFrom < monthFrom ? chartFrom : monthFrom;
    // 2026-12-23 (speed) — history, the paged entry list and the admin's
    // recently-deleted rows are independent reads: one batch instead of
    // three serial round-trips.
    const [{ data: historyData }, listed, { data: deleted }] = await Promise.all([
      (async (): Promise<{ data: unknown[] | null }> => {
        if (allStoreIds.length === 0) return { data: [] };
        // "*" so the optional metric columns simply come back when their
        // migration has been run, and are absent (→ null) before that.
        const { data } = await supabase
          .from("store_ad_spend")
          .select("*")
          .in("store_id", allStoreIds)
          .gte("spend_date", from);
        return { data: (data ?? null) as unknown[] | null };
      })(),
      listAdSpendEntries(supabase, {
        ...entryFilters,
        storeName: (id) => storeName.get(id) ?? "",
      }),
      (async (): Promise<{ data: AdSpendListRow[] | null }> => {
        if (!canSeeAllStores) return { data: null };
        const { data } = await supabase
          .from("store_ad_spend")
          .select("*")
          .in("store_id", allStoreIds)
          .not("deleted_at", "is", null)
          .order("deleted_at", { ascending: false })
          .limit(50);
        return { data: (data ?? null) as unknown as AdSpendListRow[] | null };
      })(),
    ]);
    // Soft-deleted days must not reach the trend chart or the Etsy
    // monthly-spend tile (2026-11-25); filtered here so a database that
    // has not run the soft-delete migration still works.
    channelRows = ((historyData ?? []) as unknown as (DailyAdSpendRow & { deleted_at?: string | null })[]).filter(
      (r) => !r.deleted_at
    );
    // country_code rides along so an Amazon day's rows are told apart; the
    // entry timestamp is created_at (first save) and updated_at (last change).
    const mapEntry = (r: AdSpendListRow) => ({
      id: r.id,
      storeId: r.store_id,
      storeName: storeName.get(r.store_id) ?? "—",
      companyName: companyName.get(storeCompanyId.get(r.store_id) ?? "") ?? "—",
      date: r.spend_date,
      countryCode: r.country_code ?? "",
      budget: Number(r.budget_usd ?? 0),
      spend: Number(r.spend_usd ?? 0),
      adOrders: typeof r.ad_orders === "number" ? r.ad_orders : null,
      clicks: typeof r.clicks === "number" ? r.clicks : null,
      impressions: typeof r.impressions === "number" ? r.impressions : null,
      visits: typeof r.visits === "number" ? r.visits : null,
      etsyVisitsDaily: typeof r.etsy_visits_daily === "number" ? r.etsy_visits_daily : null,
      etsyVisitsMonthly: typeof r.etsy_visits_monthly === "number" ? r.etsy_visits_monthly : null,
      etsyConversionRateMonthly:
        typeof r.etsy_conversion_rate_monthly === "number" ? r.etsy_conversion_rate_monthly : null,
      etsyRevenueUsd: typeof r.etsy_revenue_usd === "number" ? r.etsy_revenue_usd : null,
      etsyOrders: typeof r.etsy_orders === "number" ? r.etsy_orders : null,
      etsyAdClicks: typeof r.etsy_ad_clicks === "number" ? r.etsy_ad_clicks : null,
      adRevenueUsd: typeof r.ad_revenue_usd === "number" ? r.ad_revenue_usd : null,
      // 2026-11-25 — the entry time (when it was first saved) and the last
      // change are now separate columns; older rows only have updated_at.
      enteredAt: r.created_at ?? r.updated_at,
      created: r.created_at ?? "",
      updated: r.updated_at ?? "",
    });

    // 2026-11-25 — the list now honours the store/date/search filters in the
    // URL and pages 25 at a time instead of silently showing the last 30
    // rows of everything. Same query the export uses (lib/ad-spend/entries).
    // (Listed above, in the same batch as the history and deleted reads.)
    recentTotal = listed.total;
    recentPage = listed.page;
    recentEntries = listed.rows.map((row) => mapEntry(row as unknown as AdSpendListRow));

    // Admin-only: soft-deleted rows, so a delete can be undone rather than
    // being gone for good. (Read above, in the same batch.)
    deletedEntries = ((deleted ?? []) as unknown as AdSpendListRow[]).map((row) => mapEntry(row));
  }

  if (tab === "daily") {
    const allStoreIds = stores.map((s) => s.id);
    if (allStoreIds.length > 0 && dailyDates.length > 0) {
      const from = dailyDates[0];
      const to = dailyDates[dailyDates.length - 1];
      const [{ data: dailySpend }, { data: dailyOrders }, { data: targetRows }, { data: metaReach }, { data: metaClosedRows }] =
        await Promise.all([
        supabase
          .from("store_ad_spend")
          .select("*")
          .in("store_id", allStoreIds)
          .gte("spend_date", from)
          .lte("spend_date", to),
        // Organic side of the sheet: same columns and same PO-date rule the
        // Daily Order Sheet uses (the report module applies the rule).
        supabase
          .from("orders")
          .select("id, ref_no, store_id, order_date, po_date, order_value_usd, buyer_country, destination_country")
          .in("store_id", allStoreIds)
          .or(
            `and(po_date.gte.${from},po_date.lte.${to}),and(order_date.gte.${from},order_date.lte.${to})`
          ),
        // Monthly budget / ROAS target per store (its own migration).
        supabase
          .from("store_ad_targets")
          .select("store_id, monthly_budget_usd, roas_target")
          .in("store_id", allStoreIds),
        // Meta figures for the same stores/days. store_id comes from the
        // campaign (ad_spend_entries.store_id, written at entry time);
        // REJECTED rows are excluded exactly like meta-data.ts roll-ups.
        // A DB that has NOT run the Meta migration simply errors here and
        // the sheet shows Meta 0s — the rest of the read is untouched.
        supabase
          .from("ad_spend_entries")
          .select("store_id, spend_date, impressions, clicks, link_clicks, reach, amount_spent, currency, meta_purchases")
          .in("company_id", employee.companyIds)
          .gte("spend_date", from)
          .lte("spend_date", to)
          .neq("status", "REJECTED")
          .is("deleted_at", null),
        // Closed Meta campaigns (ARCHIVED + end_date). A DB that has NOT run
        // the Meta migration errors here and the sheet shows no close note.
        supabase
          .from("ad_campaigns")
          .select("store_id, end_date")
          .in("store_id", allStoreIds)
          .eq("status", "ARCHIVED")
          .is("deleted_at", null),
      ]);
      const closedMap: Record<string, string> = {};
      for (const c of metaClosedRows ?? []) {
        if (c.store_id && allStoreIds.includes(c.store_id) && c.end_date) {
          const closedOn = String(c.end_date).slice(0, 10);
          if (!closedMap[c.store_id] || closedOn > closedMap[c.store_id]) closedMap[c.store_id] = closedOn;
        }
      }
      dailyMetaClosedOn = closedMap;
      // Soft-deleted days never reach the report (2026-11-25); filtered here
      // so the read also works on a database without the soft-delete columns.
      dailySpendRows = ((dailySpend ?? []) as unknown as (DailyAdSpendRow & { deleted_at?: string | null })[]).filter(
        (r) => !r.deleted_at
      );
      dailyOrderRows = (dailyOrders ?? []) as unknown as DailyAdOrderRow[];
      // Live rate for INR Meta conversion. A failed load leaves the rate
      // null: the sheet then shows the ₹ amount separately with a warning
      // instead of a quiet $0 (the page itself never breaks).
      try {
        dailyMetaUsdToInr = (await loadFxSnapshot(supabase, ["USD"])).usdToInr;
      } catch {
        dailyMetaUsdToInr = null;
      }
      // Meta reach rows outside this login's stores (a campaign may point
      // at a store the login cannot see) are dropped by the builder filter
      // and by this scope check alike.
      dailyMetaRows = ((metaReach ?? []) as DailyAdMetaRow[]).filter(
        (r) => r.store_id != null && allStoreIds.includes(r.store_id)
      );
      for (const t of targetRows ?? []) {
        if (!allStoreIds.includes(t.store_id)) continue;
        dailyTargets[t.store_id] = {
          monthlyBudgetUsd: t.monthly_budget_usd === null ? null : Number(t.monthly_budget_usd),
          roasTarget: t.roas_target === null ? null : Number(t.roas_target),
        };
      }
    }
  }

  if (tab === "report" && relevantStoreIds.length > 0) {
    const monthStart = `${month}-01`;
    const [y, m] = month.split("-").map(Number);
    const monthEnd = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); // last day of month

    // 2026-11-20 — ad_orders (ad-platform attributed orders) is read alongside
    // Budget/Spend when its migration has been run; until then the older
    // column list is used and the report simply hides the ad/organic split.
    const spendQuery = async (withAdOrders: boolean) => {
      const res = withAdOrders
        ? await supabase
            .from("store_ad_spend")
            .select("*")
            .in("store_id", relevantStoreIds)
            .gte("spend_date", monthStart)
            .lte("spend_date", monthEnd)
        : await supabase
            .from("store_ad_spend")
            .select("id, store_id, spend_date, country_code, budget_usd, spend_usd")
            .in("store_id", relevantStoreIds)
            .gte("spend_date", monthStart)
            .lte("spend_date", monthEnd);
      return { data: (res.data ?? []) as unknown as AdSpendSpendRow[], error: res.error };
    };

    const [{ data: orders }, spendRes] = await Promise.all([
      // 2026-10-13 — "order date ki bajaye po date se clear ho": an order
      // belongs to the month its PO DATE falls in (blank PO date falls
      // back to the entry/order date — the effective date below). The
      // fetch is widened to EITHER date inside the month, then filtered on
      // the effective date in the loop — so an order entered in October
      // but PO'd in September lands in SEPTEMBER's roll-up, never both.
      // 2026-10-15 — id/company_id/marketplace_order_no ride along for the
      // statement verification, buyer_country for the Amazon country
      // split; both are read-only extras the same row already has.
      supabase
        .from("orders")
        .select(
          "id, company_id, store_id, order_date, po_date, order_value_usd, marketplace_order_no, buyer_country, destination_country"
        )
        .in("store_id", relevantStoreIds)
        .or(
          `and(po_date.gte.${monthStart},po_date.lte.${monthEnd}),and(order_date.gte.${monthStart},order_date.lte.${monthEnd})`
        ),
      spendQuery(true),
    ]);
    const spend = ((spendRes.error ? (await spendQuery(false)).data : spendRes.data) ?? []).filter(
      (r) => !(r as AdSpendSpendRow & { deleted_at?: string | null }).deleted_at
    );

    const monthOrders = orders ?? [];
    // 2026-10-15 — "STORE KI MONTHLY STATEMENT SE BHI VERFY... OR LINK HO
    // JAYE": which of this month's orders actually appear in their store's
    // imported marketplace statement (Etsy Ledger / eBay Tax Invoice /
    // Amazon Transactions), matched by marketplace order no. — the same
    // helper the Orders hub and Store Expense Report call, so all three
    // agree by construction.
    const matches = await matchMarketplaceFees(supabase, monthOrders, employee.companyIds);

    // All of the aggregation — country split included — is in
    // ad-spend-stats.ts (pure, so it can be stub-tested); this page only
    // fetched and scoped.
    report = buildAdSpendReport({
      month,
      orders: monthOrders,
      spendRows: spend ?? [],
      stores: scopedStores,
      companyName,
      matches,
    });

    // 2026-10-15b — the loader keeps the rates fresh on its own: it re-pulls
    // from the provider once the cached snapshot is 12h old. 2026-11-21 — the
    // report's money columns are USD only again, so the snapshot is loaded
    // only when the Amazon country section (its pre-existing conversion
    // strip) is actually rendered. It never breaks the page either way.
    if (report.hasAmazonStore) fx = await loadFxSnapshot(supabase, AMAZON_CURRENCIES);
  }

  // 2026-10-13 — "DAILY ORDER SHEET ... AAJ SABHI STORE PAR KITNE ORDER
  // AMMOUNT QTY ... COUNTRY WISE, SKU WISE, SIZE WISE (AGAR NAHI BANA
  // HUA TO BANAO ISME)": one day, same store scoping as the Report tab,
  // headline totals + store/country/SKU/size breakdowns. Same effective-
  // date rule as the Monthly Roll-up (PO date, fallback order date) so
  // the two views can never disagree about which day an order belongs to.
  if (tab === "sheet" && relevantStoreIds.length > 0) {
    // id + ref_no ride along for the 2026-10-13 (part 2) features:
    // ref_no is the PO no. the base-PO dedup counts on, and the day's
    // ids feed the Generate-PO-File link (see daily-sheet-stats.ts).
    const { data: sheetOrders } = await supabase
      .from("orders")
      .select(
        "id, ref_no, store_id, order_date, po_date, qty, order_value_usd, sku_label, size_label, buyer_country, destination_country"
      )
      .in("store_id", relevantStoreIds)
      .or(`po_date.eq.${sheetDate},order_date.eq.${sheetDate}`);

    sheet = buildDailySheet({
      orders: sheetOrders ?? [],
      date: sheetDate,
      storeName,
      companyName,
      storeCompanyId,
    });
  }

  // ── Meta Ads data (only when one of its tabs is open, so the existing tabs
  // keep their current load cost) ─────────────────────────────────────────
  // 2026-12-23 (speed) — started ABOVE (metaPromise) so it loads alongside
  // the other tabs' reads instead of after them.
  let metaData: Awaited<ReturnType<typeof loadMetaData>> | null = null;
  if (metaPromise) metaData = await metaPromise;
  const editEntryId = typeof sp.entry === "string" ? sp.entry : typeof sp.meta_entry === "string" ? sp.meta_entry : "";
  const editEntry = editEntryId ? metaData?.entries.find((e) => e.id === editEntryId) ?? null : null;

  const tabClass = (active: boolean) =>
    `rounded-lg px-3 py-1.5 text-xs font-semibold transition ${active ? "bg-amber-500 text-white" : "border border-slate-200 bg-white text-slate-500 hover:bg-slate-50"}`;

  return (
    <div>
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">📈 Store Ad Spend</h1>
          {!canSeeAllStores && (
            <p className="mt-1 text-xs text-amber-700">
              {stores.length > 0 ? (
                <>
                  All three tabs show only the store(s) assigned to you under{" "}
                  {storeAccessHref ? (
                    <Link href={storeAccessHref} className="font-semibold underline hover:text-amber-900">
                      Employees → Store Access
                    </Link>
                  ) : (
                    <b>Employees → Store Access</b>
                  )}{" "}
                  (never every store of a company). The complete report is shown to logins approved for it
                  (ad_spend_report_all — MD/Admin/Finance by default).
                </>
              ) : (
                <>
                  No store is assigned to your login yet. Ask an Admin to tick your store(s) under{" "}
                  {storeAccessHref ? (
                    <Link href={storeAccessHref} className="font-semibold underline hover:text-amber-900">
                      Employees → Store Access
                    </Link>
                  ) : (
                    <b>Employees → Store Access</b>
                  )}{" "}
                  — only the stores given to you are shown here.
                </>
              )}
            </p>
          )}
        </div>
        <Link
          href="/dashboard"
          className="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
        >
          ← Dashboard
        </Link>
      </div>

      <div className="mb-4 flex flex-wrap gap-2">
        <Link href="/dashboard/ad-spend?tab=entry" className={tabClass(tab === "entry")}>Daily Entry</Link>
        <Link href="/dashboard/ad-spend?tab=report" className={tabClass(tab === "report")}>Report</Link>
        <Link href="/dashboard/ad-spend?tab=sheet" className={tabClass(tab === "sheet")}>🧾 Daily Order Sheet</Link>
        <Link href="/dashboard/ad-spend?tab=daily" className={tabClass(tab === "daily")}>
          📋 Daily Ad Report
        </Link>
        {canSeeMeta && <span className="mx-1 hidden h-6 w-px self-center bg-slate-200 sm:block" />}
        {/* 2026-12-12 — one Meta tab only. Setup, daily spend and approvals are
            inside Daily Entry now; this tab is the read-only overview. */}
        {canSeeMeta && (
          <Link href="/dashboard/ad-spend?tab=meta" className={tabClass(tab === "meta")}>
            📣 Meta Dashboard
          </Link>
        )}
      </div>

      {isMetaTab ? (
        !canSeeMeta ? (
          <p className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            Your role does not have Meta Ads access. Ask an admin to grant it on Roles & Permissions.
          </p>
        ) : !metaData ? null : !metaData.ok ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            <p className="font-semibold">Meta Ads tables are not ready.</p>
            <p className="mt-1">
              Run <b>db/2026-12-11a-meta-ads-manual.sql</b> in the Supabase SQL editor, then reload this page.
            </p>
            {metaData.error && <p className="mt-1 text-xs">{metaData.error}</p>}
          </div>
        ) : tab === "meta" ? (
          <MetaDashboard
            totals={metaData.totals}
            pendingTotals={metaData.pendingTotals}
            daily={metaData.daily}
            campaigns={metaData.campaignSummaries}
            storeRoas={metaData.storeRoas}
            revenueUsdToInr={metaData.revenueUsdToInr}
            from={metaFrom}
            to={metaTo}
          />
        ) : tab === "meta-spend" ? (
          <div className="space-y-4">
            <MetaSpendForm
              campaigns={metaData.campaigns}
              accounts={metaData.accounts}
              rates={{}}
              today={todayIST()}
              canAddAccount={canMetaApprove}
              editEntry={editEntry}
            />
            {editEntry && (
              <p className="text-xs text-sky-700">
                You are editing an existing entry. To start a new one, open the plain Daily Ad Spend tab.
              </p>
            )}
            <div>
              <h3 className="mb-2 text-sm font-semibold text-slate-800">Recent entries</h3>
              <MetaEntriesTable
                rows={metaData.entries}
                canSubmit={canMetaEntry}
                canReview={canMetaReview}
                canApprove={canMetaApprove}
                emptyText="No Meta entry in this period yet."
              />
            </div>
          </div>
        ) : tab === "meta-approval" ? (
          <MetaApprovalQueue rows={metaData.approvals} canReview={canMetaReview} canApprove={canMetaApprove} />
        ) : tab === "meta-reports" ? (
          <MetaReports rows={metaData.reportRows} />
        ) : (
          <MetaCampaigns
            accounts={metaData.accounts}
            stores={(stores ?? []).map((s) => ({ id: s.id, name: s.name }))}
            campaigns={metaData.campaignRows}
            canCreate={canMetaEntry}
          />
        )
      ) : tab === "entry" ? (
        <div className="space-y-8">
          <AdSpendEntrySection
            companies={visibleCompanies}
            stores={stores ?? []}
            recentEntries={recentEntries}
            channelRows={channelRows}
            month={defaultMonth}
            filters={{
              storeId: entryFilters.storeId,
              from: entryFilters.from,
              to: entryFilters.to,
              q: entryFilters.q,
            }}
            total={recentTotal}
            page={recentPage}
            pageSize={entryFilters.pageSize}
            canRestore={canSeeAllStores}
            deletedEntries={deletedEntries}
          />
          {canSeeMeta && metaData && metaData.ok && (
            <div id="meta-spend" className="scroll-mt-6">
              <MetaEntryPanel
                accounts={metaData.accounts}
                campaigns={metaData.campaigns}
                stores={(stores ?? []).map((s) => ({ id: s.id, name: s.name, company_id: s.company_id }))}
                companies={visibleCompanies.map((c) => ({ id: c.id, name: c.name }))}
                entries={metaData.entries}
                approvals={metaData.approvals}
                today={todayIST()}
                canSetup={canMetaApprove}
                canEnter={canMetaEntry}
                canReview={canMetaReview}
                canApprove={canMetaApprove}
                editEntry={editEntry}
              />
            </div>
          )}
          {canSeeMeta && metaData && !metaData.ok && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
              <p className="font-semibold">Meta Ads tables are not ready.</p>
              <p className="mt-1">
                Run <b>db/2026-12-11a-meta-ads-manual.sql</b> in the Supabase SQL editor, then reload this page.
              </p>
              {metaData.error && <p className="mt-1 text-xs">{metaData.error}</p>}
            </div>
          )}
        </div>
      ) : tab === "daily" ? (
        <DailyAdReport
          stores={(stores ?? []).map((s) => ({
            ...s,
            companyName: companyName.get(s.company_id) ?? "",
          }))}
          spendRows={dailySpendRows}
          orderRows={dailyOrderRows}
          metaRows={dailyMetaRows}
          metaUsdToInr={dailyMetaUsdToInr}
          dates={dailyDates}
          month={dailyMonth}
          range={dailyRange}
          monthOptions={dailyMonthOptions}
          targets={dailyTargets}
          metaClosedOn={dailyMetaClosedOn}
          initialStore={storeFilter}
          canSeeAllStores={canSeeAllStores}
          canEditTargets={canSeeAllStores}
          storeAccessHref={storeAccessHref}
        />
      ) : tab === "sheet" ? (
        <DailyOrderSheet
          companies={visibleCompanies}
          filters={{ date: sheetDate, companyId: companyFilter }}
          data={sheet}
          storeAccessHref={storeAccessHref}
        />
      ) : (
        <AdSpendReportTable
          companies={visibleCompanies}
          stores={stores ?? []}
          filters={{ month, companyId: companyFilter, storeId: storeFilter }}
          dailyRows={report?.dailyRows ?? []}
          monthlyRows={report?.monthlyRows ?? []}
          amazonCountryRows={report?.amazonCountryRows ?? []}
          hasAmazonStore={report?.hasAmazonStore ?? false}
          hasAdOrderData={report?.hasAdOrderData ?? false}
          fx={fx}
        />
      )}
    </div>
  );
}
