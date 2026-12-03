import assert from "node:assert/strict";
import test from "node:test";
import { workedSeconds, liveWorkedSeconds, formatDuration } from "./timer";

// Phase 5 (2026-12-02g) — "worked time" is the session total minus the breaks
// taken inside it. These tests pin the two rules a report must never break:
// worked time can never go negative (a bad row must not print "-3m"), and an
// open break keeps subtracting live so the number on screen is the same one the
// database will store when the break ends.

test("no breaks → worked time is the session total", () => {
  assert.equal(workedSeconds(600, 0), 600);
});

test("breaks are subtracted from the session total", () => {
  assert.equal(workedSeconds(3600, 900), 2700);
});

test("worked time never goes negative", () => {
  assert.equal(workedSeconds(120, 300), 0);
  assert.equal(workedSeconds(0, 0), 0);
});

test("negative or fractional inputs are floored, never trusted", () => {
  assert.equal(workedSeconds(-5, -10), 0);
  assert.equal(workedSeconds(100.9, 20.2), 80);
});

test("an open break keeps subtracting live", () => {
  // 30 min worked, 5 min of it on a break, break still running for 2 more min.
  assert.equal(liveWorkedSeconds({ totalSeconds: 1800, breakSeconds: 300, breakStartedAt: null }, 0), 1500);
  const startedAt = new Date(1_700_000_000_000).toISOString();
  const out = liveWorkedSeconds({ totalSeconds: 1800, breakSeconds: 300, breakStartedAt: startedAt }, 1_700_000_000_000 + 120_000);
  assert.equal(out, 1380);
});

test("a break that outlasts the session still reads 0, not a negative", () => {
  const startedAt = new Date(1_700_000_000_000).toISOString();
  assert.equal(liveWorkedSeconds({ totalSeconds: 60, breakSeconds: 0, breakStartedAt: startedAt }, 1_700_000_000_000 + 600_000), 0);
});

test("formatDuration stays the display format for worked time", () => {
  assert.equal(formatDuration(workedSeconds(3600, 900)), "45m 00s");
  assert.equal(formatDuration(workedSeconds(120, 300)), "0s");
});
