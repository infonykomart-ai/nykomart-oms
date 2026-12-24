"use client";

// Direct Messaging UI — two-pane chat (employee list + conversation),
// real-time incoming delivery via a Supabase Realtime Postgres Changes
// subscription on direct_messages (RLS-scoped server-side to this
// employee's own rows, see db/2026-08-14m-...sql — the browser client
// authenticates as the real signed-in user, so this subscription can only
// ever be pushed rows this employee is the sender or recipient of).
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { createClient } from "@/lib/supabase/client";
import { sendMessage, markConversationRead, deleteMessage, getMyDirectMessages, type DirectMessage } from "./actions";
import { useOnlineEmployeeIds } from "@/components/presence/presence-context";
import { useRealtimeActive } from "@/lib/realtime/use-realtime-active";

type EmployeeOption = { id: string; name: string; photo_url: string | null; role_name: string; company_name: string };

function initialsOf(name: string): string {
  return name
    .split(" ")
    .map((w) => w[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

// 2026-08-14: "employee ki photo ka preview dikhna chahiye" — real photo
// when the employee has one on file (employees.photo_url), falling back to
// initials otherwise. Shared by the sidebar list rows and the thread header.
// Fixed h-9 w-9 size (Tailwind classes must be static, literal strings for
// its build-time scan to pick them up — no dynamic `h-${n}` interpolation).
// 2026-08-18 — "kon kon online hai... instagram facebook par bubble aata
// hai vese dikhao": a small green dot, bottom-right of the avatar, when
// this employee's browser is currently tracked on the shared presence
// channel (see presence-context.tsx). `online` is optional so Avatar keeps
// working anywhere it's used without the dot (e.g. if reused elsewhere).
function Avatar({ name, photoUrl, online }: { name: string; photoUrl: string | null; online?: boolean }) {
  return (
    <div className="relative h-9 w-9 shrink-0">
      {photoUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={photoUrl} alt={name} className="h-9 w-9 rounded-full object-cover" />
      ) : (
        <div className="flex h-9 w-9 items-center justify-center rounded-full bg-slate-200 text-xs font-semibold text-slate-700">
          {initialsOf(name)}
        </div>
      )}
      {online && (
        <span
          title="Online"
          className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full border-2 border-white bg-green-500"
        />
      )}
    </div>
  );
}

function formatTime(iso: string): string {
  // 2026-12-24 — fixed locale + IST timezone so the server HTML and the
  // browser render the same text (before this, hydration threw a mismatch
  // in production/dev because each side used its own locale/timezone).
  const TZ = "Asia/Kolkata";
  const d = new Date(iso);
  const now = new Date();
  const dayKey = (x: Date) => x.toLocaleDateString("en-GB", { timeZone: TZ });
  const sameDay = dayKey(d) === dayKey(now);
  return sameDay
    ? d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: TZ })
    : d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: TZ }) +
        " " +
        d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: TZ });
}

