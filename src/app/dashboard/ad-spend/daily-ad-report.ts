// 2026-11-21 — the user's Amazon / Etsy / eBay advertisement sheet: one row
// per day, per store (Amazon per marketplace country), with the organic sales
// numbers on the left and the ad-platform numbers on the right, exactly like
// the screenshots they shared:
//
//   DATE | TOTAL ORD | TOTAL SPEND | VISIT | ORDER | ORD AMT |
//   VIEWS | CLICKS | CTR | BUDGET | SPEND | REVENUE | AD ORDER
//
// Pure math only, like ad-spend-stats.ts / daily-sheet-stats.ts: page.tsx
// fetches the spend rows + orders, this module decides every number, and the
// table component only renders what it is handed. Organic order counts use
// the same base-PO rule as the Daily Order Sheet (PO-A926-1/2 + -2/2 = ONE
// order), and an order belongs to the day its PO date falls on.
//
// 2026-11-21 (round 2) — the user asked for a MONTH selector (not a fixed
// 30-day window) and a corner TOTAL of everything, so the builder now takes
// an explicit list of dates (isoMonthDates below) and also returns, per
// store: ROAS / ACoS, the days whose ad entry is missing, budget pacing and
// data-quality flags. Still pure — every one of those is tested.
import {
  AMAZON_COUNTRIES,
  amazonCodeForCountryLabel,
  amazonCountryLabel,
  isAmazonStore,
} from "./amazon-countries";
import { basePoKey, canonicalCountry } from "./daily-sheet-stats";
import { ctrPct, type ChannelMetricRow, type StoreChannel } from "./channel-metrics";

/** A stored store_ad_spend row, as far as this report cares. */
export type DailyAdSpendRow = ChannelMetricRow & {
  country_code?: string | null;
  budget_usd?: number | null;
  ad_orders?: number | null;
  /** 2026-11-21 (round 2) — the ad platform's own daily revenue (Amazon /
   *  eBay). NULL on older rows; the Etsy monthly figure still comes from
   *  etsy_revenue_usd. See db/2026-11-21b-ad-spend-report-upgrades.sql. */
  ad_revenue_usd?: number | null;
};

/** One system order line, as far as this report cares. */
export type DailyAdOrderRow = {
  id: string;
  ref_no: string | null;
  store_id: string;
  order_date: string | null;
  po_date: string | null;
  order_value_usd: number | null;
  /** Also on amazon-countries.ts's path — buyer country wins, else destination. */
  buyer_country: string | null;
  destination_country: string | null;
};

/**
 * One day's Meta (Facebook/Instagram) figures for one store, from
 * ad_spend_entries. Money is in the entry's own currency (usually USD).
 * The sheet is USD, so the builder converts INR entries at the live rate
 * the page passes in (`metaUsdToInr`); when no rate is available the INR
 * amount is kept apart (metaSpendInrUnconverted) and flagged, never
 * silently dropped and never added as if it were rupees= dollars.
 * Reach is a count of people, never converted. REJECTED rows never reach
 * the builder (same rule as meta-data.ts daily/campaign roll-ups). Store
 * is resolved from the campaign's store_id at load time (page.tsx), so a
 * Meta-only day still shows in this sheet for the right store.
 */
export type DailyAdMetaRow = {
  store_id: string;
  spend_date: string;
  impressions: number | null;
  clicks: number | null;
  link_clicks: number | null;
  reach: number | null;
  /** Spend in the entry's currency (amount_spent). */
  amount_spent: number | null;
  currency: string | null;
  meta_purchases: number | null;
};

/** Meta spend kept apart because its currency is neither USD nor INR.
 *  The sheet never converts it and never mixes it into a USD figure. */
export type UnconvertedMetaSpend = {
  currency: string;
  amount: number;
};

export type DailyAdReportRow = {
  date: string;
  /** Organic orders + ad-platform attributed orders (normal ads + Meta). */
  totalOrders: number;
  /** Normal ads spend + Meta spend (both USD). */
  totalSpendUsd: number;
  visits: number;
  orders: number;
  orderAmountUsd: number;
  /** Normal ads (Amazon/Etsy/eBay entry). */
  views: number;
  clicks: number;
  ctr: number;
  budgetUsd: number;
  spendUsd: number;
  revenueUsd: number;
  adOrders: number;
  /** Meta (Facebook/Instagram) figures for the day, kept apart from the
   *  normal-ads columns above so the two are never mixed. 0 when no Meta
   *  entry exists for that store/day. */
  metaViews: number;
  metaClicks: number;
  metaCtr: number;
  metaSpendUsd: number;
  metaOrders: number;
  /** INR Meta spend that could NOT be converted to USD (no live rate was
   *  passed in). Kept out of every USD figure — including ROAS spend —
   *  and shown separately with a warning, so the USD totals are never
   *  quietly inflated. 0 whenever the conversion happened. */
  metaSpendInrUnconverted: number;
  /** Meta spend in currencies other than USD and INR (for example EUR).
   *  Shown apart with a warning; never in any USD figure. Empty when
   *  there is none. */
  metaSpendOtherUnconverted: UnconvertedMetaSpend[];
  /** Meta reach for the day. A count, never converted;
   *  0 when no Meta entry exists for that store/day. */
  reach: number;
  /** Revenue ÷ spend (0 when nothing was spent). */
  roas: number;
  /** Spend ÷ revenue × 100 (0 when there is no revenue). */
  acos: number;
  /** false for a day with no ad entry and no order — rendered as a 0 row. */
  hasData: boolean;
};

