import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAllStoresCsvLines,
  buildDailyAdReport,
  buildPacing,
  buildStoreCsvLines,
  buildStoreTotals,
  csvDetailGroups,
  csvOwnedGroups,
  findAnomalies,
  formatUnconvertedOther,
  isoDaysBack,
  isoMonthDates,
  metaInrCsvCells,
  monthOptions,
  type DailyAdMetaRow,
  type DailyAdOrderRow,
  type DailyAdSpendRow,
} from "./daily-ad-report";

const today = "2026-11-21";

function order(over: Partial<DailyAdOrderRow>): DailyAdOrderRow {
  return {
    id: "o1",
    ref_no: "PO-A1",
    store_id: "s1",
    order_date: "2026-11-20",
    po_date: "2026-11-20",
    order_value_usd: 100,
    buyer_country: null,
    destination_country: null,
    ...over,
  };
}

function meta(over: Partial<DailyAdMetaRow>): DailyAdMetaRow {
  return {
    store_id: "s1",
    spend_date: "2026-11-20",
    impressions: null,
    clicks: null,
    link_clicks: null,
    reach: null,
    amount_spent: null,
    currency: "USD",
    meta_purchases: null,
    ...over,
  };
}

test("isoDaysBack ends at today with the requested number of days", () => {
  const days = isoDaysBack(today, 3);
  assert.deepEqual(days, ["2026-11-19", "2026-11-20", "2026-11-21"]);
});

test("a non-Amazon store: orders dedupe by base PO and use the PO date", () => {
  const orders = [
    order({ id: "a", ref_no: "PO-9-1/2", po_date: "2026-11-20" }),
    order({ id: "b", ref_no: "PO-9-2/2", po_date: "2026-11-20" }),
    order({ id: "c", ref_no: "PO-10", po_date: null, order_date: "2026-11-19" }),
  ];
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Etsy NYKO" }],
    spendRows: [],
    orderRows: orders,
    today,
  })[0];
  const rows = store.groups[0].rows;
  const day20 = rows.find((r) => r.date === "2026-11-20")!;
  assert.equal(day20.orders, 1, "two parts of one PO count once");
  assert.equal(day20.orderAmountUsd, 200);
  assert.equal(rows.find((r) => r.date === "2026-11-19")!.orders, 1);
  assert.equal(store.groups[0].totals.orders, 2);
});

test("ad metrics come from the spend row; TOTAL ORD adds ad orders and CTR derives", () => {
  const spend: DailyAdSpendRow[] = [
    {
      store_id: "s1",
      spend_date: "2026-11-20",
      budget_usd: 100,
      spend_usd: 40,
      clicks: 8,
      impressions: 800,
      visits: 5,
      ad_orders: 2,
    },
  ];
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "eBay NYKO" }],
    spendRows: spend,
    orderRows: [order({})],
    today,
  })[0];
  const row = store.groups[0].rows.find((r) => r.date === "2026-11-20")!;
  assert.equal(row.totalOrders, 3, "1 organic + 2 ad orders");
  assert.equal(row.ctr, 1);
  assert.equal(row.totalSpendUsd, 40);
  assert.equal(row.visits, 5);
});

test("Amazon splits ad metrics and organic orders by marketplace country", () => {
  const spend: DailyAdSpendRow[] = [
    { store_id: "s1", spend_date: "2026-11-20", country_code: "US", clicks: 10, impressions: 1000, spend_usd: 12 },
    { store_id: "s1", spend_date: "2026-11-20", country_code: "CA", clicks: 0, impressions: 250, spend_usd: 3 },
  ];
  const orders: DailyAdOrderRow[] = [
    order({ id: "us", store_id: "s1", buyer_country: "USA", order_value_usd: 50 }),
    order({ id: "ca", store_id: "s1", buyer_country: "Canada", order_value_usd: 20 }),
  ];
  const store = buildDailyAdReport({ stores: [{ id: "s1", name: "Amazon USA" }], spendRows: spend, orderRows: orders, today })[0];
  const us = store.groups.find((g) => g.countryCode === "US")!;
  const ca = store.groups.find((g) => g.countryCode === "CA")!;
  assert.equal(us.totals.orders, 1);
  assert.equal(us.totals.orderAmountUsd, 50);
  assert.equal(us.totals.clicks, 10);
  assert.equal(ca.totals.clicks, 0);
  assert.equal(ca.totals.orderAmountUsd, 20);
  assert.equal(ca.totals.visits, 0);
});

