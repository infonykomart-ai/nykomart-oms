"use client";

// Messenger-style popup (2026-09-02) — "massaging option jo hai vo right
// corner me bhi nikal ke aaskata hai jese facebook massenger hota hai full
// window or split windo wright me". Mounted once in dashboard/layout.tsx,
// alongside (not instead of) the existing full-page /dashboard/messages
// and its own MessageToastProvider — this is purely additive. Two display
// modes once opened: a compact bottom-right popup window (like Messenger's
// own chat heads) or an expanded panel docked to the right edge of the
// screen, full viewport height ("split windo wright").
//
// Badge counts are seeded from dashboard/layout.tsx's own cheap
// count()/RPC queries (same pattern as MessagesHeaderLink's
// initialUnreadCount) and then kept live by two small real-time
// subscriptions here — see the per-table comments below for why each is
// shaped the way it is. The conversation list itself (previews) is fetched
// lazily, only when the popup is actually opened, matching the "cheap at
// layout level, heavier only on demand" split documented in
// popup-actions.ts.
import { useEffect, useState, useTransition } from "react";
import { getConversationPreviews, type ConversationPreview } from "@/app/dashboard/messages/popup-actions";
import { useMessagesRealtime } from "./messages-realtime-provider";
import { MessengerThread } from "./messenger-thread";
import { MessengerNewConversation } from "./messenger-new-conversation";
import { Avatar, formatTime } from "./messenger-shared";

type EmployeeInfo = { name: string; photo_url: string | null };
type ActiveThread = { kind: "direct" | "group"; id: string; title: string };
type View = "list" | "thread" | "new";