function formatBytes(n: number | null): string {
  if (!n) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function MessagesClient({
  meId,
  employees,
  initialMessages,
  initialSelectedId,
}: {
  meId: string;
  employees: EmployeeOption[];
  initialMessages: DirectMessage[];
  initialSelectedId?: string | null;
}) {
  const [messages, setMessages] = useState<DirectMessage[]>(initialMessages);
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    initialSelectedId && employees.some((e) => e.id === initialSelectedId) ? initialSelectedId : null
  );
  const [search, setSearch] = useState("");
  const [body, setBody] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const threadEndRef = useRef<HTMLDivElement>(null);
  const supabase = useMemo(() => createClient(), []);
  const onlineIds = useOnlineEmployeeIds();
  const realtimeActive = useRealtimeActive();
  const needsCatchUpRef = useRef(false);
  // Ids that changed over realtime while a catch-up fetch was in flight, so
  // its response cannot drop a just-arrived message or re-add a just-deleted
  // one (comparing timestamps would depend on client/server clock skew).
  const liveInsertedRef = useRef(new Set<string>());
  const liveDeletedRef = useRef(new Set<string>());

  // Conversation summary per counterpart: last message + unread count.
  const conversationByEmployeeId = useMemo(() => {
    const map = new Map<string, { last: DirectMessage; unread: number }>();
    for (const m of messages) {
      const other = m.sender_employee_id === meId ? m.recipient_employee_id : m.sender_employee_id;
      const existing = map.get(other);
      const unreadBump = m.recipient_employee_id === meId && !m.read_at ? 1 : 0;
      if (!existing || new Date(m.created_at) > new Date(existing.last.created_at)) {
        map.set(other, { last: m, unread: (existing?.unread ?? 0) + unreadBump });
      } else {
        map.set(other, { last: existing.last, unread: existing.unread + unreadBump });
      }
    }
    return map;
  }, [messages, meId]);

  const sortedEmployees = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = q
      ? employees.filter((e) => e.name.toLowerCase().includes(q) || e.role_name.toLowerCase().includes(q) || e.company_name.toLowerCase().includes(q))
      : employees;
    return [...filtered].sort((a, b) => {
      const ca = conversationByEmployeeId.get(a.id)?.last.created_at;
      const cb = conversationByEmployeeId.get(b.id)?.last.created_at;
      if (ca && cb) return new Date(cb).getTime() - new Date(ca).getTime();
      if (ca) return -1;
      if (cb) return 1;
      return a.name.localeCompare(b.name);
    });
  }, [employees, search, conversationByEmployeeId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!selectedId && sortedEmployees.length > 0) setSelectedId(sortedEmployees[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sortedEmployees.length]);

  const selectedEmployee = employees.find((e) => e.id === selectedId) ?? null;
  const thread = useMemo(
    () =>
      selectedId
        ? messages
            .filter((m) => (m.sender_employee_id === selectedId && m.recipient_employee_id === meId) || (m.sender_employee_id === meId && m.recipient_employee_id === selectedId))
            .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
        : [],
    [messages, selectedId, meId]
  );

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [thread.length, selectedId]);

  // Mark read whenever the open conversation has unread incoming messages.
  useEffect(() => {
    if (!selectedId) return;
    const hasUnread = thread.some((m) => m.recipient_employee_id === meId && !m.read_at);
    if (!hasUnread) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMessages((prev) =>
      prev.map((m) => (m.sender_employee_id === selectedId && m.recipient_employee_id === meId && !m.read_at ? { ...m, read_at: new Date().toISOString() } : m))
    );
    markConversationRead(selectedId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, thread.length]);

  // 2026-12-24 (load) — pause the inbox channel while the tab is hidden.
  // On return the list is re-fetched once the channel is SUBSCRIBED again,
  // so messages sent or deleted while hidden are caught up AND messages
  // arriving during the catch-up fetch are not dropped (the channel is
  // already live, and the merge below keeps anything newer than the fetch).
  useEffect(() => {
    if (!realtimeActive) needsCatchUpRef.current = true;
  }, [realtimeActive]);

  useEffect(() => {
    if (!realtimeActive) return;
    let firstSubscribe = true;
    const catchUp = () => {
      void getMyDirectMessages()
        .then((rows) => {
          const inserted = liveInsertedRef.current;
          const deleted = liveDeletedRef.current;
          liveInsertedRef.current = new Set();
          liveDeletedRef.current = new Set();
          const clean = rows.filter((r) => !deleted.has(r.id));
          const byId = new Map(clean.map((r) => [r.id, r]));
          setMessages((prev) => {
            const newer = prev.filter((m) => !byId.has(m.id) && !deleted.has(m.id) && inserted.has(m.id));
            return newer.length > 0 ? [...clean, ...newer] : clean;
          });
        })
        .catch(() => {
          /* keep the current list on a failed catch-up */
        });
    };
    const channel = supabase
      .channel(`dm-inbox-${meId}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "direct_messages", filter: `recipient_employee_id=eq.${meId}` },
        ({ new: row }) => {
          const m = row as DirectMessage;
          liveInsertedRef.current.add(m.id);
          setMessages((prev) => (prev.some((p) => p.id === m.id) ? prev : [...prev, m]));
        }
      )
      // "both side deleate" — when the OTHER person unsends a message they
      // sent me, this removes it from my view in real time too, not just on
      // next refresh. Filtering a DELETE event by a non-primary-key column
      // (recipient_employee_id) requires the table's REPLICA IDENTITY to be
      // FULL (set in db/2026-08-14n-...sql) — otherwise Postgres only
      // includes the primary key in the old row and this filter never
      // matches. My OWN deletes are already removed optimistically in
      // handleDelete below, so this only needs to cover the incoming side.
      .on(
        "postgres_changes",
        { event: "DELETE", schema: "public", table: "direct_messages", filter: `recipient_employee_id=eq.${meId}` },
        ({ old: row }) => {
          const id = (row as { id?: string }).id;
          if (id) {
            liveDeletedRef.current.add(id);
            setMessages((prev) => prev.filter((m) => m.id !== id));
          }
        }
      )
      .subscribe((status) => {
        if (status !== "SUBSCRIBED") return;
        if (firstSubscribe) {
          firstSubscribe = false;
          if (!needsCatchUpRef.current) return;
        }
        needsCatchUpRef.current = false;
        catchUp();
      });
    return () => {
      supabase.removeChannel(channel);
    };
  }, [supabase, meId, realtimeActive]);

  function handleDelete(messageId: string) {
    const removed = messages.find((m) => m.id === messageId) ?? null;
    setMessages((prev) => prev.filter((m) => m.id !== messageId));
    startTransition(async () => {
      const result = await deleteMessage(messageId);
      if (result.error) {
        setSendError(result.error);
        if (removed) setMessages((prev) => (prev.some((m) => m.id === removed.id) ? prev : [...prev, removed]));
      }
    });
  }

  function handleSend() {
    if (!selectedId) return;
    if (!body.trim() && !file) return;
    setSendError(null);
    const formData = new FormData();
    formData.set("recipient_employee_id", selectedId);
    formData.set("body", body.trim());
    if (file) formData.set("file", file);
    const sentBody = body;
    const sentFile = file;
    setBody("");
    setFile(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
    startTransition(async () => {
      const result = await sendMessage(formData);
      if (result.error) {
        setSendError(result.error);
        setBody(sentBody);
        setFile(sentFile);
        return;
      }
      if (result.message) setMessages((prev) => [...prev, result.message!]);
    });
  }

  return (
    <div className="flex h-full overflow-hidden rounded-xl border border-slate-200 bg-white">
      {/* Employee list */}
      <div className="flex w-72 shrink-0 flex-col border-r border-slate-200">
        <div className="border-b border-slate-100 p-3">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search people..."
            className="w-full rounded-lg border border-slate-300 bg-slate-50 px-3 py-1.5 text-sm outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500"
          />
        </div>
        <div className="flex-1 overflow-y-auto">
          {sortedEmployees.map((e) => {
            const conv = conversationByEmployeeId.get(e.id);
            const active = e.id === selectedId;
            return (
              <button
                key={e.id}
                type="button"
                onClick={() => setSelectedId(e.id)}
                className={`flex w-full items-center gap-2.5 px-3 py-2.5 text-left transition ${active ? "bg-amber-50" : "hover:bg-slate-50"}`}
              >
                <Avatar name={e.name} photoUrl={e.photo_url} online={onlineIds.has(e.id)} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium text-slate-800">{e.name}</span>
                    {conv && <span className="shrink-0 text-[10px] text-slate-400">{formatTime(conv.last.created_at)}</span>}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs text-slate-400">
                      {conv ? (conv.last.body ?? (conv.last.attachment_name ? `📎 ${conv.last.attachment_name}` : "")) : `${e.role_name} · ${e.company_name}`}
                    </span>
                    {conv && conv.unread > 0 && (
                      <span className="shrink-0 rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-semibold text-white">{conv.unread}</span>
                    )}
                  </div>
                </div>
              </button>
            );
          })}
          {sortedEmployees.length === 0 && <p className="px-3 py-6 text-center text-sm text-slate-400">No employees found.</p>}
        </div>
      </div>

      {/* Thread */}
      <div className="flex flex-1 flex-col">
        {selectedEmployee ? (
          <>
            <div className="flex items-center gap-2.5 border-b border-slate-100 px-4 py-3">
              <Avatar name={selectedEmployee.name} photoUrl={selectedEmployee.photo_url} online={onlineIds.has(selectedEmployee.id)} />
              <div>
                <div className="text-sm font-semibold text-slate-800">{selectedEmployee.name}</div>
                <div className="text-xs text-slate-400">
                  {onlineIds.has(selectedEmployee.id) ? (
                    <span className="text-green-600">● Online</span>
                  ) : (
                    <>
                      {selectedEmployee.role_name} · {selectedEmployee.company_name}
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto bg-slate-50 px-4 py-3">
              {thread.length === 0 && <p className="mt-6 text-center text-sm text-slate-400">No messages yet — say hi 👋</p>}
              <div className="space-y-2">
                {thread.map((m) => {
                  const mine = m.sender_employee_id === meId;
                  const isImage = (m.attachment_mime ?? "").startsWith("image/");
                  return (
                    <div key={m.id} className={`group flex items-center gap-1.5 ${mine ? "justify-end" : "justify-start"}`}>
                      {/* Unsend — sender only, deletes for both sides (see deleteMessage in actions.ts). Hover-revealed so the thread isn't cluttered by default. */}
                      {mine && (
                        <button
                          type="button"
                          onClick={() => handleDelete(m.id)}
                          title="Unsend (deletes for both of you)"
                          className="shrink-0 rounded-full p-1 text-xs text-slate-300 opacity-0 transition hover:bg-slate-200 hover:text-red-600 group-hover:opacity-100"
                        >
                          🗑
                        </button>
                      )}
                      <div
                        className={`max-w-[70%] rounded-2xl px-3 py-2 text-sm shadow-sm ${
                          mine ? "rounded-br-sm bg-amber-500 text-white" : "rounded-bl-sm border border-slate-200 bg-white text-slate-800"
                        }`}
                      >
                        {m.body && <p className="whitespace-pre-line">{m.body}</p>}
                        {m.attachment_name &&
                          (isImage ? (
                            <a href={`/api/message-attachment/${m.id}`} target="_blank" rel="noreferrer">
                              {/* eslint-disable-next-line @next/next/no-img-element -- attachment is a private, gated proxy URL, not eligible for next/image's remote-domain optimization */}
                              <img src={`/api/message-attachment/${m.id}`} alt={m.attachment_name} className="mt-1 max-h-56 rounded-lg" />
                            </a>
                          ) : (
                            <a
                              href={`/api/message-attachment/${m.id}`}
                              target="_blank"
                              rel="noreferrer"
                              className={`mt-1 flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs ${mine ? "bg-amber-600/40" : "bg-slate-100"}`}
                            >
                              📎 <span className="truncate">{m.attachment_name}</span>
                              <span className="opacity-70">({formatBytes(m.attachment_size_bytes)})</span>
                            </a>
                          ))}
                        <div className={`mt-1 text-right text-[10px] ${mine ? "text-amber-100" : "text-slate-400"}`}>{formatTime(m.created_at)}</div>
                      </div>
                    </div>
                  );
                })}
                <div ref={threadEndRef} />
              </div>
            </div>

            <div className="border-t border-slate-100 p-3">
              {sendError && <p className="mb-1.5 text-xs text-red-600">{sendError}</p>}
              {file && (
                <div className="mb-1.5 flex items-center gap-2 rounded-lg bg-slate-100 px-2.5 py-1 text-xs text-slate-600">
                  📎 {file.name}
                  <button type="button" onClick={() => { setFile(null); if (fileInputRef.current) fileInputRef.current.value = ""; }} className="text-slate-400 hover:text-red-600">
                    ✕
                  </button>
                </div>
              )}
              <div className="flex items-end gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  className="hidden"
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  title="Attach a file/photo"
                  className="shrink-0 rounded-lg border border-slate-300 px-2.5 py-2 text-sm text-slate-500 hover:bg-slate-50"
                >
                  📎
                </button>
                <textarea
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      handleSend();
                    }
                  }}
                  rows={1}
                  placeholder="Type a message..."
                  className="flex-1 resize-none rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500"
                />
                <button
                  type="button"
                  onClick={handleSend}
                  disabled={isPending || (!body.trim() && !file)}
                  className="shrink-0 rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-white transition hover:bg-amber-600 disabled:opacity-50"
                >
                  Send
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-slate-400">Pick someone to message.</div>
        )}
      </div>
    </div>
  );
}