test("the all-stores total adds each store exactly once and re-derives CTR", () => {
  const spend: DailyAdSpendRow[] = [
    { store_id: "s1", spend_date: "2026-11-20", clicks: 5, impressions: 500, spend_usd: 10 },
    { store_id: "s2", spend_date: "2026-11-20", clicks: 5, impressions: 500, spend_usd: 20 },
  ];
  const orders: DailyAdOrderRow[] = [
    order({ id: "a", store_id: "s1", buyer_country: null }),
    order({ id: "b", store_id: "s2", buyer_country: null }),
  ];
  const report = buildDailyAdReport({
    stores: [
      { id: "s1", name: "Amazon USA" },
      { id: "s2", name: "eBay NYKO" },
    ],
    spendRows: spend,
    orderRows: orders,
    today,
  });
  const { perStore, grand } = buildStoreTotals(report);
  assert.equal(perStore.length, 2);
  assert.equal(grand.orders, 2);
  assert.equal(grand.orderAmountUsd, 200);
  assert.equal(grand.clicks, 10);
  assert.equal(grand.spendUsd, 30);
  assert.equal(grand.ctr, 1, "10 clicks / 1000 views");
});

test("a month select uses the whole past month but stops the current month at today", () => {
  assert.deepEqual(isoMonthDates("2026-10", today), ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09", "2026-10-10", "2026-10-11", "2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15", "2026-10-16", "2026-10-17", "2026-10-18", "2026-10-19", "2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25", "2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31"]);
  assert.equal(isoMonthDates("2026-11", today).length, 21, "current month ends today");
  assert.deepEqual(isoMonthDates("2026-12", today), [], "a future month has no days yet");
  assert.deepEqual(monthOptions("2026-11", 3), ["2026-09", "2026-10", "2026-11"]);
});

test("a 7-day rolling window only counts the days inside it", () => {
  const report = buildDailyAdReport({
    stores: [{ id: "s1", name: "Etsy NYKO" }],
    spendRows: [{ store_id: "s1", spend_date: "2026-11-21", spend_usd: 5 }],
    orderRows: [
      order({ id: "old", ref_no: "PO-OLD", po_date: "2026-11-10" }),
      order({ id: "new", ref_no: "PO-NEW", po_date: "2026-11-20" }),
    ],
    dates: isoDaysBack(today, 7),
  })[0];
  assert.equal(report.totals.orders, 1, "the 10-Nov order is outside 7 days");
  assert.equal(report.totals.spendUsd, 5);
  assert.deepEqual(report.missingEntryDates, ["2026-11-20"]);
});

test("Amazon daily ad revenue feeds ROAS and ACoS instead of staying 0", () => {
  const spend: DailyAdSpendRow[] = [
    { store_id: "s1", spend_date: "2026-11-20", spend_usd: 40, ad_revenue_usd: 200, clicks: 10, impressions: 1000 },
  ];
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Amazon USA" }],
    spendRows: spend,
    orderRows: [],
    today,
  })[0];
  assert.equal(store.totals.revenueUsd, 200);
  assert.equal(store.totals.roas, 5);
  assert.equal(store.totals.acos, 20);
});

test("a day with an order but no ad entry is flagged as missing", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Etsy NYKO" }],
    spendRows: [{ store_id: "s1", spend_date: "2026-11-21", spend_usd: 1 }],
    orderRows: [
      order({ id: "a", po_date: "2026-11-20" }),
      order({ id: "b", ref_no: "PO-2", po_date: "2026-11-21" }),
    ],
    today,
  })[0];
  assert.deepEqual(store.missingEntryDates, ["2026-11-20"]);
});

