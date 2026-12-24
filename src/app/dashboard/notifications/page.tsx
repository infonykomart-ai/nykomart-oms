// 2026-12-17b — Notification Center page: full notification list, read /
// acknowledge actions, employee notification settings and (for admins) the
// organization reminder policy + delivery/acknowledgement summary.
import Link from "next/link";
import { getAuthedEmployee } from "@/lib/auth/require-capability";
import {
  getNotificationCenterData,
  getNotificationDeliverySummary,
  getNotificationPolicy,
  getNotificationSettings,
} from "@/lib/notifications/service";
import { formatReminderInterval } from "@/lib/notifications/logic";
import {
  acknowledgeNotificationForm,
  clearAllNotificationsForm,
  markAllNotificationsReadForm,
  markNotificationReadForm,
  saveNotificationPolicyForm,
  saveNotificationSettingsForm,
} from "./actions";

export const dynamic = "force-dynamic";

const TYPE_LABEL: Record<string, string> = {
  new_message: "Message",
  new_task: "New task",
  task_updated: "Task update",
  task_reminder: "Reminder",
  action_required: "Action",
};

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

function canManagePolicy(capabilities: string[]): boolean {
  return (
    capabilities.includes("employee_admin") ||
    capabilities.includes("manage_employees") ||
    capabilities.includes("attendance_admin") ||
    capabilities.includes("permissions_admin")
  );
}

