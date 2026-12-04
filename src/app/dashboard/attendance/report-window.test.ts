import assert from "node:assert/strict";
import test from "node:test";
import { REPORT_EDIT_WINDOW_HOURS, canCorrectSubmittedReport, reportEditDeadlineMs } from "./report-window";

// 2026-12-04d — the submitted-report correction window (48 hours from
// submitted_at, the same instant the database functions measure).

const HOUR = 60 * 60 * 1000;
const submittedAt = "2026-12-04T08:00:00.000Z";
const submitted = Date.parse(submittedAt);

test("the window is 48 hours from the moment the report was submitted", () => {
  assert.equal(REPORT_EDIT_WINDOW_HOURS, 48);
  assert.equal(reportEditDeadlineMs(submittedAt), submitted + 48 * HOUR);
});

test("inside the window is correctable, at the deadline too", () => {
  assert.equal(canCorrectSubmittedReport(submittedAt, submitted), true);
  assert.equal(canCorrectSubmittedReport(submittedAt, submitted + 47 * HOUR), true);
  assert.equal(canCorrectSubmittedReport(submittedAt, submitted + 48 * HOUR), true);
});

test("past the window is not, and neither is a malformed value", () => {
  assert.equal(canCorrectSubmittedReport(submittedAt, submitted + 48 * HOUR + 1), false);
  assert.equal(canCorrectSubmittedReport("not-a-date", submitted), false);
  assert.equal(canCorrectSubmittedReport(null, submitted), false);
  assert.equal(reportEditDeadlineMs("not-a-date"), null);
});