test("budget pacing projects month-end spend and warns on overspend", () => {
  const pacing = buildPacing({ budgetUsd: 1000, spendUsd: 400, dates: isoMonthDates("2026-11", today) })!;
  assert.equal(pacing.daysInMonth, 30);
  assert.equal(pacing.daysElapsed, 21);
  assert.equal(pacing.expectedToDateUsd, 700);
  assert.equal(Math.round(pacing.projectedUsd), 571);
  assert.equal(pacing.overBudget, false);
  assert.equal(buildPacing({ budgetUsd: null, spendUsd: 10, dates: ["2026-11-01"] }), null);

  const over = buildPacing({ budgetUsd: 100, spendUsd: 90, dates: isoMonthDates("2026-11", today) })!;
  assert.equal(over.overBudget, true);
});

test("anomalies catch spend without orders, impossible clicks and a CTR crash", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Amazon USA" }],
    spendRows: [
      { store_id: "s1", spend_date: "2026-11-19", spend_usd: 10, clicks: 5, impressions: 1000 },
      { store_id: "s1", spend_date: "2026-11-20", spend_usd: 10, clicks: 1, impressions: 1000 },
      { store_id: "s1", spend_date: "2026-11-21", spend_usd: 10, clicks: 30, impressions: 10 },
    ],
    orderRows: [],
    today,
  })[0];
  const kinds = store.anomalies.map((a) => a.kind);
  assert.ok(kinds.includes("spend-no-orders"));
  assert.ok(kinds.includes("ctr-drop"));
  assert.ok(kinds.includes("clicks-over-views"));
  assert.equal(findAnomalies([]).length, 0);
});

test("the all-stores total keeps each store's monthly Etsy revenue exactly once", () => {
  const report = buildDailyAdReport({
    stores: [
      { id: "s1", name: "Etsy NYKO" },
      { id: "s2", name: "Amazon USA" },
    ],
    spendRows: [
      { store_id: "s1", spend_date: "2026-11-19", etsy_revenue_usd: 500 },
      { store_id: "s1", spend_date: "2026-11-20", etsy_revenue_usd: 500 },
      { store_id: "s2", spend_date: "2026-11-20", ad_revenue_usd: 300 },
    ],
    orderRows: [],
    today,
  });
  const { perStore, grand } = buildStoreTotals(report);
  assert.equal(perStore.find((s) => s.storeId === "s1")!.totals.revenueUsd, 500);
  assert.equal(grand.revenueUsd, 800);
});

test("Etsy monthly revenue is shown, never summed across daily entries", () => {
  const spend: DailyAdSpendRow[] = [
    { store_id: "s1", spend_date: "2026-11-19", etsy_revenue_usd: 500, etsy_visits_daily: 40 },
    { store_id: "s1", spend_date: "2026-11-20", etsy_revenue_usd: 500, etsy_visits_daily: 60 },
  ];
  const store = buildDailyAdReport({ stores: [{ id: "s1", name: "Etsy NYKO" }], spendRows: spend, orderRows: [], today })[0];
  assert.equal(store.groups[0].totals.revenueUsd, 500);
  assert.equal(store.groups[0].totals.visits, 100);
});

test("Meta reach lands on the day as a count and sums into store + grand totals", () => {
  const report = buildDailyAdReport({
    stores: [
      { id: "s1", name: "Etsy NYKO" },
      { id: "s2", name: "Amazon USA" },
    ],
    spendRows: [
      { store_id: "s1", spend_date: "2026-11-19", spend_usd: 10, clicks: 2, impressions: 100 },
      { store_id: "s1", spend_date: "2026-11-20", spend_usd: 10, clicks: 2, impressions: 100 },
    ],
    orderRows: [],
    metaRows: [
      meta({ spend_date: "2026-11-19", reach: 40 }),
      meta({ spend_date: "2026-11-20", reach: 60 }),
      // Another store's campaign and a day outside the selected range must
      // not leak into this store's numbers.
      meta({ store_id: "sX", spend_date: "2026-11-19", reach: 999 }),
      meta({ spend_date: "2026-11-18", reach: 500 }),
    ],
    dates: ["2026-11-19", "2026-11-20"],
  });
  const s1 = report.find((s) => s.storeId === "s1")!;
  const rows = s1.groups[0].rows;
  assert.equal(rows.find((r) => r.date === "2026-11-19")!.reach, 40);
  assert.equal(rows.find((r) => r.date === "2026-11-20")!.reach, 60);
  assert.equal(s1.groups[0].totals.reach, 100);
  assert.equal(s1.totals.reach, 100);
  const { perStore, grand } = buildStoreTotals(report);
  assert.equal(perStore.find((s) => s.storeId === "s1")!.totals.reach, 100);
  assert.equal(grand.reach, 100);
  // Existing maths is untouched: CTR still views-based, spend unchanged.
  assert.equal(s1.totals.ctr, 2);
  assert.equal(s1.totals.spendUsd, 20);
});

