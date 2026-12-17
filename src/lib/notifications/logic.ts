// Pure notification + reminder rules. No server/database imports so unit tests
// run anywhere. Server code and the desktop contract both follow these rules.

export const NOTIFICATION_TYPES = [
  "new_message",
  "new_task",
  "task_updated",
  "action_required",
  "task_reminder",
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const NOTIFICATION_STATUSES = [
  "created",
  "delivered",
  "displayed",
  "acknowledged",
  "read",
  "completed",
  "failed",
] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

export const NOTIFICATION_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export type NotificationPriority = (typeof NOTIFICATION_PRIORITIES)[number];

/**
 * Monotonic lifecycle order. Delivery is not display, display is not
 * acknowledgement, acknowledgement is not completion, and read is never set
 * just because a notification was delivered.
 */
const STATUS_RANK: Record<NotificationStatus, number> = {
  created: 0,
  delivered: 1,
  displayed: 2,
  acknowledged: 3,
  read: 4,
  completed: 5,
  failed: -1,
};

export type NotificationSettings = {
  desktopEnabled: boolean;
  messageEnabled: boolean;
  taskEnabled: boolean;
  hourlyRemindersEnabled: boolean;
  reminderIntervalMinutes: number;
  quietHoursEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  soundEnabled: boolean;
  previewEnabled: boolean;
  timezone: string;
};

export type NotificationPolicy = {
  mandatoryTaskReminders: boolean;
  minReminderIntervalMinutes: number;
  maxReminderIntervalMinutes: number;
  quietHoursEnforced: boolean;
  desktopNotificationsRequired: boolean;
};

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  desktopEnabled: true,
  messageEnabled: true,
  taskEnabled: true,
  hourlyRemindersEnabled: true,
  reminderIntervalMinutes: 60,
  quietHoursEnabled: false,
  quietHoursStart: "22:00",
  quietHoursEnd: "08:00",
  soundEnabled: true,
  previewEnabled: true,
  timezone: "Asia/Kolkata",
};