export default async function NotificationsPage() {
  const employee = await getAuthedEmployee();
  const [center, settings, policy] = await Promise.all([
    getNotificationCenterData(employee.id),
    getNotificationSettings(employee.id),
    getNotificationPolicy(employee.currentCompanyId),
  ]);
  const isAdmin = canManagePolicy(employee.capabilities);
  const summary = isAdmin ? await getNotificationDeliverySummary(employee.currentCompanyId) : null;

  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">🔔 Notifications</h1>
          <p className="mt-0.5 text-xs text-slate-500">
            Messages, assigned tasks, task updates and hourly pending-task reminders. Desktop popups come from the existing NYKOMART Work Tracker app.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {center.counts.unread > 0 && (
            <form action={markAllNotificationsReadForm}>
              <button type="submit" className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
                Mark all as read
              </button>
            </form>
          )}
          {center.notifications.length > 0 && (
            <form action={clearAllNotificationsForm}>
              <button type="submit" className="rounded-md border border-red-300 bg-white px-3 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50">
                Clear all
              </button>
            </form>
          )}
          <Link href="/dashboard/attendance" prefetch={false} className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800">
            Open tasks
          </Link>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-4">
        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <div className="text-[11px] text-slate-500">Unread messages</div>
          <div className="text-xl font-semibold text-slate-900">{center.counts.unreadMessages}</div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <div className="text-[11px] text-slate-500">New tasks</div>
          <div className="text-xl font-semibold text-slate-900">{center.counts.newTasks}</div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <div className="text-[11px] text-slate-500">Pending reminders</div>
          <div className="text-xl font-semibold text-slate-900">{center.counts.pendingReminders}</div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <div className="text-[11px] text-slate-500">Task updates</div>
          <div className="text-xl font-semibold text-slate-900">{center.counts.taskUpdates}</div>
        </div>
      </div>

      <div className="rounded-lg border border-slate-200 bg-white">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Recent notifications</div>
        {center.notifications.length === 0 ? (
          <p className="px-4 py-6 text-sm text-slate-500">
            No notifications yet. New messages, assigned tasks and hourly reminders will appear here.
          </p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {center.notifications.map((n) => {
              const unread = !n.readAt && n.status !== "completed" && n.status !== "failed";
              const isTask = n.notificationType === "new_task" || n.notificationType === "task_updated" || n.notificationType === "task_reminder";
              return (
                <li key={n.id} className={`px-4 py-3 ${unread ? "bg-amber-50/40" : ""}`}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {unread && <span className="h-2 w-2 rounded-full bg-red-500" />}
                        <span className="text-sm font-semibold text-slate-900">{n.title}</span>
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                          {TYPE_LABEL[n.notificationType] ?? n.notificationType}
                        </span>
                        <span className="text-[11px] text-slate-400">{formatTime(n.createdAt)}</span>
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">status: {n.status}</span>
                      </div>
                      <p className="mt-1 whitespace-pre-line text-xs text-slate-600">{n.body}</p>
                      {n.senderName && <p className="mt-0.5 text-[11px] text-slate-400">From: {n.senderName}</p>}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {n.linkUrl && (
                        <Link href={n.linkUrl} prefetch={false} className="rounded-md bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800">
                          Open
                        </Link>
                      )}
                      {unread && (
                        <form action={markNotificationReadForm}>
                          <input type="hidden" name="notificationId" value={n.id} />
                          <button type="submit" className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50">
                            Mark read
                          </button>
                        </form>
                      )}
                      {isTask && !n.acknowledgedAt && n.status !== "completed" && (
                        <form action={acknowledgeNotificationForm}>
                          <input type="hidden" name="notificationId" value={n.id} />
                          <button type="submit" className="rounded-md border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100">
                            Acknowledge
                          </button>
                        </form>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="text-sm font-semibold text-slate-800">My notification settings</h2>
          <p className="mt-0.5 text-[11px] text-slate-500">
            Current reminder interval: {formatReminderInterval(settings.reminderIntervalMinutes)}. Organization policy may override this.
          </p>
          <form action={saveNotificationSettingsForm} className="mt-3 space-y-2 text-xs text-slate-700">
            <label className="flex items-center gap-2">
              <input type="checkbox" name="desktopEnabled" defaultChecked={settings.desktopEnabled} />
              Desktop notifications (turn off to stop Windows popups; notifications stay in the Notification Center)
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" name="messageEnabled" defaultChecked={settings.messageEnabled} />
              Message notifications
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" name="taskEnabled" defaultChecked={settings.taskEnabled} />
              Task notifications
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" name="hourlyRemindersEnabled" defaultChecked={settings.hourlyRemindersEnabled} />
              Hourly task reminders (subject to organization policy)
            </label>
            <label className="block">
              Reminder interval (minutes)
              <input
                type="number"
                name="reminderIntervalMinutes"
                min={5}
                max={1440}
                defaultValue={settings.reminderIntervalMinutes}
                className="mt-1 w-32 rounded-lg border border-slate-300 px-2 py-1"
              />
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" name="quietHoursEnabled" defaultChecked={settings.quietHoursEnabled} />
              Quiet hours
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <label>
                From
                <input type="time" name="quietHoursStart" defaultValue={settings.quietHoursStart} className="ml-1 rounded-lg border border-slate-300 px-2 py-1" />
              </label>
              <label>
                To
                <input type="time" name="quietHoursEnd" defaultValue={settings.quietHoursEnd} className="ml-1 rounded-lg border border-slate-300 px-2 py-1" />
              </label>
            </div>
            <label className="flex items-center gap-2">
              <input type="checkbox" name="soundEnabled" defaultChecked={settings.soundEnabled} />
              Sound
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" name="previewEnabled" defaultChecked={settings.previewEnabled} />
              Notification preview (turn off to hide message/task text on the popup)
            </label>
            <label className="block">
              Timezone
              <input
                type="text"
                name="timezone"
                defaultValue={settings.timezone}
                className="mt-1 w-56 rounded-lg border border-slate-300 px-2 py-1"
              />
            </label>
            <button type="submit" className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800">
              Save settings
            </button>
          </form>
        </div>

        {isAdmin && (
          <div className="rounded-lg border border-slate-200 bg-white p-4">
            <h2 className="text-sm font-semibold text-slate-800">Organization notification policy</h2>
            <p className="mt-0.5 text-[11px] text-slate-500">
              Applies to all employees in the current company. Mandatory task reminders override an employee turning reminders off.
            </p>
            <form action={saveNotificationPolicyForm} className="mt-3 space-y-2 text-xs text-slate-700">
              <label className="flex items-center gap-2">
                <input type="checkbox" name="mandatoryTaskReminders" defaultChecked={policy.mandatoryTaskReminders} />
                Mandatory task reminders
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" name="desktopNotificationsRequired" defaultChecked={policy.desktopNotificationsRequired} />
                Desktop notifications required (overrides employee OFF)
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" name="quietHoursEnforced" defaultChecked={policy.quietHoursEnforced} />
                Respect employee quiet hours
              </label>
              <div className="flex flex-wrap gap-3">
                <label>
                  Min interval (minutes)
                  <input
                    type="number"
                    name="minReminderIntervalMinutes"
                    min={5}
                    max={1440}
                    defaultValue={policy.minReminderIntervalMinutes}
                    className="mt-1 block w-28 rounded-lg border border-slate-300 px-2 py-1"
                  />
                </label>
                <label>
                  Max interval (minutes)
                  <input
                    type="number"
                    name="maxReminderIntervalMinutes"
                    min={5}
                    max={1440}
                    defaultValue={policy.maxReminderIntervalMinutes}
                    className="mt-1 block w-28 rounded-lg border border-slate-300 px-2 py-1"
                  />
                </label>
              </div>
              <button type="submit" className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800">
                Save policy
              </button>
            </form>
          </div>
        )}
      </div>

      {isAdmin && summary && (
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="text-sm font-semibold text-slate-800">Delivery &amp; acknowledgement (last 7 days)</h2>
          <div className="mt-2 flex flex-wrap gap-2 text-[11px]">
            <span className="rounded-full bg-slate-100 px-2 py-0.5">Total {summary.total}</span>
            <span className="rounded-full bg-blue-100 px-2 py-0.5 text-blue-700">Delivered {summary.delivered}</span>
            <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-indigo-700">Displayed {summary.displayed}</span>
            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-emerald-700">Acknowledged {summary.acknowledged}</span>
            <span className="rounded-full bg-slate-200 px-2 py-0.5">Read {summary.read}</span>
            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-700">Pending {summary.pending}</span>
          </div>
          {summary.employees.length > 0 && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-[11px] text-slate-500">
                  <tr>
                    <th className="py-1 pr-3">Employee</th>
                    <th className="py-1 pr-3">Total</th>
                    <th className="py-1 pr-3">Delivered</th>
                    <th className="py-1 pr-3">Displayed</th>
                    <th className="py-1 pr-3">Acknowledged</th>
                    <th className="py-1 pr-3">Read</th>
                    <th className="py-1">Pending</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.employees.map((e) => (
                    <tr key={e.employeeId} className="border-t border-slate-100">
                      <td className="py-1 pr-3 font-medium text-slate-800">{e.employeeName}</td>
                      <td className="py-1 pr-3">{e.total}</td>
                      <td className="py-1 pr-3">{e.delivered}</td>
                      <td className="py-1 pr-3">{e.displayed}</td>
                      <td className="py-1 pr-3">{e.acknowledged}</td>
                      <td className="py-1 pr-3">{e.read}</td>
                      <td className="py-1">{e.pending}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