test("a Meta-only day appears in the sheet even with no marketplace spend row", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Etsy NYKO" }],
    spendRows: [],
    orderRows: [],
    metaRows: [meta({ spend_date: "2026-11-20", reach: 25 })],
    dates: ["2026-11-20"],
  })[0];
  assert.equal(store.groups[0].rows.length, 1);
  assert.equal(store.groups[0].rows[0].reach, 25);
  assert.equal(store.groups[0].rows[0].hasData, true);
});

test("Amazon Meta lives in the combined view and is not double-counted in store totals", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Amazon USA" }],
    spendRows: [
      { store_id: "s1", spend_date: "2026-11-20", country_code: "US", spend_usd: 12, clicks: 10, impressions: 1000, ad_revenue_usd: 200, ad_orders: 2 },
      { store_id: "s1", spend_date: "2026-11-20", country_code: "CA", spend_usd: 3, clicks: 0, impressions: 250, ad_revenue_usd: 50, ad_orders: 1 },
    ],
    orderRows: [
      order({ id: "us", store_id: "s1", buyer_country: "USA", order_value_usd: 50 }),
      order({ id: "ca", store_id: "s1", ref_no: "PO-CA", buyer_country: "Canada", order_value_usd: 20 }),
    ],
    metaRows: [
      meta({
        store_id: "s1",
        spend_date: "2026-11-20",
        impressions: 2000,
        clicks: 200,
        link_clicks: 50,
        reach: 900,
        amount_spent: 900,
        currency: "INR",
        meta_purchases: 3,
      }),
    ],
    metaUsdToInr: 90,
    dates: ["2026-11-20"],
  })[0];
  assert.deepEqual(
    store.groups.map((g) => g.countryCode),
    ["", "US", "CA"],
    "the combined group is offered first so the store's Meta figures have a visible home"
  );
  const all = store.groups.find((g) => g.countryCode === "")!;
  const row = all.rows.find((r) => r.date === "2026-11-20")!;
  // Normal ads/orders repeat into the combined bucket, Meta lives there only.
  assert.equal(row.spendUsd, 15);
  assert.equal(row.orders, 2);
  assert.equal(row.adOrders, 3);
  assert.equal(row.metaViews, 2000);
  assert.equal(row.metaClicks, 50);
  assert.equal(row.metaSpendUsd, 10, "INR 900 at 90 = USD 10");
  assert.equal(row.reach, 900);
  assert.equal(row.metaOrders, 3);
  assert.equal(row.totalOrders, 8, "2 organic + 3 normal ad + 3 Meta");
  assert.equal(row.totalSpendUsd, 25, "15 normal + 10 Meta USD");
  // Per-country views stay Meta-zero by design.
  for (const code of ["US", "CA"] as const) {
    const g = store.groups.find((x) => x.countryCode === code)!;
    assert.equal(g.totals.metaViews, 0);
    assert.equal(g.totals.metaSpendUsd, 0);
    assert.equal(g.totals.reach, 0);
  }
  // Store totals join normal (from countries) + Meta (from combined)
  // exactly once — the combined bucket's repeated normal figures are not
  // added a second time.
  assert.equal(store.totals.spendUsd, 15);
  assert.equal(store.totals.orders, 2);
  assert.equal(store.totals.adOrders, 3);
  assert.equal(store.totals.revenueUsd, 250);
  assert.equal(store.totals.metaViews, 2000);
  assert.equal(store.totals.metaSpendUsd, 10);
  assert.equal(store.totals.reach, 900);
  assert.equal(store.totals.totalOrders, 8);
  assert.equal(store.totals.totalSpendUsd, 25);
  assert.equal(store.totals.roas, 250 / 25);
});