export const DEFAULT_NOTIFICATION_POLICY: NotificationPolicy = {
  mandatoryTaskReminders: true,
  minReminderIntervalMinutes: 15,
  maxReminderIntervalMinutes: 240,
  quietHoursEnforced: false,
  // Off by default: the employee's Desktop notifications switch is honored
  // unless an admin explicitly makes desktop popups required.
  desktopNotificationsRequired: false,
};

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function intInRange(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function timeString(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const match = /^(\d{1,2}):(\d{2})/.exec(value.trim());
  if (!match) return fallback;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return fallback;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function normalizeSettings(row: Record<string, unknown> | null | undefined): NotificationSettings {
  if (!row) return { ...DEFAULT_NOTIFICATION_SETTINGS };
  return {
    desktopEnabled: bool(row.desktop_enabled ?? row.desktopEnabled, DEFAULT_NOTIFICATION_SETTINGS.desktopEnabled),
    messageEnabled: bool(row.message_enabled ?? row.messageEnabled, DEFAULT_NOTIFICATION_SETTINGS.messageEnabled),
    taskEnabled: bool(row.task_enabled ?? row.taskEnabled, DEFAULT_NOTIFICATION_SETTINGS.taskEnabled),
    hourlyRemindersEnabled: bool(
      row.hourly_reminders_enabled ?? row.hourlyRemindersEnabled,
      DEFAULT_NOTIFICATION_SETTINGS.hourlyRemindersEnabled
    ),
    reminderIntervalMinutes: intInRange(
      row.reminder_interval_minutes ?? row.reminderIntervalMinutes,
      DEFAULT_NOTIFICATION_SETTINGS.reminderIntervalMinutes,
      5,
      1440
    ),
    quietHoursEnabled: bool(row.quiet_hours_enabled ?? row.quietHoursEnabled, DEFAULT_NOTIFICATION_SETTINGS.quietHoursEnabled),
    quietHoursStart: timeString(row.quiet_hours_start ?? row.quietHoursStart, DEFAULT_NOTIFICATION_SETTINGS.quietHoursStart),
    quietHoursEnd: timeString(row.quiet_hours_end ?? row.quietHoursEnd, DEFAULT_NOTIFICATION_SETTINGS.quietHoursEnd),
    soundEnabled: bool(row.sound_enabled ?? row.soundEnabled, DEFAULT_NOTIFICATION_SETTINGS.soundEnabled),
    previewEnabled: bool(row.preview_enabled ?? row.previewEnabled, DEFAULT_NOTIFICATION_SETTINGS.previewEnabled),
    timezone:
      typeof (row.timezone ?? row.timeZone) === "string" && String(row.timezone ?? row.timeZone).trim()
        ? String(row.timezone ?? row.timeZone).trim().slice(0, 80)
        : DEFAULT_NOTIFICATION_SETTINGS.timezone,
  };
}

export function normalizePolicy(row: Record<string, unknown> | null | undefined): NotificationPolicy {
  if (!row) return { ...DEFAULT_NOTIFICATION_POLICY };
  const min = intInRange(
    row.min_reminder_interval_minutes ?? row.minReminderIntervalMinutes,
    DEFAULT_NOTIFICATION_POLICY.minReminderIntervalMinutes,
    5,
    1440
  );
  const max = intInRange(
    row.max_reminder_interval_minutes ?? row.maxReminderIntervalMinutes,
    DEFAULT_NOTIFICATION_POLICY.maxReminderIntervalMinutes,
    5,
    1440
  );
  return {
    mandatoryTaskReminders: bool(
      row.mandatory_task_reminders ?? row.mandatoryTaskReminders,
      DEFAULT_NOTIFICATION_POLICY.mandatoryTaskReminders
    ),
    minReminderIntervalMinutes: Math.min(min, max),
    maxReminderIntervalMinutes: Math.max(min, max),
    quietHoursEnforced: bool(row.quiet_hours_enforced ?? row.quietHoursEnforced, DEFAULT_NOTIFICATION_POLICY.quietHoursEnforced),
    desktopNotificationsRequired: bool(
      row.desktop_notifications_required ?? row.desktopNotificationsRequired,
      DEFAULT_NOTIFICATION_POLICY.desktopNotificationsRequired
    ),
  };
}

/** Effective reminder interval after applying the organization policy bounds. */
export function effectiveReminderInterval(settings: NotificationSettings, policy: NotificationPolicy): number {
  const bounded = Math.max(
    policy.minReminderIntervalMinutes,
    Math.min(policy.maxReminderIntervalMinutes, settings.reminderIntervalMinutes)
  );
  return Math.max(5, Math.min(1440, Math.round(bounded)));
}

function parseTimeToMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})/.exec(value.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

/** Minutes since local midnight in the given IANA timezone. */
export function minutesOfDayInTimeZone(date: Date, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(date);
    const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
    const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
    return ((hour % 24) * 60 + minute) % 1440;
  } catch {
    return (date.getUTCHours() * 60 + date.getUTCMinutes()) % 1440;
  }
}

export function isWithinQuietHours(now: Date, settings: NotificationSettings): boolean {
  if (!settings.quietHoursEnabled) return false;
  const start = parseTimeToMinutes(settings.quietHoursStart);
  const end = parseTimeToMinutes(settings.quietHoursEnd);
  if (start === null || end === null || start === end) return false;
  const current = minutesOfDayInTimeZone(now, settings.timezone);
  if (start < end) return current >= start && current < end;
  // Overnight window (e.g. 22:00 -> 08:00).
  return current >= start || current < end;
}

