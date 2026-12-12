import { test } from "node:test";
import assert from "node:assert/strict";
import { splitPoNumber } from "./po-number";

test("a single-package order keeps its whole ref_no", () => {
  assert.deepEqual(splitPoNumber("PO-A1263"), { base: "PO-A1263", packageLabel: null });
});

test("a batch package splits into base + suffix", () => {
  assert.deepEqual(splitPoNumber("PO-A1264-1/2"), { base: "PO-A1264", packageLabel: "1/2" });
  assert.deepEqual(splitPoNumber("PO-A1264-2/2"), { base: "PO-A1264", packageLabel: "2/2" });
});

test("the stored ref_no_base wins over the pattern", () => {
  assert.deepEqual(splitPoNumber("PO-A1264-1/2", "PO-A1264"), { base: "PO-A1264", packageLabel: "1/2" });
});

test("a base that itself has dashes stays whole", () => {
  assert.deepEqual(splitPoNumber("RF-2026-0007-3/4"), { base: "RF-2026-0007", packageLabel: "3/4" });
});

test("empty input never invents a number", () => {
  assert.deepEqual(splitPoNumber(null), { base: "", packageLabel: null });
  assert.deepEqual(splitPoNumber("  "), { base: "", packageLabel: null });
});
