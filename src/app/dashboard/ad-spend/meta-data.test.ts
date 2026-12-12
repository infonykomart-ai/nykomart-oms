// 2026-12-12 — loader-level proof that Meta totals follow Store Access.
//
// unit tests (store-scope-meta.test.ts) pin the scope *rule*; this file runs
// the real `loadMetaData` against a fake database client and asserts the
// *totals* a restricted employee sees. Fixture spend, in numbers no two
// stores share, so a wrong store leaking in cannot hide behind a coincident
// sum:
//
//   your store   entry e1  spend 1000 INR   reach  100   APPROVED
//   your store   entry e2  spend  500 INR   reach   50   SUBMITTED
//   other store  entry e3  spend 3000 INR   reach  300   APPROVED
//   company-wide entry e4  spend 7000 INR   reach  700   APPROVED
//
// A restricted employee (Store Access = store-mine only) must total
// 1500 INR / reach 150 — e3 and e4 are out of scope and must not appear in
// totals, daily series, campaign summaries, entries, approvals, reports,
// campaign lists, or attributed revenue/orders. A report-all login totals
// 11500 / 1150. Omitting the scope keeps the old company-wide read (11500),
// which is the pre-2026-12-12 behaviour the page no longer uses.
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

const ATTRIBUTIONS = [
  { campaign_id: "campaign-mine", revenue_inr: 2000, status: "ACTIVE" },
  { campaign_id: "campaign-theirs", revenue_inr: 9000, status: "ACTIVE" },
  { campaign_id: "campaign-wide", revenue_inr: 5000, status: "ACTIVE" },
];

const TABLES: Record<string, Record<string, unknown>[]> = {
  ad_accounts: ACCOUNTS,
  ad_campaigns: CAMPAIGNS,
  stores: STORES,
  ad_spend_entries: ENTRIES,
  employees: [{ id: CREATOR, name: "Casey" }],
  ad_order_attributions: ATTRIBUTIONS,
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

async function load(scope?: AdSpendStoreScope) {
  return loadMetaData(client(), [COMPANY], FROM, TO, scope);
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

test("restricted employee: totals count only their own store's spend", async () => {
  const data = await load(RESTRICTED);
  assert.equal(data.ok, true);
  // 1000 (e1) + 500 (e2). e3's 3000 and e4's 7000 must stay out.
  assert.equal(data.totals.totalInr, 1500);
  assert.equal(data.totals.spendInr, 1500);
  assert.equal(data.totals.reach, 150);
  assert.equal(data.totals.impressions, 1500);
});

test("restricted employee: no other-store or company-wide row anywhere", async () => {
  const data = await load(RESTRICTED);

  // Dashboard daily series and campaign roll-ups.
  assert.deepEqual(data.daily, [
    { date: "2026-12-10", totalInr: 1000, spendInr: 1000 },
    { date: "2026-12-11", totalInr: 500, spendInr: 500 },
  ]);
  assert.deepEqual(
    data.campaignSummaries.map((c) => [c.name, c.totalInr]),
    [["My Store Campaign", 1500]],
  );

  // Entry list (APPROVED e1 is filtered out by the loader; SUBMITTED e2 remains)
  // and the approval queue.
  assert.deepEqual(data.entries.map((e) => e.id), ["e2"]);
  assert.deepEqual(data.approvals.map((a) => a.id), ["e2"]);

  // Report rows: only the two own-store entries.
  assert.deepEqual(
    data.reportRows.map((r) => r.id).sort(),
    ["e1", "e2"],
  );

  // Campaign options/lists for the entry form: own store only.
  assert.deepEqual(data.campaigns.map((c) => c.id), ["campaign-mine"]);
  assert.deepEqual(data.campaignRows.map((c) => c.id), ["campaign-mine"]);

  // Attributed revenue/orders follow the campaign scope: 2000, not 16000.
  assert.equal(data.attributedRevenueInr, 2000);
  assert.equal(data.attributedOrders, 1);

  // The ad account itself stays listed (company-level setup, not a number).
  assert.deepEqual(data.accounts.map((a) => a.id), [ACCOUNT]);
});

test("report-all login: every store and the company-wide campaign count", async () => {
  const data = await load(REPORT_ALL);
  assert.equal(data.ok, true);
  assert.equal(data.totals.totalInr, 11500);
  assert.equal(data.totals.reach, 1150);
  assert.deepEqual(
    data.campaigns.map((c) => c.id).sort(),
    ["campaign-mine", "campaign-theirs", "campaign-wide"],
  );
  assert.equal(data.attributedRevenueInr, 16000);
  assert.equal(data.attributedOrders, 3);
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
    assert.equal(restricted.totals.totalInr, 1500);
    const reportAll = await load(REPORT_ALL);
    assert.equal(reportAll.totals.totalInr, 11500);
  } finally {
    TABLES.ad_spend_entries = [...saved];
  }
});

test("no scope passed keeps the old company-wide read", async () => {
  const data = await load(undefined);
  assert.equal(data.totals.totalInr, 11500);
});