export type DailyAdReportGroup = {
  /** "" = all countries of the store (non-Amazon stores only ever have ""). */
  countryCode: string;
  label: string;
  /** Oldest → newest. */
  rows: DailyAdReportRow[];
  totals: Omit<DailyAdReportRow, "date">;
  /** Which figures this group OWNS. A combined Amazon group repeats every
   *  country bucket's normal ads/orders (that is how it can show store-level
   *  Meta next to store-level normal ads), so summing every group's totals
   *  would count normal figures twice. `accounting: "owned"` groups are the
   *  only ones a file or a reader may ADD together into one store total.
   *  The combined group exposes the Meta figures exactly once, so it is
   *  `accounting: "detail"` when country groups exist; without countries it
   *  is the store's only group and is `owned`. Default when absent: `owned`
   *  (non-Amazon and no-country cases). */
  accounting?: "owned" | "detail";
};

/** A store's monthly target (store_ad_targets) — both fields optional. */
export type DailyAdTarget = {
  monthlyBudgetUsd: number | null;
  roasTarget: number | null;
};

export const EMPTY_AD_TARGET: DailyAdTarget = { monthlyBudgetUsd: null, roasTarget: null };

/** How the month's spend is tracking against its budget. */
export type DailyAdPacing = {
  monthBudgetUsd: number;
  spendUsd: number;
  /** Days in the selected month (whole month, not just the elapsed part). */
  daysInMonth: number;
  /** Days the selected range actually covers (today clamps the current month). */
  daysElapsed: number;
  /** Budget × daysElapsed ÷ daysInMonth — where spend should be right now. */
  expectedToDateUsd: number;
  /** Spend ÷ daysElapsed × daysInMonth. */
  projectedUsd: number;
  /** Spend vs the expected-to-date figure, as a percentage. */
  pacePct: number | null;
  /** Projected spend is over the month budget. */
  overBudget: boolean;
};

export type DailyAdAnomaly = {
  date: string;
  kind: "spend-no-orders" | "clicks-over-views" | "ctr-drop";
  message: string;
};

export type DailyAdReportStore = {
  storeId: string;
  storeName: string;
  companyName: string;
  channel: StoreChannel;
  isAmazon: boolean;
  groups: DailyAdReportGroup[];
  totals: Omit<DailyAdReportRow, "date">;
  /** Dates in range where the store had orders but no ad entry at all. */
  missingEntryDates: string[];
  /** Only when the store has a monthly budget target. */
  pacing: DailyAdPacing | null;
  /** True when this store has INR Meta spend that could not be converted
   *  (no live rate reached the builder). The sheet then carries a visible
   *  note with the unconverted ₹ amount instead of a quiet $0. */
  hasUnconvertedMetaInr: boolean;
  /** True when this store has Meta spend in a currency other than USD
   *  and INR. Same visible-warning rule as the INR flag above. */
  hasUnconvertedMetaOther: boolean;
  /** Date this store's Meta campaign was closed (ad_campaigns status
   *  ARCHIVED + end_date), or null while it is active. The sheet names it
   *  so a closed campaign is never read as a live one. */
  metaCampaignClosedOn: string | null;
  target: DailyAdTarget;
  /** At most 5 per store / group. */
  anomalies: DailyAdAnomaly[];
};

type SpendAgg = {
  budget: number;
  spend: number;
  clicks: number;
  views: number;
  reach: number;
  metaViews: number;
  metaClicks: number;
  metaSpend: number;
  metaOrders: number;
  metaSpendInrUnconverted: number;
  metaSpendOtherUnconverted: UnconvertedMetaSpend[];
  visits: number;
  etsyVisitsDaily: number;
  revenue: number;
  adRevenue: number;
  adOrders: number;
};

type OrderAgg = { poKeys: Set<string>; amount: number };

const emptySpend = (): SpendAgg => ({
  budget: 0,
  spend: 0,
  clicks: 0,
  views: 0,
  reach: 0,
  metaViews: 0,
  metaClicks: 0,
  metaSpend: 0,
  metaOrders: 0,
  metaSpendInrUnconverted: 0,
  metaSpendOtherUnconverted: [],
  visits: 0,
  etsyVisitsDaily: 0,
  revenue: 0,
  adRevenue: 0,
  adOrders: 0,
});

const emptyOrder = (): OrderAgg => ({ poKeys: new Set<string>(), amount: 0 });

