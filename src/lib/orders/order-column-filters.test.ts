import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildOrderFilterExpression,
  datePrefixBounds,
  numericFilterValue,
  parseColumnFilters,
} from "./order-column-filters";

// 2026-11-30 — the Orders page's per-column filters must run in the database,
// not just over the newest 300 loaded rows. Dates and Qty are the tricky ones:
// PostgREST rejects a cast on a filter column, so they become a prefix range
// (dates) and an exact match (Qty). These cases pin that expression shape.

const CTX = {
  stores: [
    { id: "store-1", name: "Amazon Arts of Jaipur" },
    { id: "store-2", name: "Etsy Arts of Jaipur" },
  ],
  itemCategories: [{ id: "cat-1", name: "Cotton Rug" }],
  parties: [{ id: "party-1", name: "Sharma Traders" }],
};

function build(q: string, filters: { key: string; value: string }[]) {
  return buildOrderFilterExpression(q, filters, CTX);
}

test("parseColumnFilters reads repeated f= params and skips empty ones", () => {
  assert.deepEqual(parseColumnFilters(["poNo=PO-A11", "qty=12", "broken", "x="]), [
    { key: "poNo", value: "PO-A11" },
    { key: "qty", value: "12" },
  ]);
  assert.deepEqual(parseColumnFilters(undefined), []);
});

test("a plain text column still filters with ilike", () => {
  assert.equal(build("", [{ key: "poNo", value: "A11" }]).expression, "ref_no.ilike.%A11%");
});

test("a store filter maps the typed name to store ids", () => {
  const { expression } = build("", [{ key: "store", value: "etsy" }]);
  assert.equal(expression, "store_id.in.(store-2)");
});

test("a store that does not exist matches no rows instead of an empty in.()", () => {
  const { expression, matchesNothing } = build("", [{ key: "store", value: "Nope" }]);
  assert.equal(expression, null);
  assert.equal(matchesNothing, true);
});

test("an unknown column key is ignored rather than breaking the query", () => {
  assert.deepEqual(build("", [{ key: "nonsense", value: "x" }]), { expression: null, matchesNothing: false });
});

test("datePrefixBounds expands year, month and day prefixes", () => {
  assert.deepEqual(datePrefixBounds("2024"), { gte: "2024-01-01", lt: "2025-01-01" });
  assert.deepEqual(datePrefixBounds("2026-11"), { gte: "2026-11-01", lt: "2026-12-01" });
  assert.deepEqual(datePrefixBounds("2026-11-28"), { gte: "2026-11-28", lt: "2026-11-29" });
  assert.deepEqual(datePrefixBounds("2026-12"), { gte: "2026-12-01", lt: "2027-01-01" });
});

test("datePrefixBounds rejects impossible and non-prefix values", () => {
  assert.equal(datePrefixBounds("2023-02-29"), null);
  assert.equal(datePrefixBounds("2026-13"), null);
  assert.equal(datePrefixBounds("11-28"), null);
  assert.equal(datePrefixBounds("28/11/2026"), null);
  assert.deepEqual(datePrefixBounds("2024-02-29"), { gte: "2024-02-29", lt: "2024-03-01" });
});

test("Order Date / Dispatch Date / Entered become half-open date ranges", () => {
  assert.equal(
    build("", [{ key: "orderDate", value: "2026-11" }]).expression,
    "and(order_date.gte.2026-11-01,order_date.lt.2026-12-01)"
  );
  assert.equal(
    build("", [{ key: "dispatchDate", value: "2026-11-28" }]).expression,
    "and(dispatch_date.gte.2026-11-28,dispatch_date.lt.2026-11-29)"
  );
  assert.equal(
    build("", [{ key: "entered", value: "2026" }]).expression,
    "and(entry_timestamp.gte.2026-01-01,entry_timestamp.lt.2027-01-01)"
  );
});

test("a date typed in a shape that cannot be a range is left to the browser filter", () => {
  assert.deepEqual(build("", [{ key: "orderDate", value: "28/11" }]), {
    expression: null,
    matchesNothing: false,
  });
});

test("Qty compares as an integer, not a substring", () => {
  assert.equal(numericFilterValue(" 012 "), "12");
  assert.equal(numericFilterValue("12pcs"), null);
  assert.equal(build("", [{ key: "qty", value: "12" }]).expression, "qty.eq.12");
  assert.deepEqual(build("", [{ key: "qty", value: "abc" }]), { expression: null, matchesNothing: false });
});

test("page search, text filter and date filter combine into one AND expression", () => {
  const { expression } = build("PO-1", [
    { key: "poNo", value: "A11" },
    { key: "orderDate", value: "2026-11" },
  ]);
  assert.ok(expression?.startsWith("and(or(ref_no.ilike.%PO-1%,"), expression ?? "");
  assert.ok(expression?.includes(",ref_no.ilike.%A11%"));
  assert.ok(expression?.endsWith(",order_date.gte.2026-11-01,order_date.lt.2026-12-01)"));
});

test("a value that sanitizes away adds nothing to the query", () => {
  assert.deepEqual(build("", [{ key: "poNo", value: "%" }]), { expression: null, matchesNothing: false });
});