test("Amazon without Meta entries gets no combined group", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Amazon USA" }],
    spendRows: [{ store_id: "s1", spend_date: "2026-11-20", country_code: "US", spend_usd: 12 }],
    orderRows: [],
    dates: ["2026-11-20"],
  })[0];
  assert.deepEqual(store.groups.map((g) => g.countryCode), ["US"]);
  assert.equal(store.totals.spendUsd, 12);
});

test("Meta views/clicks/spend/orders stay apart from normal ads and add into totals", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Etsy NYKO" }],
    spendRows: [
      {
        store_id: "s1",
        spend_date: "2026-11-20",
        spend_usd: 40,
        clicks: 8,
        impressions: 800,
        ad_orders: 2,
      },
    ],
    orderRows: [order({})],
    metaRows: [
      meta({
        spend_date: "2026-11-20",
        impressions: 2000,
        clicks: 200,
        link_clicks: 50,
        reach: 900,
        amount_spent: 10,
        meta_purchases: 3,
      }),
    ],
    dates: ["2026-11-20"],
  })[0];
  const row = store.groups[0].rows[0];
  // Normal ads block unchanged.
  assert.equal(row.views, 800);
  assert.equal(row.clicks, 8);
  assert.equal(row.ctr, 1);
  assert.equal(row.spendUsd, 40);
  assert.equal(row.adOrders, 2);
  // Meta block: impressions → views, link clicks → clicks, own CTR.
  assert.equal(row.metaViews, 2000);
  assert.equal(row.metaClicks, 50);
  assert.equal(row.metaCtr, 2.5);
  assert.equal(row.metaSpendUsd, 10);
  assert.equal(row.metaOrders, 3);
  assert.equal(row.reach, 900);
  // Combined totals include both.
  assert.equal(row.totalSpendUsd, 50);
  assert.equal(row.totalOrders, 6, "1 organic + 2 normal ad + 3 Meta");
  assert.equal(store.totals.metaViews, 2000);
  assert.equal(store.totals.metaClicks, 50);
  assert.equal(store.totals.metaSpendUsd, 10);
});

test("INR Meta spend converts to USD in META SPEND, TOTAL SPEND and ROAS when a rate is passed", () => {
  const spend: DailyAdSpendRow[] = [
    { store_id: "s1", spend_date: "2026-11-20", spend_usd: 40, ad_revenue_usd: 200, clicks: 8, impressions: 800 },
  ];
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Amazon USA" }],
    spendRows: spend,
    orderRows: [],
    metaRows: [
      meta({
        spend_date: "2026-11-20",
        impressions: 2000,
        link_clicks: 50,
        reach: 900,
        amount_spent: 900,
        currency: "INR",
        meta_purchases: 3,
      }),
    ],
    metaUsdToInr: 90,
    dates: ["2026-11-20"],
  })[0];
  const row = store.groups[0].rows[0];
  // ₹900 at ₹90/$1 = $10 — counted in the USD sheet, never as $900.
  assert.equal(row.metaSpendUsd, 10);
  assert.equal(row.metaSpendInrUnconverted, 0);
  assert.equal(store.hasUnconvertedMetaInr, false);
  assert.equal(row.metaViews, 2000);
  assert.equal(row.totalSpendUsd, 50);
  // ROAS spend includes the converted Meta spend: 200 / (40 + 10) = 4.
  assert.equal(row.roas, 4);
  assert.equal(row.acos, 25);
  assert.equal(store.totals.metaSpendUsd, 10);
});

test("INR Meta spend without a rate stays out of USD totals and is flagged, not dropped", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Etsy NYKO" }],
    spendRows: [],
    orderRows: [],
    metaRows: [
      meta({
        spend_date: "2026-11-20",
        impressions: 100,
        amount_spent: 900,
        currency: "INR",
      }),
    ],
    dates: ["2026-11-20"],
  })[0];
  const row = store.groups[0].rows[0];
  assert.equal(row.metaViews, 100, "people counts still show");
  assert.equal(row.metaSpendUsd, 0, "INR money is not USD money");
  assert.equal(row.metaSpendInrUnconverted, 900, "₹ amount is kept apart, visible");
  assert.equal(row.totalSpendUsd, 0);
  assert.equal(store.hasUnconvertedMetaInr, true);
  assert.equal(store.totals.metaSpendInrUnconverted, 900);
});

