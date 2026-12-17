import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_NOTIFICATION_POLICY,
  DEFAULT_NOTIFICATION_SETTINGS,
  buildNotificationContent,
  canTransitionStatus,
  effectiveReminderInterval,
  formatReminderInterval,
  isReminderDue,
  isWithinQuietHours,
  messageNotificationKey,
  normalizePolicy,
  normalizeSettings,
  reminderSlotKey,
  selectActionableForReconnect,
  shouldCreateNotification,
  shouldDeliverToDesktop,
  taskAssignedKey,
  taskUpdatedKey,
  truncatePreview,
  type NotificationSettings,
} from "./logic";

const settings = (overrides: Partial<NotificationSettings> = {}): NotificationSettings => ({
  ...DEFAULT_NOTIFICATION_SETTINGS,
  ...overrides,
});

test("quiet hours handle daytime and overnight windows in the employee timezone", () => {
  // 23:30 IST = 18:00 UTC
  const lateIst = new Date("2026-12-17T18:00:00Z");
  const s = settings({ quietHoursEnabled: true, quietHoursStart: "22:00", quietHoursEnd: "08:00", timezone: "Asia/Kolkata" });
  assert.equal(isWithinQuietHours(lateIst, s), true);
  // 10:00 IST = 04:30 UTC
  const morningIst = new Date("2026-12-17T04:30:00Z");
  assert.equal(isWithinQuietHours(morningIst, s), false);
  // Daytime window 13:00-14:00 IST
  const daytime = settings({ quietHoursEnabled: true, quietHoursStart: "13:00", quietHoursEnd: "14:00" });
  assert.equal(isWithinQuietHours(new Date("2026-12-17T08:00:00Z"), daytime), true); // 13:30 IST
  assert.equal(isWithinQuietHours(new Date("2026-12-17T09:00:00Z"), daytime), false); // 14:30 IST
  assert.equal(isWithinQuietHours(lateIst, settings({ quietHoursEnabled: false })), false);
});

test("reminder is due only for open tasks after the effective interval and outside quiet hours", () => {
  const now = new Date("2026-12-17T10:00:00Z");
  const base = {
    taskStatus: "Pending",
    lastNotifiedAt: new Date("2026-12-17T08:59:00Z"),
    now,
    settings: settings(),
    policy: DEFAULT_NOTIFICATION_POLICY,
  };
  assert.equal(isReminderDue(base), true); // 61 minutes
  assert.equal(isReminderDue({ ...base, lastNotifiedAt: new Date("2026-12-17T09:01:00Z") }), false); // 59 minutes
  assert.equal(isReminderDue({ ...base, taskStatus: "Done" }), false);
  assert.equal(isReminderDue({ ...base, taskStatus: "Cancelled" }), false);
  assert.equal(isReminderDue({ ...base, taskDeleted: true }), false);
  assert.equal(isReminderDue({ ...base, lastNotifiedAt: null }), true);
  assert.equal(
    isReminderDue({ ...base, settings: settings({ quietHoursEnabled: true, quietHoursStart: "15:00", quietHoursEnd: "16:00" }) }),
    false
  ); // 15:30 IST
});

test("reminder interval respects employee setting and admin policy bounds", () => {
  const policy = { ...DEFAULT_NOTIFICATION_POLICY, minReminderIntervalMinutes: 30, maxReminderIntervalMinutes: 120 };
  assert.equal(effectiveReminderInterval(settings({ reminderIntervalMinutes: 60 }), policy), 60);
  assert.equal(effectiveReminderInterval(settings({ reminderIntervalMinutes: 10 }), policy), 30);
  assert.equal(effectiveReminderInterval(settings({ reminderIntervalMinutes: 300 }), policy), 120);
  assert.equal(formatReminderInterval(60), "1 hour");
  assert.equal(formatReminderInterval(90), "90 minutes");
});

test("mandatory policy overrides employee reminder off; message setting gates messages", () => {
  const off = settings({ hourlyRemindersEnabled: false, taskEnabled: false, messageEnabled: false });
  assert.equal(shouldCreateNotification("task_reminder", off, DEFAULT_NOTIFICATION_POLICY), true);
  assert.equal(
    shouldCreateNotification("task_reminder", off, { ...DEFAULT_NOTIFICATION_POLICY, mandatoryTaskReminders: false }),
    false
  );
  assert.equal(shouldCreateNotification("new_message", off, DEFAULT_NOTIFICATION_POLICY), false);
  assert.equal(shouldCreateNotification("new_task", off, DEFAULT_NOTIFICATION_POLICY), true);
  // Employee OFF suppresses desktop popups unless the admin requires them.
  assert.equal(shouldDeliverToDesktop(settings({ desktopEnabled: false }), DEFAULT_NOTIFICATION_POLICY), false);
  assert.equal(
    shouldDeliverToDesktop(settings({ desktopEnabled: false }), { ...DEFAULT_NOTIFICATION_POLICY, desktopNotificationsRequired: true }),
    true
  );
});

