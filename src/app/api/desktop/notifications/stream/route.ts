// GET /api/desktop/notifications/stream — Server-Sent Events stream of new
// actionable notifications for the authenticated device. Each connection
// streams for up to 25 seconds (serverless-safe) and the client reconnects.
// The desktop app also has a short-interval polling fallback on
// /api/desktop/notifications, so a dropped stream never loses a notification.
import { authenticateDevice } from "@/lib/desktop-tracker/auth";
import { jsonError } from "@/lib/desktop-tracker/http";
import { getPendingNotificationsForDevice } from "@/lib/notifications/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_STREAM_MS = 25_000;
const POLL_MS = 2_000;

export async function GET(request: Request) {
  const auth = await authenticateDevice(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);

  const encoder = new TextEncoder();
  const employeeId = auth.device.employeeId;
  const companyId = auth.device.companyId;
  const signal = request.signal;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sent = new Set<string>();
      const startedAt = Date.now();
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        signal.removeEventListener("abort", close);
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      signal.addEventListener("abort", close);

      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          close();
        }
      };

      send("ready", { ok: true, serverTime: new Date().toISOString() });

      while (!closed && !signal.aborted && Date.now() - startedAt < MAX_STREAM_MS) {
        try {
          const payload = await getPendingNotificationsForDevice(employeeId, companyId);
          const fresh = payload.notifications.filter((n) => !sent.has(n.id));
          for (const n of fresh) sent.add(n.id);
          if (fresh.length > 0) {
            send("notifications", {
              ok: true,
              serverTime: payload.serverTime,
              notifications: fresh,
              settings: payload.settings,
              unreadCount: payload.unreadCount,
              pendingTaskCount: payload.pendingTaskCount,
            });
          } else {
            if (!closed) {
              try {
                controller.enqueue(encoder.encode(": keep-alive\n\n"));
              } catch {
                close();
              }
            }
          }
        } catch {
          // Keep the stream alive; the next tick retries.
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
