import assert from "node:assert/strict";
import test from "node:test";
import {
  ACTIVITY_ROW_LIMIT,
  employeeActivityQuery,
  exportQueryString,
  normalizeActivityQuery,
  sameActivityQuery,
} from "./scope";

// 2026-12-04c (Phase 7) — employee isolation, filter normalisation and the
// "file is the screen" rule.

const companies = ["c1", "c2"];
const today = "2026-12-04";

test("an employee query always belongs to that employee, whatever the URL says", () => {
  const query = employeeActivityQuery(
    { employee: "11111111-1111-1111-1111-111111111111" },
    { employeeId: "22222222-2222-2222-2222-222222222222", companyIds: companies, today }
  );

  assert.equal(query.employeeId, "22222222-2222-2222-2222-222222222222");
  assert.deepEqual(query.companyIds, companies);
});

test("a filter can never widen the company scope", () => {
  const withOtherCompany = normalizeActivityQuery(
    { employee: "33333333-3333-3333-3333-333333333333" },
    { companyIds: companies, today }
  );

  assert.deepEqual(withOtherCompany.companyIds, companies);
  // The employee id is a NARROWING filter; the query it produces still only
  // ever reads the caller's companies.
  assert.equal(withOtherCompany.employeeId, "33333333-3333-3333-3333-333333333333");
});

test("a malformed employee id is ignored instead of filtered into nothing", () => {
  assert.equal(normalizeActivityQuery({ employee: "not-a-uuid" }, { companyIds: companies, today }).employeeId, null);
  assert.equal(normalizeActivityQuery({ employee: "" }, { companyIds: companies, today }).employeeId, null);
});

test("a reversed date range collapses to the same single day", () => {
  const query = normalizeActivityQuery(
    { from: "2026-12-04", to: "2026-12-01" },
    { companyIds: companies, today }
  );
  assert.equal(query.from, "2026-12-04");
  assert.equal(query.to, "2026-12-04");
});

test("bad dates fall back to today instead of matching nothing", () => {
  const query = normalizeActivityQuery(
    { from: "yesterday", to: "2026-12-04" },
    { companyIds: companies, today }
  );
  assert.equal(query.from, today);
  assert.equal(query.to, today);
});

test("the export carries exactly the screen's query", () => {
  const input = { from: "2026-12-01", to: "2026-12-04", module: "orders", action: "create" };
  const screen = normalizeActivityQuery(input, { companyIds: companies, today });
  // The export route parses the very same query string the page rendered.
  const params = new URLSearchParams(exportQueryString(screen));
  const exported = normalizeActivityQuery(
    {
      from: params.get("from") ?? undefined,
      to: params.get("to") ?? undefined,
      employee: params.get("employee") ?? undefined,
      module: params.get("module") ?? undefined,
      action: params.get("action") ?? undefined,
    },
    { companyIds: companies, today }
  );

  assert.equal(sameActivityQuery(screen, exported), true);
  // …and the same limit, so a download cannot silently hold 1,000 rows while
  // the screen shows 300.
  assert.equal(exported.limit, ACTIVITY_ROW_LIMIT);
});

test("a different window is a different query — the check is not a no-op", () => {
  const screen = normalizeActivityQuery({ from: "2026-12-01", to: "2026-12-04" }, { companyIds: companies, today });
  const other = normalizeActivityQuery({ from: "2026-12-02", to: "2026-12-04" }, { companyIds: companies, today });
  assert.equal(sameActivityQuery(screen, other), false);
});

test("a department filter survives the export round trip and never widens the company scope", () => {
  const department = "44444444-4444-4444-4444-444444444444";
  const screen = normalizeActivityQuery({ department, module: "orders" }, { companyIds: companies, today });
  assert.equal(screen.departmentId, department);
  assert.deepEqual(screen.companyIds, companies);

  const params = new URLSearchParams(exportQueryString(screen));
  const exported = normalizeActivityQuery(
    {
      department: params.get("department") ?? undefined,
      module: params.get("module") ?? undefined,
    },
    { companyIds: companies, today }
  );
  assert.equal(sameActivityQuery(screen, exported), true);
  assert.equal(exported.departmentId, department);

  // …and a different department is a different query (the check is not a no-op).
  const other = normalizeActivityQuery(
    { department: "55555555-5555-5555-5555-555555555555" },
    { companyIds: companies, today }
  );
  assert.equal(sameActivityQuery(screen, other), false);
  // A malformed department id is ignored instead of filtering everything out.
  assert.equal(normalizeActivityQuery({ department: "ops" }, { companyIds: companies, today }).departmentId, null);
});

test("the CSV link only carries the filters that were actually used", () => {
  const query = normalizeActivityQuery({ module: "orders" }, { companyIds: companies, today });
  const params = new URLSearchParams(exportQueryString(query));
  assert.equal(params.has("employee"), false);
  assert.equal(params.get("module"), "orders");
  assert.equal(params.get("from"), today);
});
