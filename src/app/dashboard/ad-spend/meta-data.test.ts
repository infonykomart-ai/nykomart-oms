// 2026-12-12 — loader-level proof that Meta totals follow Store Access
// AND that official totals count APPROVED entries only.
//
// unit tests (store-scope-meta.test.ts) pin the scope *rule*; this file runs
// the real `loadMetaData` against a fake database client and asserts the
// *totals* a restricted employee sees. Fixture spend, in numbers no two
// stores share, so a wrong store leaking in cannot hide behind a coincident
// sum:
//
//   your store   entry e1  spend 1000 INR   reach  100   APPROVED
//   your store   entry e2  spend  500 INR   reach   50   SUBMITTED
//   your store   entry e2b spend  250 INR   reach   25   REJECTED
//   other store  entry e3  spend 3000 INR   reach  300   APPROVED
//   company-wide entry e4  spend 7000 INR   reach  700   APPROVED
//
// A restricted employee (Store Access = store-mine only) must total
// 1000 INR official / reach 100, with 500 INR pending shown separately —
// e3 and e4 are out of scope and must not appear anywhere, and the rejected
// e2b (250) must reach NO total at all. A report-all login totals
// 11000 / 1100 official, 500 pending. Omitting the scope keeps the old
// company-wide read (11000 official), which the page no longer uses.
import assert from "node:assert/strict";
import test from "node:test";
import { loadMetaData } from "./meta-data";
import type { AdSpendStoreScope } from "./store-scope";

const COMPANY = "company-1";
const MINE = "store-mine";
const THEIRS = "store-theirs";
const ACCOUNT = "account-1";
const CREATOR = "employee-1";
const FROM = "2026-12-01";
const TO = "2026-12-31";

const STORES = [
  { id: MINE, name: "My Store" },
  { id: THEIRS, name: "Other Store" },
];

const ACCOUNTS = [{ id: ACCOUNT, company_id: COMPANY, name: "Meta Main", currency: "USD" }];

const CAMPAIGNS = [
  {
    id: "campaign-mine",
    name: "My Store Campaign",
    ad_account_id: ACCOUNT,
    store_id: MINE,
    status: "ACTIVE",
    objective: null,
    currency: "USD",
    daily_budget: null,
    lifetime_budget: null,
    start_date: null,
    end_date: null,
  },
  {
    id: "campaign-theirs",
    name: "Other Store Campaign",
    ad_account_id: ACCOUNT,
    store_id: THEIRS,
    status: "ACTIVE",
    objective: null,
    currency: "USD",
    daily_budget: null,
    lifetime_budget: null,
    start_date: null,
    end_date: null,
  },
  {
    // Company-wide: no store. Only report-all logins may see this money.
    id: "campaign-wide",
    name: "Company Wide Campaign",
    ad_account_id: ACCOUNT,
    store_id: null,
    status: "ACTIVE",
    objective: null,
    currency: "USD",
    daily_budget: null,
    lifetime_budget: null,
    start_date: null,
    end_date: null,
  },
];

function entry(partial: Record<string, unknown>) {
  return {
    spend_date: "2026-12-10",
    campaign_id: "campaign-mine",
    store_id: MINE,
    ad_account_id: ACCOUNT,
    currency: "USD",
    amount_spent: 100,
    exchange_rate: 10,
    tax_rate: null,
    payment_method: null,
    billing_reference: null,
    amount_inr: 1000,
    tax_amount_inr: 0,
    total_expense_inr: 1000,
    impressions: 1000,
    reach: 100,
    clicks: 10,
    link_clicks: 8,
    meta_purchases: 1,
    meta_purchase_value: null,
    status: "APPROVED",
    status_note: null,
    created_by_employee_id: CREATOR,
    created_at: "2026-12-10T00:00:00Z",
    ...partial,
  };
}

