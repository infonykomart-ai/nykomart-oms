"use client";

// Header notification center: stored notifications (messages, tasks, task
// updates, pending reminders) + the existing staff alerts, with Open / Mark
// Read / Mark All Read / View All. Polls /api/notifications every 120s (only
// while the tab is visible) so the bell stays current even when the desktop
// app is not running. 2026-12-25 — was 30s; each poll reads 100 notifications
// plus settings, which added to Supabase egress and log ingestion.
import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import type { NotificationItem } from "@/components/notification-bell";
import {
  acknowledgeNotificationAction,
  clearAllNotificationsAction,
  markAllNotificationsReadAction,
  markNotificationReadAction,
} from "@/app/dashboard/notifications/actions";

export type CenterNotification = {
  id: string;
  notificationType: string;
  title: string;
  body: string;
  linkUrl: string | null;
  priority: string;
  status: string;
  createdAt: string;
  readAt: string | null;
  acknowledgedAt: string | null;
  senderName: string | null;
  taskId: string | null;
  messageId: string | null;
  reminderCount: number;
};

export type NotificationCenterData = {
  notifications: CenterNotification[];
  counts: {
    unread: number;
    unreadMessages: number;
    newTasks: number;
    pendingReminders: number;
    taskUpdates: number;
  };
};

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
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { day: "2-digit", month: "short" }) +
        " " +
        d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function NotificationCenter({
  initialData,
  staffItems,
}: {
  initialData: NotificationCenterData;
  staffItems: NotificationItem[];
}) {
  const [data, setData] = useState<NotificationCenterData>(initialData);
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    let cancelled = false;
    async function refresh() {
      // 2026-12-24 (load) — skip the request while the tab is hidden, so
      // background tabs stop hitting Supabase every few seconds.
      if (document.visibilityState === "hidden") return;
      try {
        const res = await fetch("/api/notifications", { cache: "no-store" });
        if (!res.ok) return;
        const json = (await res.json()) as { ok?: boolean } & NotificationCenterData;
        if (!cancelled && json.ok) {
          setData({ notifications: json.notifications ?? [], counts: json.counts });
        }
      } catch {
        // Keep the last snapshot while offline.
      }
    }
    // 2026-12-24 (load) — 15s -> 30s, and refresh right away when the tab
    // becomes visible again so the bell is still current on return.
    // 2026-12-25 — 30s -> 120s to cut Supabase egress and log ingestion.
    const timer = setInterval(refresh, 120_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // 2026-12-23 — the bell badge shows stored notification unread count only.
  // It used to add the "Needs your attention" work counts (pending bills,
  // leave requests) into the same badge, which made it a permanent "99+"
  // that no notification action could clear. Those counts stay listed inside
  // the panel.
  const totalCount = data.counts.unread;
  const recent = data.notifications.slice(0, 8);

  function handleClearAll() {
    setData({ notifications: [], counts: { unread: 0, unreadMessages: 0, newTasks: 0, pendingReminders: 0, taskUpdates: 0 } });
    startTransition(async () => {
      await clearAllNotificationsAction();
    });
  }

  function handleMarkRead(id: string) {
    setData((prev) => {
      const target = prev.notifications.find((n) => n.id === id);
      const wasUnread = !!target && !target.readAt && target.status !== "completed" && target.status !== "failed";
      return {
        ...prev,
        notifications: prev.notifications.map((n) =>
          n.id === id ? { ...n, readAt: n.readAt ?? new Date().toISOString(), status: n.status === "completed" ? n.status : "read" } : n
        ),
        counts: {
          ...prev.counts,
          unread: Math.max(0, prev.counts.unread - (wasUnread ? 1 : 0)),
          unreadMessages:
            wasUnread && target?.notificationType === "new_message"
              ? Math.max(0, prev.counts.unreadMessages - 1)
              : prev.counts.unreadMessages,
          newTasks:
            wasUnread && target?.notificationType === "new_task"
              ? Math.max(0, prev.counts.newTasks - 1)
              : prev.counts.newTasks,
          pendingReminders:
            wasUnread && target?.notificationType === "task_reminder"
              ? Math.max(0, prev.counts.pendingReminders - 1)
              : prev.counts.pendingReminders,
          taskUpdates:
            wasUnread && target?.notificationType === "task_updated"
              ? Math.max(0, prev.counts.taskUpdates - 1)
              : prev.counts.taskUpdates,
        },
      };
    });
    startTransition(async () => {
      await markNotificationReadAction(id);
    });
  }

  function handleAcknowledge(id: string) {
    setData((prev) => ({
      ...prev,
      notifications: prev.notifications.map((n) =>
        n.id === id ? { ...n, acknowledgedAt: n.acknowledgedAt ?? new Date().toISOString() } : n
      ),
    }));
    startTransition(async () => {
      await acknowledgeNotificationAction(id);
    });
  }

  function handleMarkAllRead() {
    setData((prev) => ({
      ...prev,
      notifications: prev.notifications.map((n) => ({
        ...n,
        readAt: n.readAt ?? new Date().toISOString(),
        status: n.status === "completed" ? n.status : "read",
      })),
      counts: { unread: 0, unreadMessages: 0, newTasks: 0, pendingReminders: 0, taskUpdates: 0 },
    }));
    startTransition(async () => {
      await markAllNotificationsReadAction();
    });
  }

  if (totalCount === 0 && data.notifications.length === 0 && staffItems.length === 0) return null;

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="oms-icon-btn relative flex h-9 w-9 items-center justify-center rounded-lg text-lg"
        title="Notifications"
      >
        🔔
        {totalCount > 0 && (
          <span className="absolute -right-1 -top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold text-white">
            {totalCount > 99 ? "99+" : totalCount}
          </span>
        )}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="oms-tile-enter absolute right-0 z-20 mt-1 w-96 max-w-[calc(100vw-1.5rem)] rounded-lg border border-[var(--oms-surface-border)] bg-[var(--oms-surface)] p-2 shadow-lg">
            <div className="flex items-center justify-between gap-2 px-2 py-1">
              <h3 className="text-xs font-semibold text-[var(--oms-text-muted)]">Notifications</h3>
              <div className="flex items-center gap-2">
                {data.counts.unread > 0 && (
                  <button
                    type="button"
                    disabled={isPending}
                    onClick={handleMarkAllRead}
                    className="text-[11px] font-medium text-[var(--oms-accent)] hover:underline disabled:opacity-50"
                  >
                    Mark all read
                  </button>
                )}
                {data.notifications.length > 0 && (
                  <button
                    type="button"
                    disabled={isPending}
                    onClick={handleClearAll}
                    className="text-[11px] font-medium text-red-600 hover:underline disabled:opacity-50"
                  >
                    Clear all
                  </button>
                )}
                <Link
                  href="/dashboard/notifications"
                  prefetch={false}
                  onClick={() => setOpen(false)}
                  className="text-[11px] font-medium text-[var(--oms-accent)] hover:underline"
                >
                  View all
                </Link>
              </div>
            </div>

            <div className="flex flex-wrap gap-1 px-2 pb-1.5">
              {data.counts.unreadMessages > 0 && (
                <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-medium text-blue-700">
                  {data.counts.unreadMessages} message{data.counts.unreadMessages === 1 ? "" : "s"}
                </span>
              )}
              {data.counts.newTasks > 0 && (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-700">
                  {data.counts.newTasks} new task{data.counts.newTasks === 1 ? "" : "s"}
                </span>
              )}
              {data.counts.pendingReminders > 0 && (
                <span className="rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-medium text-red-700">
                  {data.counts.pendingReminders} reminder{data.counts.pendingReminders === 1 ? "" : "s"}
                </span>
              )}
              {data.counts.taskUpdates > 0 && (
                <span className="rounded-full bg-purple-100 px-2 py-0.5 text-[10px] font-medium text-purple-700">
                  {data.counts.taskUpdates} update{data.counts.taskUpdates === 1 ? "" : "s"}
                </span>
              )}
            </div>

            <div className="max-h-80 overflow-y-auto">
              {recent.length === 0 ? (
                <p className="px-2 py-2 text-xs text-[var(--oms-text-muted)]">No new notifications.</p>
              ) : (
                recent.map((n) => {
                  const unread = !n.readAt && n.status !== "completed" && n.status !== "failed";
                  const isTask = n.notificationType === "new_task" || n.notificationType === "task_updated" || n.notificationType === "task_reminder";
                  return (
                    <div
                      key={n.id}
                      className={`rounded-md px-2 py-2 text-xs ${unread ? "bg-[var(--oms-canvas)]" : ""}`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            {unread && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500" />}
                            <span className="font-semibold text-[var(--oms-text)]">{n.title}</span>
                            <span className="rounded bg-[var(--oms-surface-border)] px-1 text-[10px] text-[var(--oms-text-muted)]">
                              {TYPE_LABEL[n.notificationType] ?? n.notificationType}
                            </span>
                          </div>
                          <p className="mt-0.5 whitespace-pre-line break-words text-[11px] text-[var(--oms-text-muted)]">
                            {n.body}
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-[var(--oms-text-muted)]">
                            <span>{formatTime(n.createdAt)}</span>
                            {n.linkUrl && (
                              <Link
                                href={n.linkUrl}
                                prefetch={false}
                                onClick={() => {
                                  if (unread) handleMarkRead(n.id);
                                  setOpen(false);
                                }}
                                className="font-medium text-[var(--oms-accent)] hover:underline"
                              >
                                Open
                              </Link>
                            )}
                            {unread && (
                              <button
                                type="button"
                                disabled={isPending}
                                onClick={() => handleMarkRead(n.id)}
                                className="font-medium text-[var(--oms-text-muted)] hover:underline disabled:opacity-50"
                              >
                                Mark read
                              </button>
                            )}
                            {isTask && !n.acknowledgedAt && n.status !== "completed" && (
                              <button
                                type="button"
                                disabled={isPending}
                                onClick={() => handleAcknowledge(n.id)}
                                className="font-medium text-emerald-700 hover:underline disabled:opacity-50"
                              >
                                Acknowledge
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {staffItems.some((i) => i.count > 0) && (
              <div className="mt-1 border-t border-[var(--oms-surface-border)] pt-1">
                <h4 className="px-2 py-1 text-[11px] font-semibold text-[var(--oms-text-muted)]">Needs your attention</h4>
                {staffItems
                  .filter((i) => i.count > 0)
                  .map((i) => (
                    <Link
                      key={i.key}
                      href={i.href}
                      prefetch={false}
                      onClick={() => setOpen(false)}
                      className="flex items-start justify-between gap-2 rounded-md px-2 py-2 text-xs text-[var(--oms-text)] transition-colors hover:bg-[var(--oms-canvas)]"
                    >
                      <span className="min-w-0">
                        <span className="block">{i.label}</span>
                        {i.details && (
                          <span className="mt-0.5 block truncate text-[11px] text-[var(--oms-text-muted)]" title={i.details}>
                            {i.details}
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 shrink-0 rounded-full bg-red-100 px-2 py-0.5 font-semibold text-red-700">{i.count}</span>
                    </Link>
                  ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