/** Whether a notification of this type should be created at all. */
export function shouldCreateNotification(
  type: NotificationType,
  settings: NotificationSettings,
  policy: NotificationPolicy
): boolean {
  if (type === "new_message") return settings.messageEnabled;
  if (type === "task_reminder") {
    return settings.hourlyRemindersEnabled || policy.mandatoryTaskReminders;
  }
  if (type === "new_task" || type === "task_updated") {
    return settings.taskEnabled || policy.mandatoryTaskReminders;
  }
  return true;
}

/** Whether the desktop app should show a popup (server still stores the row). */
export function shouldDeliverToDesktop(settings: NotificationSettings, policy: NotificationPolicy): boolean {
  return settings.desktopEnabled || policy.desktopNotificationsRequired;
}

/** Monotonic state transition check. Failed can be recorded until completed. */
export function canTransitionStatus(from: NotificationStatus, to: NotificationStatus): boolean {
  if (from === to) return false;
  if (to === "failed") return from !== "completed" && from !== "read";
  if (from === "failed") return to === "created" || to === "delivered" || to === "displayed";
  return STATUS_RANK[to] > STATUS_RANK[from];
}

export type ReminderEligibilityInput = {
  taskStatus: string | null | undefined;
  taskDeleted?: boolean;
  lastNotifiedAt: string | Date | null | undefined;
  now: Date;
  settings: NotificationSettings;
  policy: NotificationPolicy;
};

/** True when an incomplete assigned task is due for its next hourly reminder. */
export function isReminderDue(input: ReminderEligibilityInput): boolean {
  const status = (input.taskStatus ?? "").trim();
  if (input.taskDeleted) return false;
  if (status !== "Pending" && status !== "In Progress") return false;
  if (!shouldCreateNotification("task_reminder", input.settings, input.policy)) return false;
  if (isWithinQuietHours(input.now, input.settings)) return false;
  const interval = effectiveReminderInterval(input.settings, input.policy);
  const lastMs = input.lastNotifiedAt ? new Date(input.lastNotifiedAt).getTime() : NaN;
  if (!Number.isFinite(lastMs)) return true;
  return input.now.getTime() - lastMs >= interval * 60_000;
}

export function nextReminderAt(lastNotifiedAt: Date, settings: NotificationSettings, policy: NotificationPolicy): Date {
  const interval = effectiveReminderInterval(settings, policy);
  return new Date(lastNotifiedAt.getTime() + interval * 60_000);
}

/** Stable reminder slot key: one reminder per task per interval window. */
export function reminderSlotKey(taskId: string, now: Date, intervalMinutes: number): string {
  const slot = Math.floor(now.getTime() / 1000 / (Math.max(5, intervalMinutes) * 60));
  return `task_reminder:${taskId}:${slot}`;
}

export function taskAssignedKey(taskId: string): string {
  return `task_assigned:${taskId}`;
}

export function taskUpdatedKey(taskId: string, changedFields: string[], at: Date): string {
  const fields = [...changedFields].sort().join(",");
  return `task_updated:${taskId}:${fields}:${at.getTime()}`;
}

export function messageNotificationKey(messageId: string, recipientEmployeeId: string): string {
  return `message:${messageId}:${recipientEmployeeId}`;
}

export function truncatePreview(text: string | null | undefined, max = 160): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export type NotificationContentInput = {
  type: NotificationType;
  senderName?: string | null;
  senderEmployeeId?: string | null;
  taskId?: string | null;
  taskDescription?: string | null;
  taskPriority?: string | null;
  deadline?: string | null;
  website?: string | null;
  changedFields?: string[];
  messageId?: string | null;
  messagePreview?: string | null;
  hasAttachment?: boolean;
  conversationId?: string | null;
  conversationName?: string | null;
  reminderCount?: number;
};

export type NotificationContent = {
  title: string;
  body: string;
  linkUrl: string;
  priority: NotificationPriority;
};

function normalizePriority(value: string | null | undefined): NotificationPriority {
  const p = (value ?? "").toLowerCase();
  if (p === "urgent" || p === "high" || p === "low") return p;
  return "normal";
}

