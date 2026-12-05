import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EXPECTED_WORK_MINUTES,
  compareToExpected,
  expectedWorkMinutesForPunchIn,
  expectedWorkMinutesFromPunchIn,
  istMinutesOfDay,
} from "./work-hours";

test("an on-time or early punch in still expects the full 8h 15m", () => {
  assert.equal(expectedWorkMinutesFromPunchIn(9 * 60 + 30), EXPECTED_WORK_MINUTES);
  assert.equal(expectedWorkMinutesFromPunchIn(8 * 60), EXPECTED_WORK_MINUTES);
});

test("a late punch in expects only from that time to 6:30 PM, minus lunch & tea", () => {
  // 9:40 -> 6:30 PM is 8h 50m, minus 45m of breaks = 8h 05m.
  assert.equal(expectedWorkMinutesFromPunchIn(9 * 60 + 40), 8 * 60 + 5);
  // 2:00 PM -> 6:30 PM is 4h 30m, minus 45m of breaks = 3h 45m.
  assert.equal(expectedWorkMinutesFromPunchIn(14 * 60), 3 * 60 + 45);
});

test("a punch in after 6:30 PM expects nothing, never a negative target", () => {
  assert.equal(expectedWorkMinutesFromPunchIn(18 * 60 + 45), 0);
});

test("the comparison uses the expected target it is given", () => {
  assert.equal(compareToExpected(8 * 60 + 5, 8 * 60 + 5).verdict, "ahead");
  assert.equal(compareToExpected(2 * 60 + 30, 8 * 60 + 5).deltaMinutes, 2 * 60 + 30 - (8 * 60 + 5));
  assert.equal(compareToExpected(2 * 60 + 30).verdict, "short");
});

test("a day's expected target falls back to the full shift without a punch in", () => {
  assert.equal(expectedWorkMinutesForPunchIn(null), EXPECTED_WORK_MINUTES);
  assert.equal(expectedWorkMinutesForPunchIn(undefined), EXPECTED_WORK_MINUTES);
  assert.equal(expectedWorkMinutesForPunchIn("not a date"), EXPECTED_WORK_MINUTES);
});

test("a day's expected target starts at its own punch in", () => {
  assert.equal(expectedWorkMinutesForPunchIn("2026-12-05T09:40:00+05:30"), 8 * 60 + 5);
  assert.equal(expectedWorkMinutesForPunchIn("2026-12-05T04:10:00Z"), 8 * 60 + 5);
  assert.equal(expectedWorkMinutesForPunchIn("2026-12-05T09:30:00+05:30"), EXPECTED_WORK_MINUTES);
});

test("an IST timestamp reads back as its IST minutes of day", () => {
  assert.equal(istMinutesOfDay("2026-12-05T09:40:00+05:30"), 9 * 60 + 40);
  assert.equal(istMinutesOfDay("2026-12-05T04:10:00Z"), 9 * 60 + 40);
  assert.equal(istMinutesOfDay("not a date"), null);
});