export function MessengerPopup({
  meId,
  employeesById,
}: {
  meId: string;
  employeesById: Record<string, EmployeeInfo>;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [view, setView] = useState<View>("list");
  const [activeThread, setActiveThread] = useState<ActiveThread | null>(null);
  const [previews, setPreviews] = useState<ConversationPreview[] | null>(null);
  const [loadingPreviews, startLoadingPreviews] = useTransition();
  // Counts and realtime updates now come from the shell's single channel
  // (MessagesRealtimeProvider); this popup no longer opens its own two.
  const { popupDirectUnread, groupUnread, refreshUnreadCounts, setOpenThread } = useMessagesRealtime();

  useEffect(() => {
    // Tell the shared channel when this popup has a thread open, so new
    // messages in that exact thread do not bump the badge. A closed popup
    // keeps its last thread selected, so `open` must be part of this rule
    // (same as the old `openRef && activeThread` check).
    setOpenThread(open && activeThread ? { kind: activeThread.kind, id: activeThread.id } : null);
    return () => setOpenThread(null);
  }, [open, activeThread, setOpenThread]);

  function refreshPreviews() {
    startLoadingPreviews(async () => {
      const data = await getConversationPreviews();
      setPreviews(data);
    });
  }

  function resyncUnreadCounts() {
    refreshUnreadCounts();
  }

  function toggleOpen() {
    // Don't call refreshPreviews() inside the setOpen updater: React runs
    // updaters during render, and startTransition there throws (seen live as
    // "Cannot call startTransition while rendering" when opening the popup).
    const nowOpen = !open;
    setOpen(nowOpen);
    if (nowOpen) refreshPreviews();
  }

  function openThread(kind: "direct" | "group", id: string, title: string) {
    setActiveThread({ kind, id, title });
    setView("thread");
    setOpen(true);
  }

  const combinedUnread = popupDirectUnread + groupUnread;

  function handleBack() {
    setActiveThread(null);
    setView("list");
    refreshPreviews();
    resyncUnreadCounts();
  }

  // 2026-09-02 — bottom-24/right-24, NOT right-6: the existing Help Center
  // widget (help-center-provider.tsx) already owns "bottom-24 right-6" for
  // its own panel. Sharing that exact spot meant the two panels would
  // render on top of each other if a person opened both — this keeps the
  // Messenger panel anchored above its own bubble (see the button below,
  // also moved off right-6 for the same reason) instead of colliding.
  const panelSizeClasses = expanded
    ? "fixed inset-y-0 right-0 z-50 w-full max-w-md border-l border-slate-200 shadow-2xl"
    : "fixed bottom-24 right-24 z-50 h-[30rem] w-96 max-w-[calc(100vw-3rem)] rounded-xl border border-slate-200 shadow-2xl";

  return (
    <>
      {open && (
        <div className={`${panelSizeClasses} flex flex-col overflow-hidden bg-white`}>
          <div className="flex items-center justify-between border-b border-slate-100 bg-amber-500 px-3 py-2 text-white">
            <span className="text-sm font-semibold">💬 Messenger</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                title={expanded ? "Collapse" : "Expand to full-height panel"}
                className="rounded p-1 text-white/90 hover:bg-white/20"
              >
                {expanded ? "⤡" : "⤢"}
              </button>
              <button type="button" onClick={() => setOpen(false)} title="Close" className="rounded p-1 text-white/90 hover:bg-white/20">
                ✕
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1">
            {view === "list" && (
              <div className="flex h-full flex-col">
                <div className="flex items-center justify-between border-b border-slate-100 px-3 py-2">
                  <span className="text-xs font-medium text-slate-400">{loadingPreviews ? "Loading…" : `${previews?.length ?? 0} conversations`}</span>
                  <button
                    type="button"
                    onClick={() => setView("new")}
                    className="rounded-full bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-600 hover:bg-amber-100"
                  >
                    + New
                  </button>
                </div>
                <div className="flex-1 overflow-y-auto">
                  {(previews ?? []).map((p) => (
                    <button
                      key={`${p.kind}-${p.id}`}
                      type="button"
                      onClick={() => openThread(p.kind, p.id, p.title)}
                      className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left hover:bg-slate-50"
                    >
                      {p.kind === "direct" ? (
                        <Avatar name={p.title} photoUrl={employeesById[p.id]?.photo_url ?? null} size={9} />
                      ) : (
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-100 text-base">👥</div>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-sm font-medium text-slate-800">{p.title}</span>
                          <span className="shrink-0 text-[10px] text-slate-400">{formatTime(p.lastMessageAt)}</span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-xs text-slate-400">{p.lastMessagePreview || "No messages yet"}</span>
                          {p.hasUnread && <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />}
                        </div>
                      </div>
                    </button>
                  ))}
                  {previews && previews.length === 0 && !loadingPreviews && (
                    <p className="px-3 py-8 text-center text-sm text-slate-400">No conversations yet. Say hi with &ldquo;+ New&rdquo;.</p>
                  )}
                </div>
              </div>
            )}

            {view === "thread" && activeThread && (
              <MessengerThread
                meId={meId}
                kind={activeThread.kind}
                threadId={activeThread.id}
                title={activeThread.title}
                employeesById={employeesById}
                onBack={handleBack}
                onLeft={handleBack}
                onRenamed={(newTitle) => setActiveThread((t) => (t ? { ...t, title: newTitle } : t))}
              />
            )}

            {view === "new" && (
              <MessengerNewConversation
                meId={meId}
                employeesById={employeesById}
                onBack={() => setView("list")}
                onOpenDirect={(employeeId, name) => openThread("direct", employeeId, name)}
                onGroupCreated={(conversationId, name) => openThread("group", conversationId, name)}
              />
            )}
          </div>
        </div>
      )}

      {/* 2026-09-02 fix — right-24, NOT right-6: the pre-existing Help
          Center widget (help-center-provider.tsx) already sits at
          "fixed bottom-6 right-6 z-40" with the exact same size/shape/color
          (bg-amber-500, h-14 w-14). Sharing that spot meant Help Center's
          own button — which renders AFTER this one in the DOM, since
          HelpCenterProvider wraps this component as one of its children —
          painted directly on top of this button and silently ate every
          click. Root cause of "group option/split window not appearing":
          people were actually clicking the OLD Help Center bubble the
          whole time, this one was invisible underneath it. Sitting the two
          buttons side by side instead of stacked fixes that for good. */}
      <button
        type="button"
        onClick={toggleOpen}
        title="Messenger"
        className="fixed bottom-6 right-24 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-amber-500 text-2xl text-white shadow-xl transition hover:bg-amber-600"
      >
        {open ? "✕" : "💬"}
        {!open && combinedUnread > 0 && (
          <span className="absolute -right-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full border-2 border-white bg-red-500 px-1 text-[11px] font-bold text-white">
            {combinedUnread > 99 ? "99+" : combinedUnread}
          </span>
        )}
      </button>
    </>
  );
}

