// POST /api/desktop/events — batched desktop observations.
import { NextResponse } from "next/server";
import { authenticateDevice } from "@/lib/desktop-tracker/auth";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";
import { ingestEvents, markSyncState } from "@/lib/desktop-tracker/service";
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
  const events = parsed.body.events;
  if (!Array.isArray(events)) return jsonError("events must be an array.", 400);
  if (events.length > MAX_BATCH_EVENTS) {
    return jsonError(`Batch limit is ${MAX_BATCH_EVENTS} events.`, 413);
  }

  try {
    const result = await ingestEvents(auth.device, events);
    for (const date of result.affectedDates) {
      await rebuildWorkBlocksForDay(auth.device.employeeId, auth.device.companyId, date, {
        throttleMs: WORK_BLOCK_REBUILD_INTERVAL_MS,
      }).catch((error) =>
        console.error("[desktop] work block rebuild failed:", error)
      );
    }
    const pending =
      typeof parsed.body.pendingEventCount === "number"
        ? Math.max(0, Math.round(parsed.body.pendingEventCount))
        : Math.max(0, events.length - result.acceptedEventUuids.length);
    const lastAccepted = result.acceptedEventUuids[result.acceptedEventUuids.length - 1] ?? null;
    await markSyncState(auth.device.deviceId, {
      pendingCount: pending,
      status: result.rejected.length > 0 && result.acceptedEventUuids.length === 0 ? "error" : "ok",
      lastEventUuid: lastAccepted,
      error: result.rejected.length > 0 ? `${result.rejected.length} event(s) rejected.` : null,
    });
    return NextResponse.json({
      ok: true,
      acceptedEventUuids: result.acceptedEventUuids,
      rejected: result.rejected,
      affectedDates: result.affectedDates,
    });
  } catch (error) {
    console.error("[desktop] events ingest failed", error);
    await markSyncState(auth.device.deviceId, {
      pendingCount: events.length,
      status: "error",
      error: "Event ingestion failed.",
    }).catch(() => undefined);
    return jsonError("Could not store events.", 500);
  }
}
