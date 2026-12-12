import assert from "node:assert/strict";
import test from "node:test";
import { computeAmounts, formatUnconvertedSpend, isPendingStatus, nextStatus, summarize, summarizeApproved, summarizePending } from "./spend-rules";

// 2026-12-11 — the money and approval rules the Meta Ads tabs depend on.
// These are the numbers a report sums, so a silent change here must fail.

test("computeAmounts keeps spend and tax separate and rounds to paise", () => {
  const a = computeAmounts(100, 83.25, 18);
  assert.equal(a.amountInr, 8325);
  assert.equal(a.taxAmountInr, 1498.5);
  assert.equal(a.totalExpenseInr, 9823.5);
});

test("computeAmounts never returns NaN for a bad rate", () => {
  assert.deepEqual(computeAmounts(50, 0, null), { amountInr: 0, taxAmountInr: 0, totalExpenseInr: 0 });
  assert.deepEqual(computeAmounts(Number.NaN, 83, null), { amountInr: 0, taxAmountInr: 0, totalExpenseInr: 0 });
});

test("tax is applied to the INR amount, not to the foreign amount", () => {
  const a = computeAmounts(10, 80, 10);
  assert.equal(a.amountInr, 800);
  assert.equal(a.taxAmountInr, 80);
  assert.equal(a.totalExpenseInr, 880);
});

test("approval path: draft → submitted → review → verified → approved", () => {
  assert.equal(nextStatus("DRAFT", "submit"), "SUBMITTED");
  assert.equal(nextStatus("SUBMITTED", "review"), "UNDER_REVIEW");
  assert.equal(nextStatus("UNDER_REVIEW", "verify"), "VERIFIED");
  assert.equal(nextStatus("VERIFIED", "approve"), "APPROVED");
});

test("approval path refuses skipping a stage", () => {
  assert.equal(nextStatus("DRAFT", "approve"), undefined);
  assert.equal(nextStatus("SUBMITTED", "approve"), undefined);
  assert.equal(nextStatus("APPROVED", "submit"), undefined);
  assert.equal(nextStatus("APPROVED", "reject"), undefined);
});

test("correction and reject are only possible before approval", () => {
  assert.equal(nextStatus("SUBMITTED", "correction"), "CORRECTION_REQUIRED");
  assert.equal(nextStatus("CORRECTION_REQUIRED", "submit"), "SUBMITTED");
  assert.equal(nextStatus("VERIFIED", "reject"), "REJECTED");
});

test("summarize refuses to invent ROAS and avoids divide-by-zero", () => {
  const t = summarize([
    {
      totalExpenseInr: 1100,
      amountInr: 1000,
      taxAmountInr: 100,
      impressions: 0,
      clicks: 0,
      linkClicks: 0,
      reach: 0,
      metaPurchases: 0,
      metaPurchaseValue: 0,
      status: "SUBMITTED",
    },
  ]);
  assert.equal(t.totalInr, 1100);
  assert.equal(t.ctr, null);
  assert.equal(t.cpc, null);
  assert.equal(t.cpm, null);
  assert.equal(t.roas, null);
  assert.equal(t.cpa, null);
});

test("summarize computes CTR / CPC / CPM from totals", () => {
  const t = summarize([
    {
      totalExpenseInr: 500,
      amountInr: 500,
      taxAmountInr: 0,
      impressions: 1000,
      clicks: 10,
      linkClicks: 8,
      reach: 500,
      metaPurchases: 2,
      metaPurchaseValue: 0,
      status: "APPROVED",
    },
  ]);
  assert.equal(t.ctr, 1);
  assert.equal(t.cpc, 50);
  assert.equal(t.cpm, 500);
  assert.equal(t.cpa, 250);
});

// 2026-12-12 — official totals are APPROVED entries only; pending rows get
// their own total and REJECTED spend counts nowhere.
function row(status: Parameters<typeof summarize>[0][number]["status"], total: number) {
  return {
    totalExpenseInr: total,
    amountInr: total,
    taxAmountInr: 0,
    impressions: 100,
    clicks: 1,
    linkClicks: 1,
    reach: 10,
    metaPurchases: 0,
    metaPurchaseValue: 0,
    status,
  };
}