/** Continuous ISO dates ending at `today` (inclusive), oldest first. */
export function isoDaysBack(today: string, days: number): string[] {
  const end = new Date(`${today}T00:00:00Z`);
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(end);
    d.setUTCDate(d.getUTCDate() - i);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/** The month's dates (YYYY-MM-DD, oldest first). The current month stops at
 *  `today`; a future month has no days yet; a past month is whole. */
export function isoMonthDates(month: string, today?: string): string[] {
  if (!/^\d{4}-\d{2}$/.test(month)) return [];
  const [y, m] = month.split("-").map(Number);
  if (!y || !m || m < 1 || m > 12) return [];
  if (today && month > today.slice(0, 7)) return [];
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lastDay = today && month === today.slice(0, 7) ? Math.min(Number(today.slice(8, 10)), daysInMonth) : daysInMonth;
  const out: string[] = [];
  for (let d = 1; d <= lastDay; d++) out.push(`${month}-${String(d).padStart(2, "0")}`);
  return out;
}

/** Last `count` months (oldest first), ending at today's month. */
export function monthOptions(today: string, count = 12): string[] {
  const [y, m] = today.slice(0, 7).split("-").map(Number);
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11" → "Nov 2026". */
export function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  if (!y || !m) return month;
  return `${MONTHS[m - 1] ?? m} ${y}`;
}

/** The day an order belongs to: its PO date, else the order/entry date. */
function effectiveDate(o: DailyAdOrderRow): string {
  return (o.po_date || o.order_date || "").slice(0, 10);
}

/** The Amazon marketplace bucket an order's sales belong to ("" = Other). */
function orderCountryCode(o: DailyAdOrderRow): string {
  return amazonCodeForCountryLabel(canonicalCountry(o.buyer_country || o.destination_country));
}

/** Which manually-entered number is that channel's "visits" column. */
function visitsOf(channel: StoreChannel, agg: SpendAgg): number {
  if (channel === "etsy") return agg.etsyVisitsDaily;
  return agg.visits;
}

function channelOf(storeName: string): StoreChannel {
  if (isAmazonStore(storeName)) return "amazon";
  if (/etsy/i.test(storeName)) return "etsy";
  if (/ebay/i.test(storeName)) return "ebay";
  return "other";
}

/** The day's revenue figure: Etsy's monthly number or the ad platform's own
 *  daily revenue (Amazon/eBay). */
function revenueOf(channel: StoreChannel, agg: SpendAgg): number {
  return channel === "etsy" ? agg.revenue : agg.adRevenue;
}

function makeRow(date: string, spend: SpendAgg, order: OrderAgg, channel: StoreChannel): DailyAdReportRow {
  const orders = order.poKeys.size;
  const revenue = revenueOf(channel, spend);
  const spendUsd = spend.spend;
  return {
    date,
    totalOrders: orders + spend.adOrders + spend.metaOrders,
    totalSpendUsd: spendUsd + spend.metaSpend,
    visits: visitsOf(channel, spend),
    orders,
    orderAmountUsd: order.amount,
    views: spend.views,
    clicks: spend.clicks,
    ctr: ctrPct(spend.clicks, spend.views),
    budgetUsd: spend.budget,
    spendUsd,
    revenueUsd: revenue,
    adOrders: spend.adOrders,
    metaViews: spend.metaViews,
    metaClicks: spend.metaClicks,
    metaCtr: ctrPct(spend.metaClicks, spend.metaViews),
    metaSpendUsd: spend.metaSpend,
    metaOrders: spend.metaOrders,
    metaSpendInrUnconverted: spend.metaSpendInrUnconverted,
    metaSpendOtherUnconverted: spend.metaSpendOtherUnconverted.map((x) => ({ ...x })),
    reach: spend.reach,
    roas: roasOf(revenue, spendUsd + spend.metaSpend),
    acos: acosOf(spendUsd + spend.metaSpend, revenue),
    hasData:
      orders > 0 ||
      order.amount !== 0 ||
      spend.spend !== 0 ||
      spend.metaSpend !== 0 ||
      spend.metaSpendInrUnconverted !== 0 ||
      spend.metaSpendOtherUnconverted.length > 0 ||
      spend.budget !== 0 ||
      spend.clicks !== 0 ||
      spend.views !== 0 ||
      spend.metaViews !== 0 ||
      spend.metaClicks !== 0 ||
      spend.metaOrders !== 0 ||
      visitsOf(channel, spend) !== 0 ||
      spend.adOrders !== 0 ||
      spend.reach !== 0 ||
      revenue !== 0,
  };
}

/** Revenue ÷ spend; 0 when nothing was spent (never Infinity). */
export function roasOf(revenueUsd: number, spendUsd: number): number {
  const revenue = Number(revenueUsd ?? 0);
  const spend = Number(spendUsd ?? 0);
  if (!Number.isFinite(revenue) || !Number.isFinite(spend) || spend <= 0) return 0;
  return revenue / spend;
}

/** Spend ÷ revenue × 100; 0 when there is no revenue (never Infinity). */
export function acosOf(spendUsd: number, revenueUsd: number): number {
  const revenue = Number(revenueUsd ?? 0);
  const spend = Number(spendUsd ?? 0);
  if (!Number.isFinite(revenue) || !Number.isFinite(spend) || revenue <= 0) return 0;
  return (spend * 100) / revenue;
}

/** The last two CSV cells for one row: how much Meta spend stayed in ₹
 *  (no live rate) and a plain warning when it is not zero. Empty warning
 *  when everything converted, so clean rows stay clean. Shared by the
 *  on-screen CSV export — one place decides the text. */
export function metaInrCsvCells(r: { metaSpendInrUnconverted: number }): [string, string] {
  const inr = Number(r.metaSpendInrUnconverted ?? 0);
  if (!(inr > 0)) return ["0", ""];
  return [inr.toFixed(2), `INR ${inr.toFixed(2)} NOT in USD totals - no live rate`];
}

/** The same warning rule for currencies other than USD and INR: one
 *  "CUR amount" line per currency. Never converted, never mixed into
 *  a USD figure. */
export function formatUnconvertedOther(list: UnconvertedMetaSpend[]): string {
  return list.map((x) => `${x.currency} ${x.amount.toFixed(2)}`).join("; ");
}

/** Add one kept-apart amount to a list, merging the same currency so a
 *  row or total shows one line per currency, never two. */
function addUnconverted(list: UnconvertedMetaSpend[], currency: string, amount: number): void {
  const found = list.find((x) => x.currency === currency);
  if (found) found.amount += amount;
  else list.push({ currency, amount });
}

/** Fold one kept-apart list into another, currency by currency. */
function mergeUnconverted(list: UnconvertedMetaSpend[], source: UnconvertedMetaSpend[]): void {
  for (const x of source) {
    const found = list.find((y) => y.currency === x.currency);
    if (found) found.amount += x.amount;
    else list.push({ currency: x.currency, amount: x.amount });
  }
}

export type DailyAdTotals = Omit<DailyAdReportRow, "date">;

function blankTotals(): DailyAdTotals {
  return {
    totalOrders: 0,
    totalSpendUsd: 0,
    visits: 0,
    orders: 0,
    orderAmountUsd: 0,
    views: 0,
    clicks: 0,
    ctr: 0,
    budgetUsd: 0,
    spendUsd: 0,
    revenueUsd: 0,
    adOrders: 0,
    metaViews: 0,
    metaClicks: 0,
    metaCtr: 0,
    metaSpendUsd: 0,
    metaOrders: 0,
    metaSpendInrUnconverted: 0,
    metaSpendOtherUnconverted: [],
    reach: 0,
    roas: 0,
    acos: 0,
    hasData: false,
  };
}

/** One store's (or country's) totals from its daily rows. Etsy's monthly
 *  revenue is repeated on every row, so it is the latest figure — never a
 *  sum over days. Every other channel records a daily revenue, so it sums. */
function sumRows(rows: DailyAdReportRow[], channel: StoreChannel): DailyAdTotals {
  const totals = blankTotals();
  totals.hasData = rows.some((r) => r.hasData);
  for (const r of rows) {
    totals.totalOrders += r.totalOrders;
    totals.totalSpendUsd += r.totalSpendUsd;
    totals.visits += r.visits;
    totals.orders += r.orders;
    totals.orderAmountUsd += r.orderAmountUsd;
    totals.views += r.views;
    totals.clicks += r.clicks;
    totals.budgetUsd += r.budgetUsd;
    totals.spendUsd += r.spendUsd;
    totals.adOrders += r.adOrders;
    totals.metaViews += r.metaViews;
    totals.metaClicks += r.metaClicks;
    totals.metaSpendUsd += r.metaSpendUsd;
    totals.metaOrders += r.metaOrders;
    totals.metaSpendInrUnconverted += r.metaSpendInrUnconverted;
    mergeUnconverted(totals.metaSpendOtherUnconverted, r.metaSpendOtherUnconverted);
    totals.reach += r.reach;
    if (channel === "etsy") {
      if (r.revenueUsd !== 0) totals.revenueUsd = r.revenueUsd;
    } else {
      totals.revenueUsd += r.revenueUsd;
    }
  }
  totals.ctr = ctrPct(totals.clicks, totals.views);
  totals.metaCtr = ctrPct(totals.metaClicks, totals.metaViews);
  totals.roas = roasOf(totals.revenueUsd, totals.spendUsd + totals.metaSpendUsd);
  totals.acos = acosOf(totals.spendUsd + totals.metaSpendUsd, totals.revenueUsd);
  return totals;
}

/** Add up totals blocks. Each store's block has already de-duplicated its own
 *  monthly figure, so revenue can simply be summed across stores — that is
 *  what makes the all-stores total correct for Amazon + Etsy together. CTR,
 *  ROAS and ACoS are re-derived from the summed inputs. */
export function combineTotals(list: DailyAdTotals[]): DailyAdTotals {
  const out = blankTotals();
  out.hasData = list.some((t) => t.hasData);
  for (const t of list) {
    out.totalOrders += t.totalOrders;
    out.totalSpendUsd += t.totalSpendUsd;
    out.visits += t.visits;
    out.orders += t.orders;
    out.orderAmountUsd += t.orderAmountUsd;
    out.views += t.views;
    out.clicks += t.clicks;
    out.budgetUsd += t.budgetUsd;
    out.spendUsd += t.spendUsd;
    out.adOrders += t.adOrders;
    out.metaViews += t.metaViews;
    out.metaClicks += t.metaClicks;
    out.metaSpendUsd += t.metaSpendUsd;
    out.metaOrders += t.metaOrders;
    out.metaSpendInrUnconverted += t.metaSpendInrUnconverted;
    mergeUnconverted(out.metaSpendOtherUnconverted, t.metaSpendOtherUnconverted);
    out.reach += t.reach;
    out.revenueUsd += t.revenueUsd;
  }
  out.ctr = ctrPct(out.clicks, out.views);
  out.metaCtr = ctrPct(out.metaClicks, out.metaViews);
  out.roas = roasOf(out.revenueUsd, out.spendUsd + out.metaSpendUsd);
  out.acos = acosOf(out.spendUsd + out.metaSpendUsd, out.revenueUsd);
  return out;
}

/** One line per store for the "all stores + total" view (admin / MD). */
export type DailyAdStoreTotal = {
  storeId: string;
  storeName: string;
  companyName: string;
  channel: StoreChannel;
  totals: DailyAdTotals;
  metaCampaignClosedOn: string | null;
};

/**
 * The all-stores summary: each store's total plus the grand total.
 * Stores with no data in the window are left out (they would only add zeros).
 */
export function buildStoreTotals(report: DailyAdReportStore[]): {
  perStore: DailyAdStoreTotal[];
  grand: DailyAdTotals;
} {
  const perStore = report
    .filter((s) => s.groups.length > 0)
    .map((s) => ({
      storeId: s.storeId,
      storeName: s.storeName,
      companyName: s.companyName,
      channel: s.channel,
      totals: s.totals,
      metaCampaignClosedOn: s.metaCampaignClosedOn,
    }));
  return { perStore, grand: combineTotals(perStore.map((s) => s.totals)) };
}

/** Which group marks Meta-only reading — same rule the builder encodes as
 *  `accounting`. Exported for the CSV export so the file follows the same
 *  rule the screen totals use: the combined group ("all countries") is a
 *  detail view whose normal figures repeat the country groups, so those
 *  daily rows may NAVIGATE (they are the only place daily Meta shows) but
 *  their normal columns must carry no store-total weight. Country groups
 *  and the single-group case are `owned`.
 *
 *  This is a function taking the store, so the CSV code cannot silently
 *  diverge from the builder's totals: it asks the builder's own groups,
 *  in order, never the store totals. */
export function csvOwnedGroups(
  store: DailyAdReportStore
): DailyAdReportGroup[] {
  return store.groups.filter((g) => (g.accounting ?? "owned") === "owned");
}

/** The detail (combined, repeating) groups for the CSV: shown for Meta
 *  figures, excluded from any additive store total in the file. */
export function csvDetailGroups(
  store: DailyAdReportStore
): DailyAdReportGroup[] {
  return store.groups.filter((g) => (g.accounting ?? "owned") === "detail");
}

function csvCell(value: string | number): string {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const CSV_HEAD = [
  "DATE",
  "TOTAL ORD",
  "TOTAL SPEND",
  "VISIT",
  "ORDER",
  "ORD AMT",
  "VIEWS",
  "CLICKS",
  "CTR %",
  "BUDGET",
  "SPEND",
  "REVENUE",
  "AD ORDER",
  "META VIEWS",
  "META CLICKS",
  "META CTR %",
  "META SPEND",
  "META SPEND INR UNCONVERTED (INR)",
  "META SPEND OTHER CURRENCY (not in USD)",
  "WARNING",
  "META ORDER",
  "REACH (META)",
  "ROAS",
  "ACOS %",
  "META CAMPAIGN",
];

type CsvValues = Pick<
  DailyAdReportRow,
  | "totalOrders"
  | "totalSpendUsd"
  | "visits"
  | "orders"
  | "orderAmountUsd"
  | "views"
  | "clicks"
  | "ctr"
  | "budgetUsd"
  | "spendUsd"
  | "revenueUsd"
  | "adOrders"
  | "metaViews"
  | "metaClicks"
  | "metaCtr"
  | "metaSpendUsd"
  | "metaSpendInrUnconverted"
  | "metaSpendOtherUnconverted"
  | "metaOrders"
  | "reach"
  | "roas"
  | "acos"
>;

function metaCampaignNote(closedOn: string | null | undefined): string {
  return closedOn ? `CLOSED on ${closedOn}` : "";
}

function csvValues(v: CsvValues, metaCampaign = ""): (string | number)[] {
  return [
    v.totalOrders,
    v.totalSpendUsd.toFixed(2),
    v.visits,
    v.orders,
    v.orderAmountUsd.toFixed(2),
    v.views,
    v.clicks,
    v.ctr.toFixed(2),
    v.budgetUsd.toFixed(2),
    v.spendUsd.toFixed(2),
    v.revenueUsd.toFixed(2),
    v.adOrders,
    v.metaViews,
    v.metaClicks,
    v.metaCtr.toFixed(2),
    v.metaSpendUsd.toFixed(2),
    ...metaInrCsvCells(v),
    formatUnconvertedOther(v.metaSpendOtherUnconverted),
    v.metaOrders,
    v.reach,
    v.roas.toFixed(2),
    v.acos.toFixed(2),
    metaCampaign,
  ];
}

/** Actual CSV lines for one selected store — the exact lines the download
 *  writes (before the blob). Pure, so a test can hold the file's text:
 *
 *  - Detail (combined) groups are DAY rows only. They carry daily Meta,
 *    and their normal columns REPEAT the country buckets, so they carry
 *    NO subtotal: a reader summing subtotals gets each number once.
 *  - Each owned group (per-country, or the only group) gets its SUBTOTAL,
 *    or TOTAL when it is the only/multi-country view is off.
 *  - "ALL COUNTRIES" TOTAL (the builder's store total) closes a multi-
 *    country file exactly once.
 *
 *  This is the ONLY place that decides that order, and the table
 *  component just downloads these lines. */
export function buildStoreCsvLines(store: DailyAdReportStore): string[] {
  const detailGroups = csvDetailGroups(store);
  const ownedGroups = csvOwnedGroups(store);
  const multiCountry = store.groups.length > 1;
  const lines: string[] = [];
  lines.push([...(multiCountry ? ["COUNTRY"] : []), ...CSV_HEAD].map(csvCell).join(","));
  const note = metaCampaignNote(store.metaCampaignClosedOn);
  const rowLine = (prefix: string[], r: DailyAdReportRow) =>
    [...prefix, r.date, ...csvValues(r, note)].map(csvCell).join(",");
  const totalLine = (label: string, prefix: string[], t: DailyAdTotals) =>
    [...prefix, label, ...csvValues(t, note)].map(csvCell).join(",");
  for (const group of detailGroups) {
    const prefix = multiCountry
      ? [group.countryCode ? amazonCountryLabel(group.countryCode) || group.countryCode : "—"]
      : [];
    for (const r of group.rows) lines.push(rowLine(prefix, r));
  }
  for (const group of ownedGroups) {
    const prefix = multiCountry
      ? [group.countryCode ? amazonCountryLabel(group.countryCode) || group.countryCode : "—"]
      : [];
    for (const r of group.rows) lines.push(rowLine(prefix, r));
    lines.push(totalLine(multiCountry ? "SUBTOTAL" : "TOTAL", prefix, group.totals));
  }
  if (multiCountry) lines.push(totalLine("TOTAL", ["ALL COUNTRIES"], store.totals));
  return lines;
}

/** Actual CSV lines for the all-stores (TOTAL) view. */
export function buildAllStoresCsvLines(totals: {
  perStore: DailyAdStoreTotal[];
  grand: DailyAdTotals;
}): string[] {
  const lines: string[] = [];
  lines.push(["STORE", ...CSV_HEAD].map(csvCell).join(","));
  for (const s of totals.perStore) {
    lines.push(
      [s.storeName, "TOTAL", ...csvValues(s.totals, metaCampaignNote(s.metaCampaignClosedOn))].map(csvCell).join(","),
    );
  }
  lines.push(["ALL STORES", "TOTAL", ...csvValues(totals.grand)].map(csvCell).join(","));
  return lines;
}

/** Budget pacing for one store's month. Null without a monthly budget. */
export function buildPacing({
  budgetUsd,
  spendUsd,
  dates,
}: {
  budgetUsd: number | null;
  spendUsd: number;
  dates: string[];
}): DailyAdPacing | null {
  if (budgetUsd === null || !Number.isFinite(budgetUsd) || budgetUsd <= 0) return null;
  if (dates.length === 0) return null;
  const month = dates[0].slice(0, 7);
  const [y, m] = month.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const daysElapsed = dates.length;
  const spend = Number(spendUsd ?? 0);
  const expectedToDateUsd = (budgetUsd * daysElapsed) / daysInMonth;
  const projectedUsd = daysElapsed > 0 ? (spend / daysElapsed) * daysInMonth : 0;
  return {
    monthBudgetUsd: budgetUsd,
    spendUsd: spend,
    daysInMonth,
    daysElapsed,
    expectedToDateUsd,
    projectedUsd,
    pacePct: expectedToDateUsd > 0 ? (spend * 100) / expectedToDateUsd : null,
    overBudget: projectedUsd > budgetUsd,
  };
}

/** Data-quality flags for a group's days (spend with no order, impossible
 *  CTR, and a CTR that is less than half the store's own average). */
export function findAnomalies(rows: DailyAdReportRow[], max = 5): DailyAdAnomaly[] {
  const withViews = rows.filter((r) => r.views >= 100);
  const avgCtr =
    withViews.length > 0 ? withViews.reduce((sum, r) => sum + r.ctr, 0) / withViews.length : 0;
  const out: DailyAdAnomaly[] = [];
  for (const r of [...rows].reverse()) {
    if (out.length >= max) break;
    // The checks are independent: a day can be both overspent with no order
    // and have a broken CTR, and hiding one behind the other would lose it.
    if (r.clicks > r.views && r.clicks > 0) {
      out.push({ date: r.date, kind: "clicks-over-views", message: "Clicks are more than views — check the entry." });
    }
    if (out.length >= max) break;
    if (r.spendUsd > 0 && r.totalOrders === 0) {
      out.push({ date: r.date, kind: "spend-no-orders", message: "Spend recorded with no order." });
    }
    if (out.length >= max) break;
    if (r.views >= 100 && avgCtr > 0 && r.ctr < avgCtr / 2) {
      out.push({
        date: r.date,
        kind: "ctr-drop",
        message: `CTR ${r.ctr.toFixed(2)}% — less than half the average ${avgCtr.toFixed(2)}%.`,
      });
    }
  }
  return out;
}

/**
 * Build the day-by-day advertisement report for every store in scope.
 * `dates` is the month's dates (isoMonthDates); `today`/`days` are the older
 * fixed-window form. A quiet day is still a zero row, like the sheet the user
 * shared, but the table only starts at the store's first day with data.
 */
export function buildDailyAdReport({
  stores,
  spendRows,
  orderRows,
  metaRows = [],
  metaUsdToInr = null,
  dates,
  today,
  days = 30,
  targets = {},
  metaClosedOn = {},
}: {
  stores: { id: string; name: string; companyName?: string }[];
  spendRows: DailyAdSpendRow[];
  orderRows: DailyAdOrderRow[];
  /** Meta reach per store/day (ad_spend_entries). Optional — older callers
   *  pass nothing and get reach 0 everywhere, exactly as before. */
  metaRows?: DailyAdMetaRow[];
  metaUsdToInr?: number | null;
  dates?: string[];
  today?: string;
  days?: number;
  targets?: Record<string, DailyAdTarget>;
  /** store_id → ISO date its Meta campaign was closed. The sheet and its
   *  CSV then say "CLOSED on …" for that store. Optional. */
  metaClosedOn?: Record<string, string>;
}): DailyAdReportStore[] {
  const dateList = dates ?? (today ? isoDaysBack(today, Math.max(1, days)) : []);
  const dateSet = new Set(dateList);
  const first = dateList[0];
  const last = dateList[dateList.length - 1];

  return stores.map((store) => {
    const channel = channelOf(store.name);
    const isAmazon = channel === "amazon";
    const storeSpend = spendRows.filter((r) => r.store_id === store.id && dateSet.has(r.spend_date));
    const storeOrders = orderRows.filter((o) => o.store_id === store.id && dateSet.has(effectiveDate(o)));

    // Everything is bucketed once as (date, country) — country "" is the
    // whole store for Etsy/eBay/Website, and Amazon's combined "all" view.
    const spendBy = new Map<string, SpendAgg>();
    for (const r of storeSpend) {
      const code = isAmazon ? (r.country_code ?? "") : "";
      // A non-Amazon row has no country, so "its country" and "all" are the
      // same bucket — adding it twice would double every number.
      const keys = code ? [`${r.spend_date}|${code}`, `${r.spend_date}|`] : [`${r.spend_date}|`];
      for (const key of keys) {
        const agg = spendBy.get(key) ?? emptySpend();
        agg.budget += Number(r.budget_usd ?? 0);
        agg.spend += Number(r.spend_usd ?? 0);
        agg.clicks += Number(r.clicks ?? 0);
        agg.views += Number(r.impressions ?? 0);
        agg.visits += Number(r.visits ?? 0);
        agg.etsyVisitsDaily += Number(r.etsy_visits_daily ?? 0);
        agg.revenue = Number(r.etsy_revenue_usd ?? agg.revenue);
        agg.adRevenue += Number(r.ad_revenue_usd ?? 0);
        agg.adOrders += Number(r.ad_orders ?? 0);
        spendBy.set(key, agg);
      }
    }

    // Meta figures are summed by (date,country) exactly like the spend rows,
    // so they land in the same bucket and never double-count. For an Amazon
    // store the campaign has no marketplace country, so its numbers go to
    // the combined "" bucket only (the store total still shows them); a
    // country-specific group simply shows 0 for Meta. The existing
    // spend/views/clicks/CTR maths above is untouched. Views come from
    // impressions, clicks from link clicks (fallback: all clicks).
    // Money: USD entries add as-is. INR entries are converted at the live
    // rate the page passes in, so they count in META SPEND, TOTAL SPEND and
    // the ROAS spend. When no rate is available the INR amount goes to
    // metaSpendInrUnconverted and the row is flagged (hasUnconvertedMetaInr)
    // — it is shown separately and never added to a USD figure, so ROAS
    // cannot look inflated only because the rate was missing.
    const usableRate =
      metaUsdToInr !== null && Number.isFinite(metaUsdToInr) && metaUsdToInr > 0 ? metaUsdToInr : null;
    for (const m of metaRows) {
      if (m.store_id !== store.id || !dateSet.has(m.spend_date)) continue;
      const key = `${m.spend_date}|`;
      const agg = spendBy.get(key) ?? emptySpend();
      agg.reach += Number(m.reach ?? 0);
      agg.metaViews += Number(m.impressions ?? 0);
      agg.metaClicks += Number(m.link_clicks ?? m.clicks ?? 0);
      agg.metaOrders += Number(m.meta_purchases ?? 0);
      const amount = Number(m.amount_spent ?? 0);
      const currency = (m.currency ?? "USD").toUpperCase();
      if (currency === "USD") {
        agg.metaSpend += amount;
      } else if (currency === "INR") {
        if (usableRate !== null) {
          agg.metaSpend += amount / usableRate;
                } else {
          agg.metaSpendInrUnconverted += amount;
        }
      } else if (amount !== 0) {
        // Any currency other than USD and INR: no live rate is ever
        // assumed for it, so the amount is kept apart under its own
        // currency code and flagged — never dropped, never mixed into
        // USD (the old code had no branch here, so it vanished quietly).
        addUnconverted(agg.metaSpendOtherUnconverted, currency, amount);
      }
      spendBy.set(key, agg);
    }

    const ordersBy = new Map<string, OrderAgg>();
    for (const o of storeOrders) {
      const date = effectiveDate(o);
      const code = isAmazon ? orderCountryCode(o) : "";
      const keys = code ? [`${date}|${code}`, `${date}|`] : [`${date}|`];
      for (const key of keys) {
        const agg = ordersBy.get(key) ?? emptyOrder();
        agg.poKeys.add(basePoKey(o.ref_no, o.id));
        agg.amount += Number(o.order_value_usd ?? 0);
        ordersBy.set(key, agg);
      }
    }

    // Which country groups to show: every Amazon country that has any spend
    // row or any order in the window (USA first — the shared sheets are
    // per-country), else the single combined group. When the store has
    // Meta entries too, the combined "" group is ALWAYS offered as well
    // (usually first): its Meta columns carry the store's Meta figures,
    // which a per-country view must keep showing 0 for because a campaign
    // has no marketplace country. Without it the Meta numbers would have
    // no visible home at all — the country views would be Meta 0 and the
    // store total (buildStoreTotals) would be the only place left. The
    // per-country groups stay Meta-zero and nothing is double-counted:
    // NORMAL ads/orders keep their country buckets, Meta lives only in
    // the combined bucket, and `totals` below joins the two without
    // double-counting (normal figures come from the country groups,
    // Meta figures come from the combined group).
    const hasMetaInRange = metaRows.some(
      (m) => m.store_id === store.id && dateSet.has(m.spend_date)
    );
    const countries = isAmazon
      ? AMAZON_COUNTRIES.filter((c) =>
          [...spendBy.keys()].some((k) => k.endsWith(`|${c.code}`)) ||
          [...ordersBy.keys()].some((k) => k.endsWith(`|${c.code}`))
        ).map((c) => c.code)
      : [];
    const groupCodes = isAmazon
      ? countries.length > 0
        ? hasMetaInRange
          ? ["", ...countries]
          : countries
        : [""]
      : [""];

    const groups = groupCodes.map((code) => {
      const rows = dateList
        .map((date) => {
          const key = `${date}|${code}`;
          return makeRow(date, spendBy.get(key) ?? emptySpend(), ordersBy.get(key) ?? emptyOrder(), channel);
        })
        // Start at the first day this group has a number; a brand-new store
        // then shows one row instead of a month of meaningless zeros.
        .filter((r, i, all) => r.hasData || all.slice(0, i).some((p) => p.hasData));
      // With country groups present, the combined "" group is detail-only:
      // it repeats those buckets (normal rows add into both buckets), so
      // its rows/totals exist for display but must never be added to the
      // country groups again. When it is the only group it owns everything.
      const accounting: "owned" | "detail" =
        code === "" && countries.length > 0 ? "detail" : "owned";
      return {
        countryCode: code,
        label: code ? amazonCountryLabel(code) : isAmazon ? "All Amazon countries" : store.name,
        rows,
        totals: sumRows(rows, channel),
        accounting,
      };
    });

    // Store totals: per-country groups carry normal ads + orders (and every
    // ""-bucket row for a non-country store). When Meta lives in the ""
    // bucket (Amazon with Meta), that bucket ALSO carries the country
    // totals repeated (normal rows add into both the country bucket and
    // the "" bucket), so simply summing every group's totals would count
    // normal spend/orders twice. Take normal ads + orders from the union
    // of country groups (or the "" group when there are no countries) and
    // Meta figures from the "" group, which is the only bucket they ever
    // land in. `hasUnconvertedMetaInr` / `hasUnconvertedMetaOther` read
    // these totals, so the INR/other-currency warnings stay correct too.
    const countryGroups = groups.filter((g) => g.countryCode !== "");
    const combinedGroup = groups.find((g) => g.countryCode === "") ?? null;
    const totals: DailyAdTotals = (() => {
      if (countryGroups.length === 0) return combineTotals(groups.map((g) => g.totals));
      const normal = combineTotals(countryGroups.map((g) => g.totals));
      const out = { ...normal };
      if (combinedGroup) {
        const m = combinedGroup.totals;
        // Reach a reader sees only through the combined view's totals.
        // Normal spend/orders in that bucket are already in `normal`
        // (they repeat the country buckets) — never add them again.
        out.metaViews = m.metaViews;
        out.metaClicks = m.metaClicks;
        out.metaCtr = m.metaCtr;
        out.metaSpendUsd = m.metaSpendUsd;
        out.metaOrders = m.metaOrders;
        out.metaSpendInrUnconverted = m.metaSpendInrUnconverted;
        out.metaSpendOtherUnconverted = m.metaSpendOtherUnconverted.map((x) => ({ ...x }));
        out.reach = m.reach;
        out.totalOrders = normal.totalOrders + m.metaOrders;
        out.totalSpendUsd = normal.spendUsd + m.metaSpendUsd;
        out.roas = roasOf(normal.revenueUsd, normal.spendUsd + m.metaSpendUsd);
        out.acos = acosOf(normal.spendUsd + m.metaSpendUsd, normal.revenueUsd);
        out.hasData = normal.hasData || m.hasData;
      }
      return out;
    })();
    const target = targets[store.id] ?? EMPTY_AD_TARGET;

    // Days with an order but no ad entry at all: the report can never be
    // right about them, so the tab calls them out (missing-entry alert).
    const spendDates = new Set(storeSpend.map((r) => r.spend_date));
    const orderDates = new Set(storeOrders.map(effectiveDate).filter((d) => d >= (first ?? "") && d <= (last ?? "")));
    const missingEntryDates = [...orderDates].filter((d) => !spendDates.has(d)).sort();

    return {
      storeId: store.id,
      storeName: store.name,
      companyName: store.companyName ?? "",
      channel,
      isAmazon,
      groups: groups.filter((g) => g.rows.length > 0),
      totals,
      missingEntryDates,
      pacing: buildPacing({ budgetUsd: target.monthlyBudgetUsd, spendUsd: totals.spendUsd, dates: dateList }),
      hasUnconvertedMetaInr: totals.metaSpendInrUnconverted > 0,
      hasUnconvertedMetaOther: totals.metaSpendOtherUnconverted.length > 0,
      metaCampaignClosedOn: metaClosedOn[store.id] ?? null,
      target,
      anomalies: groups.flatMap((g) => findAnomalies(g.rows)).slice(0, 5),
    };
  });
}
