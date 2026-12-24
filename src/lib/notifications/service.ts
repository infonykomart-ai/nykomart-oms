// Server-side notification service. All reads/writes use the unchecked
// service-role client AFTER the caller is authenticated (OMS session or
// device credential) and every query is scoped to the resolved employee /
// company. Every function tolerates the notification migration not being run
// yet: it returns an empty/neutral result instead of breaking existing flows.
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import {
  DEFAULT_NOTIFICATION_POLICY,
  DEFAULT_NOTIFICATION_SETTINGS,
  buildNotificationContent,
  canTransitionStatus,
  isPopupEligibleStatus,
  messageNotificationKey,
  normalizePolicy,
  normalizeSettings,
  selectActionableForReconnect,
  shouldCreateNotification,
  taskAssignedKey,
  taskUpdatedKey,
  type NotificationContentInput,
  type NotificationPolicy,
  type NotificationPriority,
  type NotificationSettings,
  type NotificationStatus,
  type NotificationType,
} from "./logic";

type UntypedClient = ReturnType<typeof createServiceRoleClientUnchecked>;

export type EmployeeNotification = {
  id: string;
  companyId: string | null;
  employeeId: string;
  senderEmployeeId: string | null;
  senderName: string | null;
  taskId: string | null;
  messageId: string | null;
  conversationId: string | null;
  notificationType: NotificationType;
  title: string;
  body: string;
  linkUrl: string | null;
  priority: NotificationPriority;
  status: NotificationStatus;
  createdAt: string;
  deliveredAt: string | null;
  displayedAt: string | null;
  acknowledgedAt: string | null;
  readAt: string | null;
  completedAt: string | null;
  reminderCount: number;
  nextReminderAt: string | null;
  metadata: Record<string, unknown>;
};

export type NotificationCenterData = {
  notifications: EmployeeNotification[];
  counts: {
    unread: number;
    unreadMessages: number;
    newTasks: number;
    pendingReminders: number;
    taskUpdates: number;
  };
};

type NotificationRow = {
  id: string;
  company_id: string | null;
  employee_id: string;
  sender_employee_id: string | null;
  task_id: string | null;
  message_id: string | null;
  conversation_id: string | null;
  notification_type: string;
  title: string;
  body: string | null;
  link_url: string | null;
  priority: string | null;
  status: string;
  created_at: string;
  delivered_at: string | null;
  displayed_at: string | null;
  acknowledged_at: string | null;
  read_at: string | null;
  completed_at: string | null;
  reminder_count: number | null;
  next_reminder_at: string | null;
  metadata: Record<string, unknown> | null;
};

const NOTIFICATION_COLUMNS =
  "id, company_id, employee_id, sender_employee_id, task_id, message_id, conversation_id, notification_type, title, body, link_url, priority, status, created_at, delivered_at, displayed_at, acknowledged_at, read_at, completed_at, reminder_count, next_reminder_at, metadata";

function mapRow(row: NotificationRow, senderName?: string | null): EmployeeNotification {
  return {
    id: row.id,
    companyId: row.company_id,
    employeeId: row.employee_id,
    senderEmployeeId: row.sender_employee_id,
    senderName: senderName ?? null,
    taskId: row.task_id,
    messageId: row.message_id,
    conversationId: row.conversation_id,
    notificationType: row.notification_type as NotificationType,
    title: row.title,
    body: row.body ?? "",
    linkUrl: row.link_url,
    priority: (row.priority as NotificationPriority) ?? "normal",
    status: row.status as NotificationStatus,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
    displayedAt: row.displayed_at,
    acknowledgedAt: row.acknowledged_at,
    readAt: row.read_at,
    completedAt: row.completed_at,
    reminderCount: row.reminder_count ?? 0,
    nextReminderAt: row.next_reminder_at,
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
  };
}

function isMissingTableError(error: { code?: string | null; message?: string | null } | null | undefined): boolean {
  if (!error) return false;
  const code = error.code ?? "";
  if (["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205"].includes(code)) return true;
  const msg = (error.message ?? "").toLowerCase();
  return msg.includes("schema cache") || msg.includes("does not exist") || msg.includes("could not find");
}