test("status transitions are monotonic and never mark delivered as read or ack as completed", () => {
  assert.equal(canTransitionStatus("created", "delivered"), true);
  assert.equal(canTransitionStatus("delivered", "displayed"), true);
  assert.equal(canTransitionStatus("displayed", "acknowledged"), true);
  assert.equal(canTransitionStatus("acknowledged", "read"), true);
  assert.equal(canTransitionStatus("read", "completed"), true);
  assert.equal(canTransitionStatus("delivered", "read"), true);
  assert.equal(canTransitionStatus("read", "delivered"), false);
  assert.equal(canTransitionStatus("acknowledged", "completed"), true);
  assert.equal(canTransitionStatus("completed", "acknowledged"), false);
  assert.equal(canTransitionStatus("created", "created"), false);
  assert.equal(canTransitionStatus("delivered", "failed"), true);
  assert.equal(canTransitionStatus("completed", "failed"), false);
});

test("notification content matches the required popup formats and links", () => {
  const task = buildNotificationContent({
    type: "new_task",
    senderName: "Manager",
    taskId: "t1",
    taskDescription: "Etsy Listing Update",
    taskPriority: "High",
    deadline: "2026-12-17",
    website: "Etsy",
  });
  assert.equal(task.title, "NEW TASK ASSIGNED");
  assert.match(task.body, /Assigned by: Manager/);
  assert.match(task.body, /Priority: High/);
  assert.equal(task.linkUrl, "/dashboard/attendance?task=t1");
  assert.equal(task.priority, "high");

  const msg = buildNotificationContent({
    type: "new_message",
    senderName: "Rahul",
    senderEmployeeId: "e2",
    messageId: "m1",
    messagePreview: "Please check today's pending shipment.",
  });
  assert.equal(msg.title, "NEW MESSAGE");
  assert.match(msg.body, /From: Rahul/);
  assert.match(msg.body, /pending shipment/);
  assert.equal(msg.linkUrl, "/dashboard/messages?with=e2");

  const group = buildNotificationContent({
    type: "new_message",
    senderName: "Rahul",
    conversationId: "c1",
    conversationName: "Ops",
    hasAttachment: true,
  });
  assert.match(group.body, /Rahul in Ops/);
  assert.match(group.body, /Attachment/);
  assert.equal(group.linkUrl, "/dashboard/messages");

  const updated = buildNotificationContent({
    type: "task_updated",
    senderName: "Manager",
    taskId: "t2",
    taskDescription: "Amazon Listing Update",
    changedFields: ["deadline"],
  });
  assert.equal(updated.title, "TASK UPDATED");
  assert.match(updated.body, /deadline updated/);

  const reminder = buildNotificationContent({
    type: "task_reminder",
    senderName: "Manager",
    taskId: "t1",
    taskDescription: "Etsy Listing Update",
    reminderCount: 2,
  });
  assert.equal(reminder.title, "TASK PENDING REMINDER");
  assert.match(reminder.body, /Reminder #3/);
});

test("idempotency keys are stable per task/message/reminder slot", () => {
  assert.equal(taskAssignedKey("t1"), "task_assigned:t1");
  assert.equal(messageNotificationKey("m1", "e1"), "message:m1:e1");
  const at = new Date("2026-12-17T10:00:00Z");
  assert.equal(reminderSlotKey("t1", at, 60), reminderSlotKey("t1", new Date("2026-12-17T10:59:00Z"), 60));
  assert.notEqual(reminderSlotKey("t1", at, 60), reminderSlotKey("t1", new Date("2026-12-17T11:00:00Z"), 60));
  assert.equal(taskUpdatedKey("t1", ["deadline", "priority"], at), taskUpdatedKey("t1", ["priority", "deadline"], at));
});

test("reconnect selection avoids stale floods and excludes read/completed notifications", () => {
  const now = new Date("2026-12-17T12:00:00Z");
  const items = [
    { id: "old", createdAt: "2026-12-15T10:00:00Z", status: "created" as const },
    { id: "read", createdAt: "2026-12-17T11:00:00Z", status: "read" as const },
    { id: "done", createdAt: "2026-12-17T11:00:00Z", status: "completed" as const },
    { id: "a", createdAt: "2026-12-17T11:50:00Z", status: "created" as const },
    { id: "b", createdAt: "2026-12-17T11:40:00Z", status: "delivered" as const },
    { id: "c", createdAt: "2026-12-17T11:30:00Z", status: "displayed" as const },
    { id: "d", createdAt: "2026-12-17T11:20:00Z", status: "created" as const },
  ];
  const picked = selectActionableForReconnect(items, now, 3);
  assert.deepEqual(picked.map((i) => i.id), ["a", "b", "c"]);
});

test("settings and policy normalization clamps bad values", () => {
  const s = normalizeSettings({
    reminder_interval_minutes: 99999,
    quiet_hours_start: "25:99",
    timezone: "",
    desktop_enabled: "yes",
  });
  assert.equal(s.reminderIntervalMinutes, 1440);
  assert.equal(s.quietHoursStart, "22:00");
  assert.equal(s.timezone, "Asia/Kolkata");
  assert.equal(s.desktopEnabled, true);
  const p = normalizePolicy({ min_reminder_interval_minutes: 300, max_reminder_interval_minutes: 60 });
  assert.equal(p.minReminderIntervalMinutes, 60);
  assert.equal(p.maxReminderIntervalMinutes, 300);
  assert.equal(truncatePreview("  hello   world  ", 6), "hello…");
});