test("CSV cells carry the unconverted INR amount and a warning; clean rows stay clean", () => {
  assert.deepEqual(metaInrCsvCells({ metaSpendInrUnconverted: 0 }), ["0", ""]);
  assert.deepEqual(metaInrCsvCells({ metaSpendInrUnconverted: 900 }), [
    "900.00",
    "INR 900.00 NOT in USD totals - no live rate",
  ]);
});

test("Meta spend in a currency other than USD/INR is kept apart with a warning, never in USD totals", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Amazon USA" }],
    spendRows: [{ store_id: "s1", spend_date: "2026-11-20", spend_usd: 40, ad_revenue_usd: 200 }],
    orderRows: [],
    metaRows: [
      meta({
        spend_date: "2026-11-20",
        impressions: 500,
        amount_spent: 25,
        currency: "EUR",
      }),
      meta({
        spend_date: "2026-11-21",
        impressions: 300,
        amount_spent: 10,
        currency: "EUR",
      }),
      // USD, INR and blank-currency entries keep their old behaviour.
      meta({ spend_date: "2026-11-20", amount_spent: 10, currency: "USD" }),
      meta({ spend_date: "2026-11-20", amount_spent: 900, currency: "INR" }),
      meta({ spend_date: "2026-11-20", amount_spent: 5, currency: null }),
    ],
    metaUsdToInr: 90,
    dates: ["2026-11-20", "2026-11-21"],
  })[0];
  const day20 = store.groups[0].rows.find((r) => r.date === "2026-11-20")!;
  // EUR 25 stays out of every USD figure: META SPEND is only USD 10 +
  // blank-currency 5 + converted INR 10; ROAS keeps the old maths.
  assert.equal(day20.metaSpendUsd, 25);
  assert.equal(day20.metaSpendInrUnconverted, 0);
  assert.deepEqual(day20.metaSpendOtherUnconverted, [{ currency: "EUR", amount: 25 }]);
  assert.equal(day20.totalSpendUsd, 65);
  assert.equal(day20.roas, 200 / 65);
  assert.equal(day20.hasData, true);
  // EUR 10 on the next day folds into one EUR line in the store total.
  assert.deepEqual(store.totals.metaSpendOtherUnconverted, [{ currency: "EUR", amount: 35 }]);
  assert.equal(store.totals.metaSpendUsd, 25);
  assert.equal(store.hasUnconvertedMetaOther, true);
  assert.equal(store.hasUnconvertedMetaInr, false);
  assert.equal(formatUnconvertedOther(store.totals.metaSpendOtherUnconverted), "EUR 35.00");
  assert.equal(formatUnconvertedOther([]), "");
});

test("closed Meta campaign: the sheet and its CSV name the close date", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Etsy NYKO" }],
    spendRows: [],
    orderRows: [],
    metaRows: [meta({ spend_date: "2026-11-20", amount_spent: 10, currency: "USD", reach: 100 })],
    dates: ["2026-11-20"],
    metaClosedOn: { s1: "2026-11-18" },
  })[0];
  assert.equal(store.metaCampaignClosedOn, "2026-11-18");
  const lines = buildStoreCsvLines(store);
  const head = lines[0].split(",");
  assert.equal(head[head.length - 1], "META CAMPAIGN");
  assert.ok(lines[1].endsWith(",CLOSED on 2026-11-18"), lines[1]);
  assert.ok(lines[2].endsWith(",CLOSED on 2026-11-18"), lines[2]);
  const totals = buildStoreTotals([store]);
  assert.equal(totals.perStore[0].metaCampaignClosedOn, "2026-11-18");
  const all = buildAllStoresCsvLines(totals);
  assert.ok(all[1].includes("CLOSED on 2026-11-18"), all[1]);
});

