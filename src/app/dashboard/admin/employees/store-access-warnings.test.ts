import { test } from "node:test";
import assert from "node:assert/strict";
import { storeWarnings } from "./store-access-warnings";

const storeCompanyId = new Map([
  ["s1", "c1"],
  ["s2", "c2"],
]);

const base = {
  active: true,
  companyIds: ["c1"],
  storeCompanyId,
};

test("Meta access with no store ticked raises the Meta warning", () => {
  const flags = storeWarnings({
    ...base,
    capabilities: new Set(["meta_ads_view", "meta_ads_entry"]),
    storeIds: [],
  });
  assert.deepEqual(flags, { adSpend: false, meta: true });
});

test("a ticked store in a reachable company clears the warning", () => {
  const flags = storeWarnings({
    ...base,
    capabilities: new Set(["meta_ads_view"]),
    storeIds: ["s1"],
  });
  assert.deepEqual(flags, { adSpend: false, meta: false });
});

test("a store from another company does not clear the warning", () => {
  const flags = storeWarnings({
    ...base,
    capabilities: new Set(["meta_ads_view"]),
    storeIds: ["s2"],
  });
  assert.deepEqual(flags, { adSpend: false, meta: true });
});

test("report-all logins see every store, so no warning", () => {
  const flags = storeWarnings({
    ...base,
    capabilities: new Set(["meta_ads_view", "ad_spend_report_all"]),
    storeIds: [],
  });
  assert.deepEqual(flags, { adSpend: false, meta: false });
});

test("inactive logins are skipped", () => {
  const flags = storeWarnings({
    ...base,
    active: false,
    capabilities: new Set(["meta_ads_view"]),
    storeIds: [],
  });
  assert.deepEqual(flags, { adSpend: false, meta: false });
});