const ENTRIES = [
  entry({ id: "e1", campaign_id: "campaign-mine", store_id: MINE }), // 1000 / reach 100
  entry({
    id: "e2",
    campaign_id: "campaign-mine",
    store_id: MINE,
    spend_date: "2026-12-11",
    amount_inr: 500,
    total_expense_inr: 500,
    impressions: 500,
    reach: 50,
    clicks: 5,
    link_clicks: 4,
    status: "SUBMITTED",
  }), // 500 / reach 50 — sits in the approval queue
  entry({
    id: "e2b",
    campaign_id: "campaign-mine",
    store_id: MINE,
    spend_date: "2026-12-12",
    amount_inr: 250,
    total_expense_inr: 250,
    impressions: 250,
    reach: 25,
    clicks: 2,
    link_clicks: 2,
    status: "REJECTED",
  }), // rejected — must reach no total at all
  entry({
    id: "e3",
    campaign_id: "campaign-theirs",
    store_id: THEIRS,
    amount_inr: 3000,
    total_expense_inr: 3000,
    impressions: 3000,
    reach: 300,
    clicks: 30,
    link_clicks: 24,
  }), // other store — must never reach a restricted total
  entry({
    id: "e4",
    campaign_id: "campaign-wide",
    store_id: null,
    amount_inr: 7000,
    total_expense_inr: 7000,
    impressions: 7000,
    reach: 700,
    clicks: 70,
    link_clicks: 56,
  }), // company-wide — must never reach a restricted total
];

// 2026-12-12 — OMS orders for the per-store ROAS roll-up. Rate is passed
// as 100 (₹ per $1), so revenue numbers are easy to verify by hand:
//   mine   PO-M1 $100 + PO-M2-1/2 $50 + PO-M2-2/2 $50 → 2 orders, ₹20,000
//   theirs PO-T1 $30 → ₹3,000.  PO-M9's po_date is outside the period.
const ORDERS = [
  { id: "o1", ref_no: "PO-M1", store_id: MINE, order_date: "2026-12-05", po_date: null, order_value_usd: 100 },
  { id: "o2", ref_no: "PO-M2-1/2", store_id: MINE, order_date: "2026-12-06", po_date: "2026-12-06", order_value_usd: 50 },
  { id: "o3", ref_no: "PO-M2-2/2", store_id: MINE, order_date: "2026-12-06", po_date: "2026-12-06", order_value_usd: 50 },
  { id: "o9", ref_no: "PO-M9", store_id: MINE, order_date: "2026-12-05", po_date: "2026-11-30", order_value_usd: 999 },
  { id: "o5", ref_no: "PO-T1", store_id: THEIRS, order_date: "2026-12-05", po_date: null, order_value_usd: 30 },
];

const TABLES: Record<string, Record<string, unknown>[]> = {
  ad_accounts: ACCOUNTS,
  ad_campaigns: CAMPAIGNS,
  stores: STORES,
  ad_spend_entries: ENTRIES,
  employees: [{ id: CREATOR, name: "Casey" }],
  orders: ORDERS,
};

/**
 * Minimal stand-in for the Supabase query builder: chains ignore their
 * arguments (the loader's own code does the scoping being tested) and
 * awaiting the builder resolves to `{ data, error: null }`, exactly like
 * the parts of PostgREST the loader uses.
 */