test("isPendingStatus: live-not-approved is pending, approved and rejected are not", () => {
  for (const s of ["DRAFT", "SUBMITTED", "UNDER_REVIEW", "VERIFIED", "CORRECTION_REQUIRED"] as const) {
    assert.equal(isPendingStatus(s), true, s);
  }
  assert.equal(isPendingStatus("APPROVED"), false);
  assert.equal(isPendingStatus("REJECTED"), false);
});

test("summarizeApproved counts only approved rows; rejected excluded everywhere", () => {
  const rows = [
    row("APPROVED", 1000),
    row("SUBMITTED", 500),
    row("DRAFT", 200),
    row("REJECTED", 9000),
  ];
  assert.equal(summarizeApproved(rows).totalInr, 1000);
  assert.equal(summarizePending(rows).totalInr, 700);
  assert.equal(summarize(rows).totalInr, 10700); // plain summarize itself is unchanged
});

// 2026-12-12 — a row with a real spend amount but NO stored INR (legacy /
// external rows saved without a rate) must not vanish behind a quiet ₹0.
// It stays out of the INR totals and is flagged separately, in its own
// currency. A correctly rated EUR row (INR stored at its entered rate)
// counts normally and is NOT flagged.
test("spend with no stored INR is flagged unconverted, never silently ₹0", () => {
  const eurNoRate = {
    totalExpenseInr: 0,
    amountInr: 0,
    taxAmountInr: 0,
    impressions: 100,
    clicks: 1,
    linkClicks: 1,
    reach: 10,
    metaPurchases: 0,
    metaPurchaseValue: 0,
    status: "APPROVED" as const,
    currency: "EUR",
    amountSpent: 25,
    exchangeRate: 0,
  };
  const eurSecond = { ...eurNoRate, amountSpent: 10 };
  const eurRated = {
    ...eurNoRate,
    totalExpenseInr: 900,
    amountInr: 900,
    amountSpent: 10,
    exchangeRate: 90,
  };
  const t = summarizeApproved([eurNoRate, eurSecond, eurRated]);
  // Only the rated ₹900 counts in the INR total; the unrated EUR 35 is apart.
  assert.equal(t.totalInr, 900);
  assert.equal(t.spendInr, 900);
  assert.deepEqual(t.unconverted, [{ currency: "EUR", amount: 35 }]);
  assert.equal(formatUnconvertedSpend(t.unconverted), "EUR 35.00");
});

test("unconverted flag follows status: pending apart, rejected nowhere, zero/old rows clean", () => {
  const base = {
    totalExpenseInr: 0,
    amountInr: 0,
    taxAmountInr: 0,
    impressions: 0,
    clicks: 0,
    linkClicks: 0,
    reach: 0,
    metaPurchases: 0,
    metaPurchaseValue: 0,
    currency: "GBP",
    amountSpent: 12,
    exchangeRate: 0,
  };
  const pending = summarizePending([{ ...base, status: "SUBMITTED" }]);
  assert.deepEqual(pending.unconverted, [{ currency: "GBP", amount: 12 }]);
  assert.equal(summarizeApproved([{ ...base, status: "REJECTED" }]).unconverted.length, 0);
  assert.equal(summarizePending([{ ...base, status: "REJECTED" }]).unconverted.length, 0);
  // A zero-spend row and an old row with no currency fields at all stay clean.
  assert.equal(summarize([{ ...base, status: "APPROVED", amountSpent: 0 }]).unconverted.length, 0);
  const old = summarize([{ totalExpenseInr: 100, amountInr: 100, taxAmountInr: 0, impressions: 0, clicks: 0, linkClicks: 0, reach: 0, metaPurchases: 0, metaPurchaseValue: 0, status: "APPROVED" }]);
  assert.equal(old.unconverted.length, 0);
});
