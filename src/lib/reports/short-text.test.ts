import test from "node:test";
import assert from "node:assert/strict";
import { REPORT_TEXT_MAX, shortReportText } from "./short-text";

test("an empty line is a dash, never blank", () => {
  assert.equal(shortReportText(null), "—");
  assert.equal(shortReportText(undefined), "—");
  assert.equal(shortReportText(""), "—");
  assert.equal(shortReportText("   "), "—");
});

test("a line that already fits is returned untouched", () => {
  assert.equal(shortReportText("Order PO-A990 packed"), "Order PO-A990 packed");
});

test("a line at exactly the limit is not shortened", () => {
  const exact = "x".repeat(REPORT_TEXT_MAX);
  assert.equal(shortReportText(exact), exact);
  assert.equal(shortReportText(exact).endsWith("…"), false);
});

test("a longer line is cut on a word boundary with an ellipsis", () => {
  const text = "Vendor invoice 06 · M/s RUKSAR BANO · 10 bills · ₹53,571.00 awaiting finance approval from the accounts team";
  assert.ok(text.length > REPORT_TEXT_MAX, "fixture must be longer than the limit");
  const out = shortReportText(text);
  assert.ok(out.length <= REPORT_TEXT_MAX + 1, `length ${out.length}`);
  assert.ok(out.endsWith("…"));
  assert.equal(out, out.trimEnd());
  // the cut lands after a whole word, not in the middle of one
  assert.equal(text.startsWith(out.slice(0, -1)), true);
});

test("a line with no spaces is hard-cut, not left long", () => {
  const out = shortReportText("A".repeat(200));
  assert.equal(out.length, REPORT_TEXT_MAX + 1);
  assert.ok(out.endsWith("…"));
});

test("newlines and repeated spaces collapse to one line", () => {
  assert.equal(shortReportText("Task  one\n\ntwo   three"), "Task one two three");
});

test("a multi-line task description shorter than the limit still collapses", () => {
  const out = shortReportText("[Task] HAND WOOL TUFTED RUG\n(rugara)");
  assert.equal(out, "[Task] HAND WOOL TUFTED RUG (rugara)");
  assert.equal(out.includes("\n"), false);
});

test("the limit can be overridden per call", () => {
  assert.equal(shortReportText("one two three four five", 9), "one two…");
  assert.equal(shortReportText("one two three four five", 100), "one two three four five");
});

test("the cut never drops below the 60% word-boundary guard", () => {
  // The first space is very early, so a naive lastIndexOf would cut much too
  // short; the guard keeps the slice instead.
  const out = shortReportText(`a ${"b".repeat(100)}`, 60);
  assert.equal(out.length, 61);
  assert.ok(out.endsWith("…"));
});