export async function getNotificationSettings(employeeId: string): Promise<NotificationSettings> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { data, error } = await supabase
      .from("notification_settings")
      .select(
        "employee_id, desktop_enabled, message_enabled, task_enabled, hourly_reminders_enabled, reminder_interval_minutes, quiet_hours_enabled, quiet_hours_start, quiet_hours_end, sound_enabled, preview_enabled, timezone"
      )
      .eq("employee_id", employeeId)
      .maybeSingle();
    if (error || !data) return { ...DEFAULT_NOTIFICATION_SETTINGS };
    return normalizeSettings(data as Record<string, unknown>);
  } catch {
    return { ...DEFAULT_NOTIFICATION_SETTINGS };
  }
}

export async function getNotificationPolicy(companyId: string): Promise<NotificationPolicy> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { data, error } = await supabase
      .from("notification_policies")
      .select(
        "company_id, mandatory_task_reminders, min_reminder_interval_minutes, max_reminder_interval_minutes, quiet_hours_enforced, desktop_notifications_required"
      )
      .eq("company_id", companyId)
      .maybeSingle();
    if (error || !data) return { ...DEFAULT_NOTIFICATION_POLICY };
    return normalizePolicy(data as Record<string, unknown>);
  } catch {
    return { ...DEFAULT_NOTIFICATION_POLICY };
  }
}

export async function saveNotificationSettings(
  employeeId: string,
  patch: Partial<NotificationSettings>
): Promise<{ ok: boolean; settings: NotificationSettings; error?: string }> {
  try {
    const current = await getNotificationSettings(employeeId);
    const merged = normalizeSettings({ ...current, ...patch });
    const supabase = createServiceRoleClientUnchecked();
    const { error } = await supabase.from("notification_settings").upsert(
      {
        employee_id: employeeId,
        desktop_enabled: merged.desktopEnabled,
        message_enabled: merged.messageEnabled,
        task_enabled: merged.taskEnabled,
        hourly_reminders_enabled: merged.hourlyRemindersEnabled,
        reminder_interval_minutes: merged.reminderIntervalMinutes,
        quiet_hours_enabled: merged.quietHoursEnabled,
        quiet_hours_start: merged.quietHoursStart,
        quiet_hours_end: merged.quietHoursEnd,
        sound_enabled: merged.soundEnabled,
        preview_enabled: merged.previewEnabled,
        timezone: merged.timezone,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "employee_id" }
    );
    if (error) return { ok: false, settings: current, error: error.message };
    return { ok: true, settings: merged };
  } catch (error) {
    return {
      ok: false,
      settings: { ...DEFAULT_NOTIFICATION_SETTINGS },
      error: error instanceof Error ? error.message : "Could not save notification settings.",
    };
  }
}

export async function saveNotificationPolicy(
  companyId: string,
  patch: Partial<NotificationPolicy>
): Promise<{ ok: boolean; policy: NotificationPolicy; error?: string }> {
  try {
    const current = await getNotificationPolicy(companyId);
    const merged = normalizePolicy({ ...current, ...patch });
    const supabase = createServiceRoleClientUnchecked();
    const { error } = await supabase.from("notification_policies").upsert(
      {
        company_id: companyId,
        mandatory_task_reminders: merged.mandatoryTaskReminders,
        min_reminder_interval_minutes: merged.minReminderIntervalMinutes,
        max_reminder_interval_minutes: merged.maxReminderIntervalMinutes,
        quiet_hours_enforced: merged.quietHoursEnforced,
        desktop_notifications_required: merged.desktopNotificationsRequired,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "company_id" }
    );
    if (error) return { ok: false, policy: current, error: error.message };
    return { ok: true, policy: merged };
  } catch (error) {
    return {
      ok: false,
      policy: { ...DEFAULT_NOTIFICATION_POLICY },
      error: error instanceof Error ? error.message : "Could not save notification policy.",
    };
  }
}

export type CreateNotificationInput = {
  companyId: string | null;
  employeeId: string;
  senderEmployeeId?: string | null;
  taskId?: string | null;
  messageId?: string | null;
  conversationId?: string | null;
  type: NotificationType;
  content: NotificationContentInput;
  idempotencyKey: string;
  metadata?: Record<string, unknown>;
  reminderCount?: number;
  nextReminderAt?: string | null;
};

