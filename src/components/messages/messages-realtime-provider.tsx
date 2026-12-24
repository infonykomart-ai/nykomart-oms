"use client";

// 2026-12-24 (load) — ONE realtime channel for the whole dashboard shell
// instead of three (header badge, message toast, messenger popup) plus the
// popup's second group channel. It listens to:
//   - direct_messages INSERT/DELETE for this employee
//   - conversation_messages INSERT (RLS limits rows to my conversations)
// and shares the unread counts and new-direct-message events through context.
// The channel is closed while the tab is hidden or embedded (see
// useRealtimeActive), then reopened with a fresh count when it comes back.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { getUnreadCounts } from "@/app/dashboard/messages/popup-actions";
import { useRealtimeActive } from "@/lib/realtime/use-realtime-active";

export type DirectMessageInsert = {
  id: string;
  sender_employee_id: string;
  body: string | null;
  attachment_name: string | null;
};

type OpenThread = { kind: "direct" | "group"; id: string } | null;

type MessagesRealtimeValue = {
  /** Header 💬 badge count. */
  directUnread: number;
  /** Messenger popup's 1:1 badge count (skips the thread open in the popup). */
  popupDirectUnread: number;
  /** Messenger popup's group badge count. */
  groupUnread: number;
  subscribeDirectInsert: (handler: (message: DirectMessageInsert) => void) => () => void;
  refreshUnreadCounts: () => void;
  setOpenThread: (thread: OpenThread) => void;
};

const MessagesRealtimeContext = createContext<MessagesRealtimeValue | null>(null);

export function useMessagesRealtime(): MessagesRealtimeValue {
  const ctx = useContext(MessagesRealtimeContext);
  if (!ctx) throw new Error("useMessagesRealtime must be used inside <MessagesRealtimeProvider>");
  return ctx;
}

