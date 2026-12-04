import assert from "node:assert/strict";
import test from "node:test";
import { TASK_EDIT_WINDOW_HOURS, canChangeTask, taskWindowEndsMs, taskWindowRemainingMs } from "./edit-window";

const HOUR = 60 * 60 * 1000;
const CREATED = "2026-12-04T10:00:00+05:30";
const CREATED_MS = Date.parse(CREATED);

test("a task stays changeable for exactly 48 hours from its creation", () => {
  assert.equal(taskWindowEndsMs(CREATED), CREATED_MS + TASK_EDIT_WINDOW_HOURS * HOUR);
  assert.equal(canChangeTask(CREATED, CREATED_MS + 47 * HOUR), true);
  assert.equal(canChangeTask(CREATED, CREATED_MS + TASK_EDIT_WINDOW_HOURS * HOUR), true);
  assert.equal(canChangeTask(CREATED, CREATED_MS + TASK_EDIT_WINDOW_HOURS * HOUR + 1), false);
  assert.equal(taskWindowRemainingMs(CREATED, CREATED_MS + TASK_EDIT_WINDOW_HOURS * HOUR + 1), 0);
});

test("a back-dated task counts from that back date, not from today", () => {
  // Back-dated entry: created for 1 Dec, so by 4 Dec the window is long gone.
  const backDated = "2026-12-01T09:00:00+05:30";
  assert.equal(canChangeTask(backDated, Date.parse("2026-12-02T09:00:00+05:30")), true);
  assert.equal(canChangeTask(backDated, Date.parse("2026-12-03T09:00:01+05:30")), false);
});

test("an unreadable creation time is never treated as changeable", () => {
  assert.equal(taskWindowEndsMs(""), null);
  assert.equal(canChangeTask("not-a-date", Date.now()), false);
  assert.equal(canChangeTask("", Date.now()), false);
});