/** Creates one stored notification. Idempotent by idempotency_key. */
export async function createNotification(
  input: CreateNotificationInput
): Promise<{ ok: boolean; id: string | null; skipped?: boolean }> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const [settings, policy] = await Promise.all([
      getNotificationSettings(input.employeeId),
      input.companyId ? getNotificationPolicy(input.companyId) : Promise.resolve({ ...DEFAULT_NOTIFICATION_POLICY }),
    ]);
    if (!shouldCreateNotification(input.type, settings, policy)) {
      return { ok: true, id: null, skipped: true };
    }
    const content = buildNotificationContent({ ...input.content, type: input.type });
    const { data, error } = await supabase
      .from("employee_notifications")
      .upsert(
        {
          company_id: input.companyId,
          employee_id: input.employeeId,
          sender_employee_id: input.senderEmployeeId ?? null,
          task_id: input.taskId ?? null,
          message_id: input.messageId ?? null,
          conversation_id: input.conversationId ?? null,
          notification_type: input.type,
          title: content.title,
          body: content.body,
          link_url: content.linkUrl,
          priority: content.priority,
          status: "created",
          idempotency_key: input.idempotencyKey,
          reminder_count: input.reminderCount ?? 0,
          next_reminder_at: input.nextReminderAt ?? null,
          metadata: input.metadata ?? {},
        },
        { onConflict: "idempotency_key", ignoreDuplicates: true }
      )
      .select("id")
      .maybeSingle();
    if (error) {
      if (!isMissingTableError(error)) console.error("[notifications] create failed", error.message);
      return { ok: false, id: null };
    }
    return { ok: true, id: data?.id ?? null };
  } catch (error) {
    console.error("[notifications] create threw", error);
    return { ok: false, id: null };
  }
}

export async function createTaskAssignedNotification(params: {
  companyId: string;
  employeeId: string;
  senderEmployeeId: string;
  senderName: string;
  taskId: string;
  description: string;
  priority: string;
  deadline: string | null;
  website: string | null;
  category: string | null;
}): Promise<void> {
  await createNotification({
    companyId: params.companyId,
    employeeId: params.employeeId,
    senderEmployeeId: params.senderEmployeeId,
    taskId: params.taskId,
    type: "new_task",
    idempotencyKey: taskAssignedKey(params.taskId),
    content: {
      type: "new_task",
      senderName: params.senderName,
      taskId: params.taskId,
      taskDescription: params.description,
      taskPriority: params.priority,
      deadline: params.deadline,
      website: params.website,
    },
    metadata: { category: params.category, deadline: params.deadline, website: params.website },
  });
}

export async function createTaskUpdatedNotification(params: {
  companyId: string;
  employeeId: string;
  senderEmployeeId: string;
  senderName: string;
  taskId: string;
  description: string;
  priority: string;
  deadline: string | null;
  changedFields: string[];
}): Promise<void> {
  if (params.employeeId === params.senderEmployeeId) return;
  await createNotification({
    companyId: params.companyId,
    employeeId: params.employeeId,
    senderEmployeeId: params.senderEmployeeId,
    taskId: params.taskId,
    type: "task_updated",
    idempotencyKey: taskUpdatedKey(params.taskId, params.changedFields, new Date()),
    content: {
      type: "task_updated",
      senderName: params.senderName,
      taskId: params.taskId,
      taskDescription: params.description,
      taskPriority: params.priority,
      deadline: params.deadline,
      changedFields: params.changedFields,
    },
    metadata: { changedFields: params.changedFields, deadline: params.deadline },
  });
}

export async function createMessageNotification(params: {
  companyId: string | null;
  employeeId: string;
  senderEmployeeId: string;
  senderName: string;
  messageId: string;
  body: string | null;
  hasAttachment: boolean;
  conversationId?: string | null;
  conversationName?: string | null;
}): Promise<void> {
  if (params.employeeId === params.senderEmployeeId) return;
  await createNotification({
    companyId: params.companyId,
    employeeId: params.employeeId,
    senderEmployeeId: params.senderEmployeeId,
    messageId: params.messageId,
    conversationId: params.conversationId ?? null,
    type: "new_message",
    idempotencyKey: messageNotificationKey(params.messageId, params.employeeId),
    content: {
      type: "new_message",
      senderName: params.senderName,
      senderEmployeeId: params.senderEmployeeId,
      messageId: params.messageId,
      messagePreview: params.body,
      hasAttachment: params.hasAttachment,
      conversationId: params.conversationId ?? null,
      conversationName: params.conversationName ?? null,
    },
  });
}