function fakeSupabase() {
  function builder(table: string) {
    const b: Record<string, unknown> = {
      select: () => b,
      in: () => b,
      eq: () => b,
      neq: () => b,
      is: () => b,
      or: () => b,
      gte: () => b,
      lte: () => b,
      order: () => b,
      limit: () => b,
      maybeSingle: async () => ({ data: null, error: null }),
      then: (resolve: (v: unknown) => void) =>
        resolve({ data: TABLES[table] ?? [], error: null }),
    };
    return b;
  }
  return { from: (table: string) => builder(table) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const client = () => fakeSupabase() as any;

async function load(scope?: AdSpendStoreScope, usdToInr: number | null = null) {
  return loadMetaData(client(), [COMPANY], FROM, TO, scope, usdToInr);
}

const RESTRICTED: AdSpendStoreScope = {
  companyIds: [COMPANY],
  assignedStoreIds: [MINE],
  canSeeAllStores: false,
};

const REPORT_ALL: AdSpendStoreScope = {
  companyIds: [COMPANY],
  assignedStoreIds: [],
  canSeeAllStores: true,
};

test("restricted employee: official totals count only approved own-store spend", async () => {
  const data = await load(RESTRICTED);
  assert.equal(data.ok, true);
  // Official: 1000 (APPROVED e1) only. e2 (500, SUBMITTED) is pending, the
  // rejected e2b (250) is nowhere, and e3/e4 are out of scope.
  assert.equal(data.totals.totalInr, 1000);
  assert.equal(data.totals.spendInr, 1000);
  assert.equal(data.totals.reach, 100);
  assert.equal(data.totals.impressions, 1000);
  // Pending is shown separately: SUBMITTED e2 only.
  assert.equal(data.pendingTotals.totalInr, 500);
  assert.equal(data.pendingTotals.spendInr, 500);
  assert.equal(data.pendingTotals.reach, 50);
  assert.equal(data.pendingTotals.impressions, 500);
});

test("restricted employee: no other-store or company-wide row anywhere", async () => {
  const data = await load(RESTRICTED);

  // Dashboard daily series and campaign roll-ups: APPROVED only.
  assert.deepEqual(data.daily, [
    { date: "2026-12-10", totalInr: 1000, spendInr: 1000 },
  ]);
  assert.deepEqual(
    data.campaignSummaries.map((c) => [c.name, c.totalInr]),
    [["My Store Campaign", 1000]],
  );

  // Entry list (APPROVED e1 is filtered out by the loader; SUBMITTED e2 and
  // REJECTED e2b remain — rows are listed, they just never reach a total)
  // and the approval queue.
  assert.deepEqual(data.entries.map((e) => e.id).sort(), ["e2", "e2b"]);
  assert.deepEqual(data.approvals.map((a) => a.id), ["e2"]);

  // Report rows: only the own-store entries (every status still listed).
  assert.deepEqual(
    data.reportRows.map((r) => r.id).sort(),
    ["e1", "e2", "e2b"],
  );

  // Campaign options/lists for the entry form: own store only.
  assert.deepEqual(data.campaigns.map((c) => c.id), ["campaign-mine"]);
  assert.deepEqual(data.campaignRows.map((c) => c.id), ["campaign-mine"]);

  // The ad account itself stays listed (company-level setup, not a number).
  assert.deepEqual(data.accounts.map((a) => a.id), [ACCOUNT]);
});

test("report-all login: every store and the company-wide campaign count", async () => {
  const data = await load(REPORT_ALL);
  assert.equal(data.ok, true);
  // Official: e1 (1000) + e3 (3000) + e4 (7000). Pending: e2 (500).
  assert.equal(data.totals.totalInr, 11000);
  assert.equal(data.totals.reach, 1100);
  assert.equal(data.pendingTotals.totalInr, 500);
  assert.deepEqual(
    data.campaigns.map((c) => c.id).sort(),
    ["campaign-mine", "campaign-theirs", "campaign-wide"],
  );
});

test("legacy entry rows take their campaign's store for scoping", async () => {
  // Entry saved before its campaign was tied to a store: the row carries
  // store_id null. The loader must still scope it by the campaign's store —
  // neither leak it into the restricted total nor hide it from report-all.
  const saved = TABLES.ad_spend_entries ?? [];
  TABLES.ad_spend_entries = saved.map((e) =>
    e.id === "e3" ? { ...e, store_id: null } : e,
  );
  try {
    const restricted = await load(RESTRICTED);
    assert.equal(restricted.totals.totalInr, 1000);
    const reportAll = await load(REPORT_ALL);
    assert.equal(reportAll.totals.totalInr, 11000);
  } finally {
    TABLES.ad_spend_entries = [...saved];
  }
});

test("closed campaign: closedOn carries the stored close date", async () => {
  const saved = TABLES.ad_campaigns;
  TABLES.ad_campaigns = saved.map((c) =>
    c.id === "campaign-mine" ? { ...c, status: "ARCHIVED", end_date: "2026-12-15" } : c,
  );
  try {
    const data = await load(RESTRICTED);
    assert.equal(data.campaigns[0].closedOn, "2026-12-15");
    assert.equal(data.campaignRows[0].closedOn, "2026-12-15");
  } finally {
    TABLES.ad_campaigns = saved;
  }
});

// An active campaign must not look closed.
test("active campaign: closedOn is null", async () => {
  const data = await load(RESTRICTED);
  assert.equal(data.campaigns[0].closedOn, null);
  assert.equal(data.campaignRows[0].closedOn, null);
});

test("no scope passed keeps the old company-wide read", async () => {
  const data = await load(undefined);
  assert.equal(data.totals.totalInr, 11000);
  assert.equal(data.pendingTotals.totalInr, 500);
});

test("store ROAS: restricted login sees only its own store's orders vs approved spend", async () => {
  const data = await load(RESTRICTED, 100);
  assert.equal(data.revenueUsdToInr, 100);
  // Mine only: 2 orders (PO-M2 parts merged, PO-M9 out of period dropped),
  // revenue $200 → ₹20,000, approved spend ₹1,000 → ROAS 20×, CPA ₹500.
  // The other store's order and the company-wide ₹7,000 are nowhere.
  assert.deepEqual(data.storeRoas, [
    {
      storeId: MINE,
      storeName: "My Store",
      orders: 2,
      revenueUsd: 200,
      revenueInr: 20000,
      approvedSpendInr: 1000,
      roas: 20,
      cpa: 500,
    },
  ]);
});

test("store ROAS: report-all sees every store plus the company-wide row last", async () => {
  const data = await load(REPORT_ALL, 100);
  const byStore = new Map(data.storeRoas.map((r) => [r.storeId, r]));
  const theirs = byStore.get(THEIRS);
  assert.equal(theirs?.orders, 1);
  assert.equal(theirs?.revenueInr, 3000);
  assert.equal(theirs?.approvedSpendInr, 3000);
  assert.equal(theirs?.roas, 1);
  assert.equal(theirs?.cpa, 3000);
  const wide = byStore.get(null);
  assert.equal(wide?.storeName, "Company-wide (no store)");
  assert.equal(wide?.approvedSpendInr, 7000);
  assert.equal(wide?.roas, 0);
  assert.equal(wide?.cpa, null);
  assert.equal(data.storeRoas[data.storeRoas.length - 1]?.storeId, null);
});

test("store ROAS without a rate: revenue/ROAS blank, CPA still computes", async () => {
  const data = await load(RESTRICTED);
  assert.equal(data.revenueUsdToInr, null);
  assert.equal(data.storeRoas[0]?.revenueInr, null);
  assert.equal(data.storeRoas[0]?.roas, null);
  assert.equal(data.storeRoas[0]?.cpa, 500);
});

// 2026-12-12 — an APPROVED entry in a currency other than USD/INR whose INR
// was never stored (exchange_rate 0, amount_inr 0 — e.g. a legacy or
// externally-written row) must not vanish behind a quiet ₹0 in the Meta
// dashboard totals. It stays OUT of the INR totals and ROAS, and is flagged
// separately with its own currency. A correctly rated EUR entry (INR stored
// at its entered rate) counts normally and is not flagged.
test("EUR entry with no stored INR is flagged unconverted, not silently ₹0", async () => {
  const saved = TABLES.ad_spend_entries ?? [];
  TABLES.ad_spend_entries = [
    ...saved,
    entry({
      id: "e-eur-unrated",
      campaign_id: "campaign-mine",
      store_id: MINE,
      spend_date: "2026-12-13",
      currency: "EUR",
      amount_spent: 25,
      exchange_rate: 0,
      amount_inr: 0,
      tax_amount_inr: 0,
      total_expense_inr: 0,
    }), // approved, EUR 25 with no stored INR — must be flagged apart
    entry({
      id: "e-eur-rated",
      campaign_id: "campaign-mine",
      store_id: MINE,
      spend_date: "2026-12-14",
      currency: "EUR",
      amount_spent: 10,
      exchange_rate: 90,
      amount_inr: 900,
      tax_amount_inr: 0,
      total_expense_inr: 900,
    }), // approved, EUR 10 at rate 90 = ₹900 stored — counts normally
  ];
  try {
    const data = await load(RESTRICTED);
    assert.equal(data.ok, true);
    // Official INR total: 1000 (USD e1) + 900 (rated EUR). The unrated
    // EUR 25 adds nothing and is flagged separately instead of being lost.
    assert.equal(data.totals.totalInr, 1900);
    assert.equal(data.totals.spendInr, 1900);
    assert.deepEqual(data.totals.unconverted, [{ currency: "EUR", amount: 25 }]);
    // Pending keeps its own flag and the rejected row stays out everywhere.
    assert.deepEqual(data.pendingTotals.unconverted, []);
  } finally {
    TABLES.ad_spend_entries = [...saved];
  }
});
