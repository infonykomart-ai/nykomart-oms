import test from "node:test";
import assert from "node:assert/strict";
import { checkPostAmount } from "./post-amount";

const base = { invoiceGross: 53445, postedSum: 0, enteredAmount: 53445, reviewed: false, itemCount: 12 };

test("a form that matches the invoice is accepted", () => {
  const result = checkPostAmount(base);
  assert.equal(result.ok, true);
  assert.equal(result.cumulativeTarget, 53445);
});

test("the short figure that created the 334 rows is refused", () => {
  // The real failure: ₹48,364 posted against a ₹53,445 bill.
  const result = checkPostAmount({ ...base, enteredAmount: 48364 });
  assert.equal(result.ok, false);
  assert.equal(result.gap, 5081);
  assert.match(result.ok === false ? result.error : "", /short by ₹5081\.00/);
  assert.match(result.ok === false ? result.error : "", /53445\.00/);
  assert.match(result.ok === false ? result.error : "", /48364\.00/);
});

test("posting more than the invoice is refused", () => {
  const result = checkPostAmount({ ...base, enteredAmount: 55000 });
  assert.equal(result.ok, false);
  assert.equal(result.gap, -1555);
  assert.match(result.ok === false ? result.error : "", /more by ₹1555\.00/);
});

test("a half-booked invoice is completed by posting only the rest", () => {
  const result = checkPostAmount({ ...base, postedSum: 20000, enteredAmount: 33445, itemCount: 3 });
  assert.equal(result.ok, true);
  assert.equal(result.cumulativeTarget, 53445);
});

test("re-posting the full invoice on a half-booked one is refused and names the remainder", () => {
  const result = checkPostAmount({ ...base, postedSum: 20000, enteredAmount: 53445, itemCount: 3 });
  assert.equal(result.ok, false);
  assert.match(result.ok === false ? result.error : "", /already booked/);
  assert.match(result.ok === false ? result.error : "", /should carry ₹33445\.00/);
});

test("a reviewed figure is allowed even when it differs", () => {
  const result = checkPostAmount({ ...base, enteredAmount: 49500, reviewed: true, itemCount: 2 });
  assert.equal(result.ok, true);
});

test("reviewed does not change the target it reports", () => {
  const result = checkPostAmount({ ...base, postedSum: 100, enteredAmount: 49500, reviewed: true });
  assert.equal(result.cumulativeTarget, 49600);
});

test("a paisa of rounding is not a mismatch", () => {
  assert.equal(checkPostAmount({ ...base, enteredAmount: 53445.01 }).ok, true);
  assert.equal(checkPostAmount({ ...base, enteredAmount: 53444.99 }).ok, true);
});

test("two paise is a mismatch", () => {
  assert.equal(checkPostAmount({ ...base, enteredAmount: 53444.98 }).ok, false);
});

test("a single-item invoice keeps its wording", () => {
  const result = checkPostAmount({ ...base, invoiceGross: 100, enteredAmount: 90, itemCount: 1 });
  assert.match(result.ok === false ? result.error : "", /This invoice's 1 item add up/);
});

test("an empty invoice does not divide the day", () => {
  // ₹0 invoice: nothing to post, nothing to complain about.
  assert.equal(checkPostAmount({ ...base, invoiceGross: 0, enteredAmount: 0, itemCount: 0 }).ok, true);
  assert.equal(checkPostAmount({ ...base, invoiceGross: 0, enteredAmount: 500, itemCount: 0 }).ok, false);
});
