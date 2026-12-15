import test from "node:test";
import assert from "node:assert/strict";
import { employeeCompanyIds, invalidStoreIds, storesForCompanies } from "./store-access-companies";

const stores = [
  { id: "s1", name: "Store 1", company_id: "c1" },
  { id: "s2", name: "Store 2", company_id: "c2" },
  { id: "s3", name: "Store 3", company_id: "c3" },
];

test("employeeCompanyIds merges home company with extra grants, no duplicates", () => {
  assert.deepEqual(employeeCompanyIds("c1", ["c2", "c1"]), ["c1", "c2"]);
  assert.deepEqual(employeeCompanyIds("c1", []), ["c1"]);
});

test("storesForCompanies keeps only stores in the reachable companies", () => {
  assert.deepEqual(
    storesForCompanies(stores, ["c1", "c3"]).map((s) => s.id),
    ["s1", "s3"]
  );
  assert.deepEqual(storesForCompanies(stores, []), []);
});

test("invalidStoreIds accepts stores in reachable companies", () => {
  assert.deepEqual(invalidStoreIds(["s1", "s3"], stores, ["c1", "c3"]), []);
});

test("invalidStoreIds rejects stores from other companies", () => {
  assert.deepEqual(invalidStoreIds(["s1", "s2"], stores, ["c1", "c3"]), ["s2"]);
});

test("invalidStoreIds rejects unknown store ids", () => {
  assert.deepEqual(invalidStoreIds(["s1", "missing"], stores, ["c1"]), ["missing"]);
});
