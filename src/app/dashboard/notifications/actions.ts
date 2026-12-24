"use server";

// Notification center + settings server actions. Identity is always resolved
// server-side; every service call is scoped to that employee (or, for the
// organization policy, to an admin capability + the current company).
import { revalidatePath } from "next/cache";
import { getAuthedEmployee } from "@/lib/auth/require-capability";
import {
  acknowledgeNotification,
  clearAllNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  saveNotificationPolicy,
  saveNotificationSettings,
} from "@/lib/notifications/service";

function canManagePolicy(capabilities: string[]): boolean {
  return (
    capabilities.includes("employee_admin") ||
    capabilities.includes("manage_employees") ||
    capabilities.includes("attendance_admin") ||
    capabilities.includes("permissions_admin")
  );
}

export async function markNotificationReadAction(id: string): Promise<{ ok: boolean }> {
  const employee = await getAuthedEmployee();
  const ok = await markNotificationRead(id, employee.id);
  revalidatePath("/dashboard/notifications");
  revalidatePath("/dashboard");
  return { ok };
}

export async function acknowledgeNotificationAction(id: string): Promise<{ ok: boolean }> {
  const employee = await getAuthedEmployee();
  const ok = await acknowledgeNotification(id, employee.id);
  revalidatePath("/dashboard/notifications");
  revalidatePath("/dashboard");
  return { ok };
}

export async function markAllNotificationsReadAction(): Promise<{ ok: boolean }> {
  const employee = await getAuthedEmployee();
  const ok = await markAllNotificationsRead(employee.id);
  revalidatePath("/dashboard/notifications");
  revalidatePath("/dashboard");
  return { ok };
}

export async function clearAllNotificationsAction(): Promise<{ ok: boolean }> {
  const employee = await getAuthedEmployee();
  const ok = await clearAllNotifications(employee.id);
  revalidatePath("/dashboard/notifications");
  revalidatePath("/dashboard");
  return { ok };
}

export async function clearAllNotificationsForm(): Promise<void> {
  await clearAllNotificationsAction();
}

export async function markNotificationReadForm(formData: FormData): Promise<void> {
  const id = String(formData.get("notificationId") || "");
  if (id) await markNotificationReadAction(id);
}

export async function acknowledgeNotificationForm(formData: FormData): Promise<void> {
  const id = String(formData.get("notificationId") || "");
  if (id) await acknowledgeNotificationAction(id);
}

export async function markAllNotificationsReadForm(): Promise<void> {
  await markAllNotificationsReadAction();
}

function checkbox(formData: FormData, name: string): boolean {
  const value = formData.get(name);
  return value === "on" || value === "true" || value === "1";
}

export async function saveNotificationSettingsForm(formData: FormData): Promise<void> {
  const employee = await getAuthedEmployee();
  const intervalRaw = Number(formData.get("reminderIntervalMinutes") || 60);
  await saveNotificationSettings(employee.id, {
    desktopEnabled: checkbox(formData, "desktopEnabled"),
    messageEnabled: checkbox(formData, "messageEnabled"),
    taskEnabled: checkbox(formData, "taskEnabled"),
    hourlyRemindersEnabled: checkbox(formData, "hourlyRemindersEnabled"),
    reminderIntervalMinutes: Number.isFinite(intervalRaw) ? intervalRaw : 60,
    quietHoursEnabled: checkbox(formData, "quietHoursEnabled"),
    quietHoursStart: String(formData.get("quietHoursStart") || "22:00"),
    quietHoursEnd: String(formData.get("quietHoursEnd") || "08:00"),
    soundEnabled: checkbox(formData, "soundEnabled"),
    previewEnabled: checkbox(formData, "previewEnabled"),
    timezone: String(formData.get("timezone") || "Asia/Kolkata"),
  });
  revalidatePath("/dashboard/notifications");
  revalidatePath("/dashboard");
}

export async function saveNotificationPolicyForm(formData: FormData): Promise<void> {
  const employee = await getAuthedEmployee();
  if (!canManagePolicy(employee.capabilities)) return;
  const minRaw = Number(formData.get("minReminderIntervalMinutes") || 15);
  const maxRaw = Number(formData.get("maxReminderIntervalMinutes") || 240);
  await saveNotificationPolicy(employee.currentCompanyId, {
    mandatoryTaskReminders: checkbox(formData, "mandatoryTaskReminders"),
    minReminderIntervalMinutes: Number.isFinite(minRaw) ? minRaw : 15,
    maxReminderIntervalMinutes: Number.isFinite(maxRaw) ? maxRaw : 240,
    quietHoursEnforced: checkbox(formData, "quietHoursEnforced"),
    desktopNotificationsRequired: checkbox(formData, "desktopNotificationsRequired"),
  });
  revalidatePath("/dashboard/notifications");
}