export function buildNotificationContent(input: NotificationContentInput): NotificationContent {
  const sender = (input.senderName ?? "Someone").trim() || "Someone";
  const taskLink = input.taskId ? `/dashboard/attendance?task=${encodeURIComponent(input.taskId)}` : "/dashboard/attendance";
  switch (input.type) {
    case "new_task": {
      const parts = [`Assigned by: ${sender}`];
      if (input.taskPriority) parts.push(`Priority: ${input.taskPriority}`);
      if (input.deadline) parts.push(`Deadline: ${input.deadline}`);
      if (input.website) parts.push(`Website: ${input.website}`);
      return {
        title: "NEW TASK ASSIGNED",
        body: `${truncatePreview(input.taskDescription, 180)}\n${parts.join(" · ")}`,
        linkUrl: taskLink,
        priority: normalizePriority(input.taskPriority),
      };
    }
    case "task_updated": {
      const fields = (input.changedFields ?? []).filter(Boolean);
      const change = fields.length > 0 ? `Change: ${fields.join(", ")} updated` : "Task details updated";
      return {
        title: "TASK UPDATED",
        body: `${truncatePreview(input.taskDescription, 160)}\nUpdated by: ${sender} · ${change}`,
        linkUrl: taskLink,
        priority: normalizePriority(input.taskPriority),
      };
    }
    case "task_reminder": {
      const count = Math.max(0, input.reminderCount ?? 0);
      const parts = [`Assigned by: ${sender}`];
      if (input.deadline) parts.push(`Deadline: ${input.deadline}`);
      parts.push(count > 0 ? `Reminder #${count + 1}` : "Pending reminder");
      return {
        title: "TASK PENDING REMINDER",
        body: `${truncatePreview(input.taskDescription, 180)}\n${parts.join(" · ")}`,
        linkUrl: taskLink,
        priority: normalizePriority(input.taskPriority),
      };
    }
    case "new_message": {
      const preview = input.messagePreview
        ? truncatePreview(input.messagePreview, 160)
        : input.hasAttachment
          ? "📎 Attachment"
          : "New message";
      const from = input.conversationName ? `${sender} in ${input.conversationName}` : sender;
      const link = input.conversationId
        ? "/dashboard/messages"
        : input.senderEmployeeId
          ? `/dashboard/messages?with=${encodeURIComponent(input.senderEmployeeId)}`
          : "/dashboard/messages";
      return {
        title: "NEW MESSAGE",
        body: `From: ${from}\n${preview}`,
        linkUrl: link,
        priority: "normal",
      };
    }
    case "action_required":
    default:
      return {
        title: "ACTION REQUIRED",
        body: truncatePreview(input.taskDescription || "You have a new action in OMS.", 180),
        linkUrl: taskLink,
        priority: "high",
      };
  }
}

/** Notifications that should still pop up on the desktop (not read/completed). */
export function isPopupEligibleStatus(status: NotificationStatus): boolean {
  return status === "created" || status === "delivered" || status === "displayed";
}

/**
 * Reconnect safety: never flood the employee with stale popups. Only recent
 * actionable notifications are returned, newest first, capped.
 */
export function selectActionableForReconnect<T extends { createdAt: string; status: NotificationStatus }>(
  items: T[],
  now: Date,
  max = 5,
  maxAgeHours = 24
): T[] {
  const cutoff = now.getTime() - maxAgeHours * 60 * 60 * 1000;
  return items
    .filter((n) => isPopupEligibleStatus(n.status))
    .filter((n) => {
      const t = new Date(n.createdAt).getTime();
      return Number.isFinite(t) && t >= cutoff;
    })
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, Math.max(0, max));
}

export function formatReminderInterval(minutes: number): string {
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  if (minutes % 60 === 0) {
    const h = minutes / 60;
    return `${h} hour${h === 1 ? "" : "s"}`;
  }
  return `${minutes} minutes`;
}