export function MessagesRealtimeProvider({
  meId,
  initialDirectUnread,
  initialGroupUnread,
  enabled = true,
  children,
}: {
  meId: string;
  initialDirectUnread: number;
  initialGroupUnread: number;
  enabled?: boolean;
  children: ReactNode;
}) {
  const [supabase] = useState(() => createClient());
  const [directUnread, setDirectUnread] = useState(initialDirectUnread);
  const [popupDirectUnread, setPopupDirectUnread] = useState(initialDirectUnread);
  const [groupUnread, setGroupUnread] = useState(initialGroupUnread);
  const pathname = usePathname();
  const active = useRealtimeActive(enabled);

  const listenersRef = useRef(new Set<(message: DirectMessageInsert) => void>());
  const openThreadRef = useRef<OpenThread>(null);
  const pathRef = useRef(pathname);
  // Counts edge-case guards:
  //  - needsSyncRef: refresh once the channel is actually SUBSCRIBED again,
  //    so events in the gap between "tab visible" and "channel ready" are
  //    fetched instead of lost.
  //  - requestSeqRef/mutationSeqRef: a slow refresh response must not
  //    overwrite a newer realtime increment (or an even newer refresh).
  const needsSyncRef = useRef(false);
  const requestSeqRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const leaveRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const subscribeDirectInsert = useCallback((handler: (message: DirectMessageInsert) => void) => {
    listenersRef.current.add(handler);
    return () => {
      listenersRef.current.delete(handler);
    };
  }, []);

  const setOpenThread = useCallback((thread: OpenThread) => {
    openThreadRef.current = thread;
  }, []);

  const refreshUnreadCounts = useCallback(() => {
    const requestId = ++requestSeqRef.current;
    const mutationAtStart = mutationSeqRef.current;
    void getUnreadCounts()
      .then(({ direct, group }) => {
        // Ignore an old response if a newer refresh started, or if a
        // realtime event changed the counts while this request was in flight.
        if (requestId !== requestSeqRef.current) return;
        if (mutationAtStart !== mutationSeqRef.current) return;
        setDirectUnread(direct);
        setPopupDirectUnread(direct);
        setGroupUnread(group);
      })
      .catch(() => {
        /* keep the old counts on a failed refresh */
      });
  }, []);

  // The server layout can re-render with newer seeded counts (router.refresh,
  // navigation after reads/deletes). Without this, the provider's state would
  // stay on the first mount's numbers forever.
  useEffect(() => {
    setDirectUnread(initialDirectUnread);
    setPopupDirectUnread(initialDirectUnread);
    setGroupUnread(initialGroupUnread);
  }, [initialDirectUnread, initialGroupUnread]);

  useEffect(() => {
    return () => {
      if (leaveRetryRef.current) clearTimeout(leaveRetryRef.current);
    };
  }, []);

  useEffect(() => {
    const previous = pathRef.current;
    pathRef.current = pathname;
    // Leaving the messages page: messages read there were not decremented on
    // this channel. Refresh once now, then once more after a short delay,
    // because the last open thread's markConversationRead server action may
    // still be committing when navigation runs (a single immediate refresh
    // can read the pre-update count).
    if (previous === "/dashboard/messages" && pathname !== "/dashboard/messages") {
      refreshUnreadCounts();
      if (leaveRetryRef.current) clearTimeout(leaveRetryRef.current);
      leaveRetryRef.current = setTimeout(() => {
        leaveRetryRef.current = null;
        refreshUnreadCounts();
      }, 1200);
    }
  }, [pathname, refreshUnreadCounts]);

  useEffect(() => {
    if (!enabled) return;
    if (!active) {
      // Events sent while hidden are not received; mark for a refresh when
      // the channel is subscribed again.
      needsSyncRef.current = true;
    }
  }, [active, enabled]);

  useEffect(() => {
    if (!active) return;
    let firstSubscribe = true;
    const channel = supabase
      .channel(`oms-messages-${meId}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "direct_messages", filter: `recipient_employee_id=eq.${meId}` },
        ({ new: row }) => {
          const m = row as DirectMessageInsert & { read_at?: string | null };
          listenersRef.current.forEach((handler) => handler(m));
          const onMessagesPage = pathRef.current === "/dashboard/messages";
          const open = openThreadRef.current;
          const openHere = open?.kind === "direct" && open.id === m.sender_employee_id;
          // Header badge rule (same as before the merge): bump unless the
          // employee is on the messages page, where that header badge is
          // hidden and reads happen. Popup rule: bump unless the matching
          // thread is open in the popup. These differ while a popup thread is
          // open, so the two counts are kept separately.
          if (!onMessagesPage) {
            mutationSeqRef.current += 1;
            setDirectUnread((c) => c + 1);
          }
          if (!openHere) {
            mutationSeqRef.current += 1;
            setPopupDirectUnread((c) => c + 1);
          }
        }
      )
      .on(
        "postgres_changes",
        { event: "DELETE", schema: "public", table: "direct_messages", filter: `recipient_employee_id=eq.${meId}` },
        ({ old: row }) => {
          const wasUnread = (row as { read_at?: string | null }).read_at == null;
          if (wasUnread) {
            mutationSeqRef.current += 1;
            setDirectUnread((c) => Math.max(0, c - 1));
            setPopupDirectUnread((c) => Math.max(0, c - 1));
          }
        }
      )
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "conversation_messages" },
        ({ new: row }) => {
          const m = row as { sender_employee_id: string; conversation_id: string };
          if (m.sender_employee_id === meId) return;
          const open = openThreadRef.current;
          const openHere = open?.kind === "group" && open.id === m.conversation_id;
          if (!openHere) {
            mutationSeqRef.current += 1;
            setGroupUnread((c) => c + 1);
          }
        }
      )
      .subscribe((status) => {
        if (status !== "SUBSCRIBED") return;
        // Refresh after returning from hidden and after any reconnect, once
        // the channel is live, so the gap before subscribe is covered too.
        if (!firstSubscribe || needsSyncRef.current) {
          needsSyncRef.current = false;
          refreshUnreadCounts();
        }
        firstSubscribe = false;
      });
    return () => {
      supabase.removeChannel(channel);
    };
  }, [active, supabase, meId, refreshUnreadCounts]);

  const value = useMemo<MessagesRealtimeValue>(
    () => ({
      directUnread,
      popupDirectUnread,
      groupUnread,
      subscribeDirectInsert,
      refreshUnreadCounts,
      setOpenThread,
    }),
    [directUnread, popupDirectUnread, groupUnread, subscribeDirectInsert, refreshUnreadCounts, setOpenThread]
  );

  return <MessagesRealtimeContext.Provider value={value}>{children}</MessagesRealtimeContext.Provider>;
}