/** Stops future reminders for a task (completed / cancelled / deleted). */
export async function stopTaskReminders(taskId: string): Promise<void> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const now = new Date().toISOString();
    await supabase
      .from("employee_notifications")
      .update({ completed_at: now, next_reminder_at: null })
      .eq("task_id", taskId)
      .in("notification_type", ["new_task", "task_reminder", "task_updated"])
      .is("deleted_at", null);
    await supabase
      .from("employee_notifications")
      .update({ status: "completed", completed_at: now, next_reminder_at: null })
      .eq("task_id", taskId)
      .in("notification_type", ["new_task", "task_reminder", "task_updated"])
      .not("status", "in", "(read,completed)")
      .is("deleted_at", null);
  } catch {
    // Never block the task action.
  }
}

export async function markNotificationRead(notificationId: string, employeeId: string): Promise<boolean> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const now = new Date().toISOString();
    const { data } = await supabase
      .from("employee_notifications")
      .select("id, status")
      .eq("id", notificationId)
      .eq("employee_id", employeeId)
      .is("deleted_at", null)
      .maybeSingle();
    if (!data) return false;
    if (data.status === "completed" || data.status === "failed") {
      await supabase
        .from("employee_notifications")
        .update({ read_at: now })
        .eq("id", notificationId)
        .eq("employee_id", employeeId);
    } else {
      await supabase
        .from("employee_notifications")
        .update({ status: "read", read_at: now })
        .eq("id", notificationId)
        .eq("employee_id", employeeId);
    }
    await supabase
      .from("notification_deliveries")
      .update({ status: "read", read_at: now, updated_at: now })
      .eq("notification_id", notificationId);
    return true;
  } catch {
    return false;
  }
}

export async function markAllNotificationsRead(employeeId: string): Promise<boolean> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const now = new Date().toISOString();
    await supabase
      .from("employee_notifications")
      .update({ read_at: now })
      .eq("employee_id", employeeId)
      .is("read_at", null)
      .is("deleted_at", null);
    await supabase
      .from("employee_notifications")
      .update({ status: "read" })
      .eq("employee_id", employeeId)
      .in("status", ["created", "delivered", "displayed", "acknowledged"])
      .is("deleted_at", null);
    return true;
  } catch {
    return false;
  }
}

/**
 * 2026-12-23 — "notification clear karne ka option nahi aata". Soft-deletes
 * every notification of this employee (deleted_at is the same column every
 * notification read already filters on), so the bell and the notifications
 * page empty out. Old notification rows are only hidden, never hard-deleted.
 */
export async function clearAllNotifications(employeeId: string): Promise<boolean> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const now = new Date().toISOString();
    const { error } = await supabase
      .from("employee_notifications")
      .update({ deleted_at: now, status: "completed", completed_at: now })
      .eq("employee_id", employeeId)
      .is("deleted_at", null);
    return !error;
  } catch {
    return false;
  }
}

/**
 * 2026-12-23 — when a message is unsent/deleted, its notification must go too.
 * Before this, deleting a message from chat left the "new message" bell entry
 * (with the deleted text and unread badge) showing forever.
 */
export async function removeMessageNotifications(messageId: string): Promise<void> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const now = new Date().toISOString();
    await supabase
      .from("employee_notifications")
      .update({ deleted_at: now, status: "completed", completed_at: now })
      .eq("message_id", messageId)
      .eq("notification_type", "new_message")
      .is("deleted_at", null);
  } catch {
    // Never block deleting the message itself.
  }
}

export async function acknowledgeNotification(
  notificationId: string,
  employeeId: string,
  deviceId?: string | null
): Promise<boolean> {
  return recordNotificationDelivery({
    notificationId,
    employeeId,
    deviceId: deviceId ?? null,
    action: "acknowledged",
  });
}

