"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useMessagesRealtime } from "./messages-realtime-provider";

// Header 💬 icon + live unread badge. Initial count is computed
// server-side (dashboard/layout.tsx); the shared MessagesRealtimeProvider
// keeps it updated with one channel for the whole shell.
export function MessagesHeaderLink() {
  const { directUnread } = useMessagesRealtime();
  const pathname = usePathname();
  const onMessagesPage = pathname === "/dashboard/messages";
  const count = onMessagesPage ? 0 : directUnread;

  return (
    <Link href="/dashboard/messages" prefetch={false} className="oms-icon-btn relative flex h-9 w-9 items-center justify-center rounded-full text-lg" title="Messages">
      💬
      {count > 0 && (
        <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-semibold text-white">
          {count > 99 ? "99+" : count}
        </span>
      )}
    </Link>
  );
}
