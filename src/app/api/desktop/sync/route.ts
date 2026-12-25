// POST /api/desktop/sync — syncs pending events + intervals together and
// returns server acknowledgements. Idempotent by event/interval UUID.
import { NextResponse } from "next/server";
import { authenticateDevice } from "@/lib/desktop-tracker/auth";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";
import {
  ingestEvents,
  ingestIntervals,
  istDateOfEvent,
  markSyncState,
  regenerateDrafts,
} from "@/lib/desktop-tracker/service";
import { todayIST } from "@/lib/attendance/ist-date";
import { MAX_BATCH_EVENTS } from "@/lib/desktop-tracker/types";
import { rebuildWorkBlocksForDay, WORK_BLOCK_REBUILD_INTERVAL_MS } from "@/lib/work-tracer/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = await authenticateDevice(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);
  if (auth.device.status !== "active") {
    return jsonError("Device is not active. Employee consent is required.", 403);
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const events = Array.isArray(parsed.body.events) ? (parsed.body.events as unknown[]) : [];
  const intervals = Array.isArray(parsed.body.intervals) ? (parsed.body.intervals as unknown[]) : [];
  if (events.length > MAX_BATCH_EVENTS) return jsonError(`Batch limit is ${MAX_BATCH_EVENTS} events.`, 413);

  try {
    const eventResult = await ingestEvents(auth.device, events, { skipDraftRebuild: true });
    const intervalResult = await ingestIntervals(auth.device, intervals);

    const dates = new Set<string>(eventResult.affectedDates);
    const today = todayIST();
    for (const raw of intervals) {
      const item = raw as Record<string, unknown>;
      const start = new Date(String(item.startAt ?? ""));
      if (!Number.isNaN(start.getTime())) {
        const d = istDateOfEvent(start.toISOString());
        if (d <= today) dates.add(d);
      }
      const end = item.endAt ? new Date(String(item.endAt)) : null;
      if (end && !Number.isNaN(end.getTime())) {
        const d = istDateOfEvent(end.toISOString());
        if (d <= today) dates.add(d);
      }
    }
    for (const date of dates) {
      await regenerateDrafts(auth.device.employeeId, auth.device.companyId, date);
      // Rebuild unified work blocks as soon as new folder/file/app metadata
      // arrives so Attendance and Admin Work Tracker show fresh blocks.
      await rebuildWorkBlocksForDay(auth.device.employeeId, auth.device.companyId, date, {
        throttleMs: WORK_BLOCK_REBUILD_INTERVAL_MS,
      }).catch((error) =>
        console.error("[desktop] work block rebuild failed:", error)
      );
    }

    const acceptedEvents = eventResult.acceptedEventUuids;
    const lastEventUuid = acceptedEvents[acceptedEvents.length - 1] ?? null;
    const rejectedCount = eventResult.rejected.length + intervalResult.rejected.length;
    const pendingCount =
      typeof parsed.body.pendingEventCount === "number"
        ? Math.max(0, Math.round(parsed.body.pendingEventCount))
        : Math.max(0, events.length - acceptedEvents.length);
    await markSyncState(auth.device.deviceId, {
      pendingCount,
      status: rejectedCount > 0 && acceptedEvents.length === 0 ? "error" : "ok",
      lastEventUuid,
      error: rejectedCount > 0 ? `${rejectedCount} item(s) rejected.` : null,
    });

    return NextResponse.json({
      ok: true,
      serverTime: new Date().toISOString(),
      acceptedEventUuids: acceptedEvents,
      rejected: eventResult.rejected,
      acceptedIntervalUuids: intervalResult.acceptedIntervalUuids,
      rejectedIntervals: intervalResult.rejected,
      affectedDates: Array.from(dates).sort(),
    });
  } catch (error) {
    console.error("[desktop] sync failed", error);
    await markSyncState(auth.device.deviceId, {
      pendingCount: events.length,
      status: "error",
      error: "Sync failed on server.",
    }).catch(() => undefined);
    return jsonError("Could not complete sync.", 500);
  }
}