export async function markMessageNotificationsRead(
  employeeId: string,
  filter: { senderEmployeeId?: string; conversationId?: string }
): Promise<void> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const now = new Date().toISOString();
    let query = supabase
      .from("employee_notifications")
      .update({ read_at: now })
      .eq("employee_id", employeeId)
      .eq("notification_type", "new_message")
      .is("read_at", null)
      .is("deleted_at", null);
    if (filter.senderEmployeeId) query = query.eq("sender_employee_id", filter.senderEmployeeId);
    if (filter.conversationId) query = query.eq("conversation_id", filter.conversationId);
    await query;
    let statusQuery = supabase
      .from("employee_notifications")
      .update({ status: "read" })
      .eq("employee_id", employeeId)
      .eq("notification_type", "new_message")
      .in("status", ["created", "delivered", "displayed", "acknowledged"])
      .is("deleted_at", null);
    if (filter.senderEmployeeId) statusQuery = statusQuery.eq("sender_employee_id", filter.senderEmployeeId);
    if (filter.conversationId) statusQuery = statusQuery.eq("conversation_id", filter.conversationId);
    await statusQuery;
  } catch {
    // Never block marking a conversation read.
  }
}

export async function recordNotificationDelivery(params: {
  notificationId: string;
  employeeId: string;
  deviceId: string | null;
  action: "delivered" | "displayed" | "acknowledged" | "read" | "failed";
  errorMessage?: string | null;
}): Promise<boolean> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { data: row } = await supabase
      .from("employee_notifications")
      .select("id, status, read_at, delivered_at, displayed_at")
      .eq("id", params.notificationId)
      .eq("employee_id", params.employeeId)
      .is("deleted_at", null)
      .maybeSingle();
    if (!row) return false;

    const now = new Date().toISOString();
    const current = row.status as NotificationStatus;
    const target = params.action as NotificationStatus;
    const patch: Record<string, unknown> = {};
    if (params.action === "read") {
      if (!row.read_at) patch.read_at = now;
      if (current !== "completed" && current !== "failed") patch.status = "read";
    } else if (canTransitionStatus(current, target)) {
      patch.status = target;
      if (params.action === "delivered") patch.delivered_at = now;
      if (params.action === "displayed") patch.displayed_at = now;
      if (params.action === "acknowledged") patch.acknowledged_at = now;
    }
    // Displayed implies the device received it. Backfill delivered_at when the
    // displayed report wins the race against the delivered report, or when a
    // late delivered report arrives after displayed.
    if (
      (params.action === "delivered" || params.action === "displayed") &&
      !row.delivered_at &&
      (patch.status || row.status === "delivered" || row.status === "displayed")
    ) {
      patch.delivered_at = patch.delivered_at ?? now;
    }
    if (Object.keys(patch).length > 0) {
      await supabase
        .from("employee_notifications")
        .update(patch)
        .eq("id", params.notificationId)
        .eq("employee_id", params.employeeId);
    }

    if (params.deviceId) {
      const deliveryPatch: Record<string, unknown> = {
        status: params.action,
        updated_at: now,
        error_message: params.errorMessage ?? null,
      };
      if (params.action === "delivered") deliveryPatch.delivered_at = now;
      if (params.action === "displayed") deliveryPatch.displayed_at = now;
      if (params.action === "acknowledged") deliveryPatch.acknowledged_at = now;
      if (params.action === "read") deliveryPatch.read_at = now;
      const { data: existing } = await supabase
        .from("notification_deliveries")
        .select("id")
        .eq("notification_id", params.notificationId)
        .eq("device_id", params.deviceId)
        .maybeSingle();
      if (existing) {
        await supabase.from("notification_deliveries").update(deliveryPatch).eq("id", existing.id);
      } else {
        await supabase.from("notification_deliveries").insert({
          notification_id: params.notificationId,
          device_id: params.deviceId,
          ...deliveryPatch,
        });
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function getNotificationCenterData(
  employeeId: string,
  knownSenderNames?: Record<string, string>
): Promise<NotificationCenterData> {
  const empty: NotificationCenterData = {
    notifications: [],
    counts: { unread: 0, unreadMessages: 0, newTasks: 0, pendingReminders: 0, taskUpdates: 0 },
  };
  try {
    const supabase = createServiceRoleClientUnchecked();
    // 2026-12-24 (load) — callers that already have the employee list (the
    // dashboard layout fetches it for the messenger) pass it in, so this no
    // longer runs its own employees query on every page load.
    const notificationsQuery = supabase
      .from("employee_notifications")
      .select(NOTIFICATION_COLUMNS)
      .eq("employee_id", employeeId)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(100);
    const [{ data, error }, allEmployees] = knownSenderNames
      ? [await notificationsQuery, null]
      : await Promise.all([notificationsQuery, supabase.from("employees").select("id, name")]);
    if (error || !data) return empty;
    const rows = data as NotificationRow[];
    const senderNames = new Map<string, string>(
      knownSenderNames
        ? Object.entries(knownSenderNames)
        : (allEmployees?.data ?? []).map((e) => [e.id, e.name] as [string, string])
    );
    const notifications = rows.map((r) => mapRow(r, r.sender_employee_id ? senderNames.get(r.sender_employee_id) : null));
    const unread = notifications.filter((n) => !n.readAt && n.status !== "completed" && n.status !== "failed");
    return {
      notifications,
      counts: {
        unread: unread.length,
        unreadMessages: unread.filter((n) => n.notificationType === "new_message").length,
        newTasks: unread.filter((n) => n.notificationType === "new_task").length,
        pendingReminders: unread.filter((n) => n.notificationType === "task_reminder").length,
        taskUpdates: unread.filter((n) => n.notificationType === "task_updated").length,
      },
    };
  } catch {
    return empty;
  }
}

export type DeviceNotificationsPayload = {
  serverTime: string;
  notifications: EmployeeNotification[];
  settings: NotificationSettings;
  policy: NotificationPolicy;
  unreadCount: number;
  pendingTaskCount: number;
};

/** Actionable notifications for the desktop app, with reconnect flood guard. */
export async function getPendingNotificationsForDevice(
  employeeId: string,
  companyId: string
): Promise<DeviceNotificationsPayload> {
  const [settings, policy] = await Promise.all([
    getNotificationSettings(employeeId),
    getNotificationPolicy(companyId),
  ]);
  const base: DeviceNotificationsPayload = {
    serverTime: new Date().toISOString(),
    notifications: [],
    settings,
    policy,
    unreadCount: 0,
    pendingTaskCount: 0,
  };
  try {
    const supabase = createServiceRoleClientUnchecked();
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from("employee_notifications")
      .select(NOTIFICATION_COLUMNS)
      .eq("employee_id", employeeId)
      .is("deleted_at", null)
      .in("status", ["created", "delivered", "displayed"])
      .gte("created_at", cutoff)
      .order("created_at", { ascending: false })
      .limit(30);
    if (error || !data) return base;
    const rows = data as NotificationRow[];
    const senderIds = Array.from(new Set(rows.map((r) => r.sender_employee_id).filter((v): v is string => !!v)));
    const senderNames = new Map<string, string>();
    if (senderIds.length > 0) {
      const { data: employees } = await supabase.from("employees").select("id, name").in("id", senderIds);
      for (const e of employees ?? []) senderNames.set(e.id, e.name);
    }
    const mapped = rows.map((r) => mapRow(r, r.sender_employee_id ? senderNames.get(r.sender_employee_id) : null));
    const actionable = selectActionableForReconnect(mapped, new Date(), 5, 24);
    const { count: unreadCount } = await supabase
      .from("employee_notifications")
      .select("id", { count: "exact", head: true })
      .eq("employee_id", employeeId)
      .is("read_at", null)
      .is("deleted_at", null)
      .not("status", "in", "(completed,failed)");
    const { count: pendingTaskCount } = await supabase
      .from("tasks")
      .select("id", { count: "exact", head: true })
      .eq("assigned_to_employee_id", employeeId)
      .is("deleted_at", null)
      .in("status", ["Pending", "In Progress"]);
    return {
      ...base,
      notifications: actionable,
      unreadCount: unreadCount ?? 0,
      pendingTaskCount: pendingTaskCount ?? 0,
    };
  } catch {
    return base;
  }
}

export async function claimDueTaskReminders(limit = 200): Promise<{
  ok: boolean;
  created: number;
  skipped?: boolean;
  error?: string;
}> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { data, error } = await supabase.rpc("claim_due_task_reminders", { p_limit: limit });
    if (error) {
      if (isMissingTableError(error)) return { ok: true, created: 0, skipped: true };
      return { ok: false, created: 0, error: error.message };
    }
    const created = typeof data === "number" ? data : Number(data ?? 0);
    return { ok: true, created: Number.isFinite(created) ? created : 0 };
  } catch (error) {
    return { ok: false, created: 0, error: error instanceof Error ? error.message : "Reminder claim failed." };
  }
}

