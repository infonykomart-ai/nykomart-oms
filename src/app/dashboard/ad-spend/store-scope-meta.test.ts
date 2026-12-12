// 2026-12-12 — Meta calculations follow Store Access (same rule as the other
// Ad Spend tabs). These pin the scope decision so a later refactor cannot
// quietly widen who sees whose spend totals: a restricted employee sees only
// their assigned stores' campaigns/entries, a company-wide (null-store)
// campaign is hidden from them, and negotiation via a legacy entry row
// (store_id null on the entry, set on its campaign) follows the campaign.
import assert from "node:assert/strict";
import test from "node:test";
import { canAccessMetaStore, visibleMetaStoreId, type AdSpendStoreScope } from "./store-scope";

const mine = "store-mine";
const theirs = "store-theirs";

const restricted: AdSpendStoreScope = {
  companyIds: ["company-1"],
  assignedStoreIds: [mine],
  canSeeAllStores: false,
};

const reportAll: AdSpendStoreScope = {
  companyIds: ["company-1"],
  assignedStoreIds: [],
  canSeeAllStores: true,
};

test("restricted employee: only assigned stores are visible", () => {
  assert.equal(canAccessMetaStore(mine, restricted), true);
  assert.equal(canAccessMetaStore(theirs, restricted), false);
  assert.equal(canAccessMetaStore("store-unrelated", restricted), false);
});

test("restricted employee: company-wide campaigns are hidden", () => {
  assert.equal(canAccessMetaStore(null, restricted), false);
  assert.equal(canAccessMetaStore(undefined, restricted), false);
});

test("ad_spend_report_all: every store and company-wide campaigns", () => {
  assert.equal(canAccessMetaStore(mine, reportAll), true);
  assert.equal(canAccessMetaStore(theirs, reportAll), true);
  assert.equal(canAccessMetaStore(null, reportAll), true);
  assert.equal(canAccessMetaStore(undefined, reportAll), true);
});

test("employee with no store access sees no Meta store at all", () => {
  const none: AdSpendStoreScope = { companyIds: ["company-1"], assignedStoreIds: [], canSeeAllStores: false };
  assert.equal(canAccessMetaStore(mine, none), false);
  assert.equal(canAccessMetaStore(null, none), false);
});

test("legacy entry rows take their campaign's store", () => {
  // Entry saved before its campaign was tied to a store: the entry's null
  // store must not widen the scope past the campaign's store.
  assert.equal(visibleMetaStoreId(null, mine), mine);
  assert.equal(visibleMetaStoreId(null, null), null);
  // The entry's own copied store wins when present.
  assert.equal(visibleMetaStoreId(theirs, mine), theirs);
  assert.equal(canAccessMetaStore(visibleMetaStoreId(null, theirs), restricted), false);
  assert.equal(canAccessMetaStore(visibleMetaStoreId(null, mine), restricted), true);
});
