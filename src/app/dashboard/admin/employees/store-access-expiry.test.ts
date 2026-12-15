import { test } from "node:test";
import assert from "node:assert/strict";
import { activeStoreGrants, buildStoreGrants, isStoreGrantActive, type StoreAccessGrant } from "./store-access-expiry";

const today = "2026-12-15";

test("active grants include permanent, future and today-expiring rows", () => {
  const grants: StoreAccessGrant[] = [
    { store_id: "permanent", valid_until: null },
    { store_id: "future", valid_until: "2026-12-20" },
    { store_id: "today", valid_until: "2026-12-15" },
    { store_id: "expired", valid_until: "2026-12-14" },
  ];
  assert.deepEqual(
    activeStoreGrants(grants, today).map((grant) => grant.store_id),
    ["permanent", "future", "today"]
  );
  assert.equal(isStoreGrantActive({ store_id: "x", valid_until: "2026-12-14" }, today), false);
});

test("saving with a blank expiry keeps an existing temporary expiry", () => {
  const rows = buildStoreGrants({
    existing: [
      { store_id: "s1", valid_until: "2026-12-20" },
      { store_id: "s2", valid_until: null },
    ],
    storeIds: ["s1", "s2"],
    newExpiry: null,
    clearExpiry: false,
    today,
  });
  assert.deepEqual(rows, [
    { store_id: "s1", valid_until: "2026-12-20" },
    { store_id: "s2", valid_until: null },
  ]);
});

test("a new expiry applies to every ticked store", () => {
  const rows = buildStoreGrants({
    existing: [{ store_id: "s1", valid_until: "2026-12-20" }],
    storeIds: ["s1", "s3"],
    newExpiry: "2026-12-31",
    clearExpiry: false,
    today,
  });
  assert.deepEqual(rows, [
    { store_id: "s1", valid_until: "2026-12-31" },
    { store_id: "s3", valid_until: "2026-12-31" },
  ]);
});

test("clear expiry makes ticked stores permanent", () => {
  const rows = buildStoreGrants({
    existing: [{ store_id: "s1", valid_until: "2026-12-20" }],
    storeIds: ["s1"],
    newExpiry: null,
    clearExpiry: true,
    today,
  });
  assert.deepEqual(rows, [{ store_id: "s1", valid_until: null }]);
});

test("re-ticking an expired store without a new date starts it permanent", () => {
  const rows = buildStoreGrants({
    existing: [{ store_id: "s1", valid_until: "2026-12-14" }],
    storeIds: ["s1"],
    newExpiry: null,
    clearExpiry: false,
    today,
  });
  assert.deepEqual(rows, [{ store_id: "s1", valid_until: null }]);
});