export type NotificationDeliverySummary = {
  total: number;
  delivered: number;
  displayed: number;
  acknowledged: number;
  read: number;
  completed: number;
  failed: number;
  pending: number;
  employees: {
    employeeId: string;
    employeeName: string;
    total: number;
    delivered: number;
    displayed: number;
    acknowledged: number;
    read: number;
    pending: number;
  }[];
};

/** Manager/admin view: delivery, display, acknowledgement and pending state. */
export async function getNotificationDeliverySummary(companyId: string): Promise<NotificationDeliverySummary> {
  const empty: NotificationDeliverySummary = {
    total: 0,
    delivered: 0,
    displayed: 0,
    acknowledged: 0,
    read: 0,
    completed: 0,
    failed: 0,
    pending: 0,
    employees: [],
  };
  try {
    const supabase = createServiceRoleClientUnchecked();
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from("employee_notifications")
      .select("id, employee_id, status, delivered_at, displayed_at, acknowledged_at, read_at, completed_at")
      .eq("company_id", companyId)
      .is("deleted_at", null)
      .gte("created_at", since)
      .limit(1000);
    if (error || !data) return empty;
    const rows = data as {
      id: string;
      employee_id: string;
      status: string;
      delivered_at: string | null;
      displayed_at: string | null;
      acknowledged_at: string | null;
      read_at: string | null;
      completed_at: string | null;
    }[];
    const employeeIds = Array.from(new Set(rows.map((r) => r.employee_id)));
    const names = new Map<string, string>();
    if (employeeIds.length > 0) {
      const { data: employees } = await supabase.from("employees").select("id, name").in("id", employeeIds);
      for (const e of employees ?? []) names.set(e.id, e.name);
    }
    const summary: NotificationDeliverySummary = { ...empty, employees: [] };
    const perEmp = new Map<string, NotificationDeliverySummary["employees"][number]>();
    for (const row of rows) {
      const emp = perEmp.get(row.employee_id) ?? {
        employeeId: row.employee_id,
        employeeName: names.get(row.employee_id) ?? "—",
        total: 0,
        delivered: 0,
        displayed: 0,
        acknowledged: 0,
        read: 0,
        pending: 0,
      };
      summary.total += 1;
      emp.total += 1;
      if (row.delivered_at || ["delivered", "displayed", "acknowledged", "read", "completed"].includes(row.status)) {
        summary.delivered += 1;
        emp.delivered += 1;
      }
      if (row.displayed_at || ["displayed", "acknowledged", "read", "completed"].includes(row.status)) {
        summary.displayed += 1;
        emp.displayed += 1;
      }
      if (row.acknowledged_at || ["acknowledged", "read", "completed"].includes(row.status)) {
        summary.acknowledged += 1;
        emp.acknowledged += 1;
      }
      if (row.read_at || row.status === "read") {
        summary.read += 1;
        emp.read += 1;
      }
      if (row.status === "completed") summary.completed += 1;
      if (row.status === "failed") summary.failed += 1;
      if (isPopupEligibleStatus(row.status as NotificationStatus)) {
        summary.pending += 1;
        emp.pending += 1;
      }
      perEmp.set(row.employee_id, emp);
    }
    summary.employees = Array.from(perEmp.values()).sort((a, b) => b.pending - a.pending || b.total - a.total);
    return summary;
  } catch {
    return empty;
  }
}