test("open Meta campaign: the sheet carries no close date and CSV cell is blank", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Etsy NYKO" }],
    spendRows: [],
    orderRows: [],
    metaRows: [meta({ spend_date: "2026-11-20", amount_spent: 10, currency: "USD", reach: 100 })],
    dates: ["2026-11-20"],
  })[0];
  assert.equal(store.metaCampaignClosedOn, null);
  const lines = buildStoreCsvLines(store);
  assert.ok(lines[1].endsWith(","), "empty META CAMPAIGN cell for an open campaign");
});

test("CSV accounting: the combined Amazon group is detail-only, countries own the subtotals", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Amazon USA" }],
    spendRows: [
      { store_id: "s1", spend_date: "2026-11-20", country_code: "US", spend_usd: 12, clicks: 10, impressions: 1000, ad_revenue_usd: 200, ad_orders: 2 },
      { store_id: "s1", spend_date: "2026-11-20", country_code: "CA", spend_usd: 3, clicks: 0, impressions: 250, ad_revenue_usd: 50, ad_orders: 1 },
    ],
    orderRows: [
      order({ id: "us", store_id: "s1", buyer_country: "USA", order_value_usd: 50 }),
      order({ id: "ca", store_id: "s1", ref_no: "PO-CA", buyer_country: "Canada", order_value_usd: 20 }),
    ],
    metaRows: [
      meta({
        store_id: "s1",
        spend_date: "2026-11-20",
        impressions: 2000,
        clicks: 200,
        link_clicks: 50,
        reach: 900,
        amount_spent: 900,
        currency: "INR",
        meta_purchases: 3,
      }),
    ],
    metaUsdToInr: 90,
    dates: ["2026-11-20"],
  })[0];
  const owned = csvOwnedGroups(store).map((g) => g.countryCode);
  const detail = csvDetailGroups(store).map((g) => g.countryCode);
  assert.deepEqual(owned, ["US", "CA"], "country groups each get a CSV subtotal — never the combined one");
  assert.deepEqual(detail, [""], "the combined group is detail-only so its repeated normal figures are never summed again");
  // The detail group still carries daily Meta; it just must not carry a subtotal.
  const d = csvDetailGroups(store)[0];
  assert.equal(d.rows[0].metaViews, 2000);
  assert.equal(d.rows[0].metaSpendUsd, 10);
  // And the store total already joins normal + Meta exactly once.
  assert.equal(store.totals.spendUsd, 15);
  assert.equal(store.totals.metaSpendUsd, 10);
  assert.equal(store.totals.totalSpendUsd, 25);
});

