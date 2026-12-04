import assert from "node:assert/strict";
import test from "node:test";
import {
  MIN_SAMPLES,
  comparisonKey,
  summarizeProductivity,
  valueBand,
  type ProductivityUnit,
} from "./productivity";

// 2026-12-04b (Phase 6) — the three honesty rules: comparable only, no trend
// under MIN_SAMPLES, cancelled work excluded. The last test is the gate's own
// "hand-checked 7-day example".

test("under five completed units there is no average and no trend", () => {
  const current: ProductivityUnit[] = [300, 420, 360, 480].map((seconds) => ({
    key: "Rug 4x6",
    seconds,
  }));
  const previous: ProductivityUnit[] = [600, 600, 600, 600, 600, 600].map((seconds) => ({
    key: "Rug 4x6",
    seconds,
  }));

  const summary = summarizeProductivity(current, previous);
  const group = summary.groups[0];

  assert.equal(group.samples, 4);
  assert.equal(group.sufficient, false, "4 units is below the minimum");
  assert.equal(group.trendPct, null, "a 4-sample week can never show a trend");
  assert.equal(MIN_SAMPLES, 5);
});

test("cancelled work is excluded and counted, never averaged in", () => {
  const units: ProductivityUnit[] = [
    { key: "Rug 4x6", seconds: 300 },
    { key: "Rug 4x6", seconds: 300 },
    { key: "Rug 4x6", seconds: 300 },
    { key: "Rug 4x6", seconds: 300 },
    { key: "Rug 4x6", seconds: 300 },
    // A cancelled 3-second task must not drag the average down.
    { key: "Rug 4x6", seconds: 3, cancelled: true },
  ];

  const summary = summarizeProductivity(units);

  assert.equal(summary.excludedCancelled, 1);
  assert.equal(summary.groups[0].samples, 5);
  assert.equal(summary.groups[0].avgSeconds, 300);
});

test("units with nothing measured are excluded, not counted as zero seconds", () => {
  const units: ProductivityUnit[] = [
    { key: "Rug 4x6", seconds: 300 },
    { key: "Rug 4x6", seconds: 0 },
    { key: "Rug 4x6", seconds: Number.NaN },
  ];

  const summary = summarizeProductivity(units);

  assert.equal(summary.excludedUnmeasured, 2);
  assert.equal(summary.groups[0].samples, 1);
  assert.equal(summary.groups[0].avgSeconds, 300);
});

test("two different kinds of work are never averaged together", () => {
  const summary = summarizeProductivity([
    { key: "Rug 4x6", seconds: 300 },
    { key: "Rug 4x6", seconds: 360 },
    { key: "Kurti", seconds: 60 },
    { key: "Kurti", seconds: 90 },
  ]);

  assert.equal(summary.groups.length, 2);
  const rug = summary.groups.find((group) => group.key === "rug 4x6");
  const kurti = summary.groups.find((group) => group.key === "kurti");
  assert.equal(rug?.avgSeconds, 330);
  assert.equal(kurti?.avgSeconds, 75);
});

test("a trend needs both weeks at the minimum sample size", () => {
  const sevenDays = (seconds: number[]): ProductivityUnit[] =>
    seconds.map((value) => ({ key: "Rug 4x6", seconds: value }));

  const enough = summarizeProductivity(sevenDays([300, 300, 300, 300, 300]), sevenDays([600, 600, 600, 600, 600]));
  assert.equal(enough.groups[0].trendPct, -50);

  const tooSmall = summarizeProductivity(sevenDays([300, 300, 300, 300, 300]), sevenDays([600, 600]));
  assert.equal(tooSmall.groups[0].trendPct, null, "the previous period is too small to compare");
});

test("the gate's 7-day example: 7 rugs, 2640s total, 377s average", () => {
  // Hand-checked: 300 + 420 + 360 + 480 + 300 + 360 + 420 = 2640 seconds.
  // 2640 / 7 = 377.14…, floored to 377 so the screen never shows a fraction
  // of a second. 2640s = 44m 00s.
  const week = [300, 420, 360, 480, 300, 360, 420].map((seconds) => ({
    key: "Rug 4x6",
    seconds,
  }));

  const summary = summarizeProductivity(week);
  const group = summary.groups[0];

  assert.equal(group.samples, 7);
  assert.equal(group.totalSeconds, 2640);
  assert.equal(group.avgSeconds, 377);
  assert.equal(group.sufficient, true);
  // No previous period was given, so there is nothing to trend against.
  assert.equal(group.trendPct, null);
});

test("keys compare case- and whitespace-insensitively", () => {
  assert.equal(comparisonKey("  Rug   4x6 "), "rug 4x6");
  const summary = summarizeProductivity([
    { key: "Rug 4x6", seconds: 300 },
    { key: " rug  4x6 ", seconds: 300 },
  ]);
  assert.equal(summary.groups.length, 1, "the same work written differently is one group");
  assert.equal(summary.groups[0].samples, 2);
});

test("value bands keep a small bill away from a large one", () => {
  assert.equal(valueBand(400), "under 5k");
  assert.equal(valueBand(10_000), "5k-25k");
  assert.equal(valueBand(75_000), "25k-1L");
  assert.equal(valueBand(250_000), "1L-5L");
  assert.equal(valueBand(600_000), "5L+");
  assert.equal(valueBand(Number.NaN), "under 5k");
});