test("CSV lines: combined group has day rows but NO subtotal; one ALL COUNTRIES total only", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Amazon USA" }],
    spendRows: [
      { store_id: "s1", spend_date: "2026-11-20", country_code: "US", spend_usd: 12, clicks: 10, impressions: 1000, ad_revenue_usd: 200, ad_orders: 2 },
      { store_id: "s1", spend_date: "2026-11-20", country_code: "CA", spend_usd: 3, clicks: 0, impressions: 250, ad_revenue_usd: 50, ad_orders: 1 },
    ],
    orderRows: [
      order({ id: "us", store_id: "s1", buyer_country: "USA", order_value_usd: 50 }),
      order({ id: "ca", store_id: "s1", ref_no: "PO-CA", buyer_country: "Canada", order_value_usd: 20 }),
    ],
    metaRows: [
      meta({
        store_id: "s1",
        spend_date: "2026-11-20",
        impressions: 2000,
        clicks: 200,
        link_clicks: 50,
        reach: 900,
        amount_spent: 900,
        currency: "INR",
        meta_purchases: 3,
      }),
    ],
    metaUsdToInr: 90,
    dates: ["2026-11-20"],
  })[0];
  const lines = buildStoreCsvLines(store);
  // Header + combined day + US day + US subtotal + CA day + CA subtotal + ALL COUNTRIES total.
  assert.equal(lines.length, 7, JSON.stringify(lines, null, 1));
  const cells = (l: string) => l.split(",");
  const headIdx = (name: string) => cells(lines[0]).indexOf(name);
  // Every line except the header carries COUNTRY + DATE columns.
  assert.equal(cells(lines[0])[0], "COUNTRY");
  assert.equal(cells(lines[0])[1], "DATE");
  // Combined ("—") day row is FIRST and carries daily Meta, but is a day row.
  assert.equal(cells(lines[1])[0], "—");
  assert.equal(cells(lines[1])[1], "2026-11-20");
  assert.equal(cells(lines[1])[headIdx("META VIEWS")], "2000", "META VIEWS on the combined day row");
  // No combined SUBTOTAL anywhere: exactly two SUBTOTAL lines (US, CA).
  const subtotals = lines.filter((l) => cells(l)[1] === "SUBTOTAL");
  assert.equal(subtotals.length, 2, "only the country groups own a subtotal");
  assert.deepEqual(
    subtotals.map((l) => cells(l)[0]),
    ["USA (United States)", "Canada"]
  );
  // Exactly one TOTAL line, and it is the ALL COUNTRIES store total.
  const totals = lines.filter((l) => cells(l)[1] === "TOTAL");
  assert.equal(totals.length, 1, "the store total appears exactly once");
  assert.equal(cells(totals[0])[0], "ALL COUNTRIES");
  // That total joins normal + Meta once: TOTAL SPEND 25, META SPEND 10.
  const head = cells(lines[0]);
  assert.equal(cells(totals[0])[head.indexOf("TOTAL SPEND")], "25.00");
  assert.equal(cells(totals[0])[head.indexOf("META SPEND")], "10.00");
  assert.equal(cells(totals[0])[head.indexOf("META VIEWS")], "2000");
  // A reader summing ONLY subtotals never double-counts normal spend.
  const subNormal = subtotals.reduce((sum, l) => sum + Number(cells(l)[head.indexOf("SPEND")]), 0);
  assert.equal(subNormal, 15);
});

test("CSV lines: a store with no countries writes one TOTAL and no COUNTRY column", () => {
  const store = buildDailyAdReport({
    stores: [{ id: "s1", name: "Etsy NYKO" }],
    spendRows: [{ store_id: "s1", spend_date: "2026-11-20", spend_usd: 12 }],
    orderRows: [],
    metaRows: [meta({ spend_date: "2026-11-20", impressions: 100, amount_spent: 5, currency: "USD" })],
    dates: ["2026-11-20"],
  })[0];
  const lines = buildStoreCsvLines(store);
  const cells = (l: string) => l.split(",");
  assert.equal(cells(lines[0])[0], "DATE", "single view: no COUNTRY column");
  assert.equal(lines.filter((l) => cells(l)[0] === "TOTAL").length, 1);
  assert.equal(lines.filter((l) => cells(l)[0] === "SUBTOTAL").length, 0);
  assert.equal(cells(lines[lines.length - 1])[cells(lines[0]).indexOf("META VIEWS")], "100");
});

test("CSV lines: all-stores view has one TOTAL per store plus the grand total", () => {
  const report = buildDailyAdReport({
    stores: [
      { id: "s1", name: "Amazon USA" },
      { id: "s2", name: "Etsy NYKO" },
    ],
    spendRows: [
      { store_id: "s1", spend_date: "2026-11-20", country_code: "US", spend_usd: 12 },
      { store_id: "s2", spend_date: "2026-11-20", spend_usd: 8 },
    ],
    orderRows: [],
    metaRows: [meta({ store_id: "s1", spend_date: "2026-11-20", impressions: 500, amount_spent: 90, currency: "INR" })],
    metaUsdToInr: 90,
    dates: ["2026-11-20"],
  });
  const lines = buildAllStoresCsvLines(buildStoreTotals(report));
  const cells = (l: string) => l.split(",");
  assert.equal(cells(lines[0])[0], "STORE");
  assert.equal(lines.length, 4, "header + 2 store totals + ALL STORES grand total");
  assert.equal(lines.filter((l) => cells(l)[1] === "TOTAL").length, 3);
  assert.equal(cells(lines[lines.length - 1])[0], "ALL STORES");
  // Amazon INR 90 at rate 90 = USD 1 reaches the grand META SPEND exactly once.
  const head = cells(lines[0]);
  assert.equal(cells(lines[lines.length - 1])[head.indexOf("META SPEND")], "1.00");
});
