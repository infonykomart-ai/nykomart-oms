// Shared courier-tracking fetch + DB-apply plumbing.
//
// 2026-10-26 — lifted out of src/app/api/cron/poll-fedex-tracking/route.ts
// so the order page's "Check tracking now" button can run the EXACT same
// code path as the nightly poll (FedEx / Aramex / DHL are request/response
// APIs with no push webhook, so these three are the pollable couriers).
// Delhivery / UPS / Shiprocket push to us instead — see
// src/app/api/webhooks/courier/*, nothing here applies to them.
//
// The route keeps the scheduling/selection logic (which AWBs are pending,
// batching, DHL's per-run cap); this file owns "ask the courier, normalize
// the answer, then apply it through applyTrackingEvent()" so the two
// callers can never drift.

import {
  applyTrackingEvent,
  logCourierWebhook,
  markCourierWebhookError,
  markCourierWebhookProcessed,
  type TrackingBucket,
} from "@/lib/courier-webhooks/apply-tracking-event";
import {
  fetchAramexTracking,
  bucketFromAramexDescription,
  type AramexClientInfo,
} from "@/lib/couriers/aramex-tracking";
import { fetchDhlTracking, bucketFromDhlStatus } from "@/lib/couriers/dhl-tracking";
import { FEDEX_API_BASE } from "@/lib/couriers/fedex-auth";
import type { createServiceRoleClient } from "@/lib/supabase/server";

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

// DHL has no batch endpoint and a hard 1-call-per-5-seconds rate limit (see
// dhl-tracking.ts's header comment), so it is capped per cron run rather
// than per request. 6 * 5.5s ≈ 33s, leaving headroom inside the cron
// route's 60s maxDuration. Any pending DHL AWBs beyond the cap are picked
// up on the next run.
export const DHL_MAX_PER_RUN = 6;
const DHL_MIN_INTERVAL_MS = 5500;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function bucketFromFedexCode(code: string): TrackingBucket {
  switch (code.toUpperCase()) {
    case "DL":
      return "DELIVERED";
    case "RS":
      return "RTO";
    case "OC":
    case "PU":
    case "AR":
    case "AF":
    case "DP":
    case "IT":
    case "OD":
      return "IN_TRANSIT";
    default:
      return "OTHER"; // CA (cancelled), DE/EA/SE (exceptions) — no clean LOST signal
  }
}

type FedexTrackResult = {
  trackingNumberInfo?: { trackingNumber?: string };
  latestStatusDetail?: { code?: string; description?: string };
  dateAndTimes?: Array<{ type?: string; dateTime?: string }>;
};

async function fetchFedexBatch(accessToken: string, awbNos: string[]): Promise<FedexTrackResult[]> {
  const res = await fetch(`${FEDEX_API_BASE}/track/v1/trackingnumbers`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "X-locale": "en_US",
    },
    body: JSON.stringify({
      includeDetailedScans: false,
      trackingInfo: awbNos.map((n) => ({ trackingNumberInfo: { trackingNumber: n } })),
    }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`FedEx Track API request failed ${res.status}: ${await res.text()}`);
  }
  const data = (await res.json()) as {
    output?: { completeTrackResults?: Array<{ trackResults?: FedexTrackResult[] }> };
  };
  return (data.output?.completeTrackResults ?? []).flatMap((r) => r.trackResults ?? []);
}

// A courier-agnostic shape all three fetchers normalize down to, so the
// DB-writing loop (applyPolledEvents below) is written once. `logPayload`
// is the per-shipment slice of that courier's own response that ends up in
// courier_webhook_log.raw_payload.
export type PolledEvent = {
  awbNo: string | null;
  bucket: TrackingBucket;
  deliveredDate: string | null;
  rawStatusText: string | null;
  logPayload: unknown;
  parseError?: string; // set when the courier's own result couldn't be parsed — logged, never applied
};

export function normalizeFedexResults(results: FedexTrackResult[]): PolledEvent[] {
  return results.map((result) => {
    const awbNo = result.trackingNumberInfo?.trackingNumber ?? null;
    const code = result.latestStatusDetail?.code;
    if (!awbNo || !code) {
      return {
        awbNo,
        bucket: "OTHER" as TrackingBucket,
        deliveredDate: null,
        rawStatusText: null,
        logPayload: result,
        parseError: "Missing trackingNumber or latestStatusDetail.code in FedEx response.",
      };
    }
    const bucket = bucketFromFedexCode(code);
    const deliveredEvent = result.dateAndTimes?.find((d) => d.type === "ACTUAL_DELIVERY");
    const deliveredDate = bucket === "DELIVERED" && deliveredEvent?.dateTime ? deliveredEvent.dateTime.slice(0, 10) : null;
    return { awbNo, bucket, deliveredDate, rawStatusText: result.latestStatusDetail?.description ?? null, logPayload: result };
  });
}

export async function fetchFedexBatchNormalized(accessToken: string, awbNos: string[]): Promise<PolledEvent[]> {
  return normalizeFedexResults(await fetchFedexBatch(accessToken, awbNos));
}

export async function fetchAramexBatchNormalized(client: AramexClientInfo, awbNos: string[]): Promise<PolledEvent[]> {
  const results = await fetchAramexTracking(client, awbNos);
  return results.map((r) => {
    const bucket = bucketFromAramexDescription(r.updateDescription);
    const deliveredDate = bucket === "DELIVERED" && r.updateDateTime ? r.updateDateTime.slice(0, 10) : null;
    return {
      awbNo: r.waybillNumber || null,
      bucket,
      deliveredDate,
      rawStatusText: r.updateDescription,
      logPayload: r,
    };
  });
}

// Only processes the first DHL_MAX_PER_RUN of whatever's passed in — see
// the constant's comment above. The cron route passes its FULL pending list
// (so this runs exactly once per invocation, not once per chunk).
export async function fetchDhlBatchNormalized(apiKey: string, awbNos: string[]): Promise<PolledEvent[]> {
  const toPoll = awbNos.slice(0, DHL_MAX_PER_RUN);
  const events: PolledEvent[] = [];

  for (let i = 0; i < toPoll.length; i++) {
    if (i > 0) await sleep(DHL_MIN_INTERVAL_MS); // DHL's documented minimum spacing between calls
    const awbNo = toPoll[i];
    try {
      const result = await fetchDhlTracking(apiKey, awbNo);
      if (!result.statusCode) {
        // 404 / not-yet-scanned — "nothing to report yet", not a malformed response.
        events.push({ awbNo, bucket: "OTHER", deliveredDate: null, rawStatusText: null, logPayload: result });
        continue;
      }
      const bucket = bucketFromDhlStatus(result.statusCode, result.description);
      const deliveredDate = bucket === "DELIVERED" && result.timestamp ? result.timestamp.slice(0, 10) : null;
      events.push({ awbNo, bucket, deliveredDate, rawStatusText: result.description, logPayload: result });
    } catch (err) {
      events.push({
        awbNo,
        bucket: "OTHER",
        deliveredDate: null,
        rawStatusText: null,
        logPayload: null,
        parseError: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return events;
}

// Writes one batch of already-fetched events through the SAME
// applyTrackingEvent() path the push webhooks use: always log first, then
// apply, then mark the log row processed/errored. Shared by the cron route
// and the order page's on-demand refresh so both leave identical evidence.
export async function applyPolledEvents(
  supabase: ServiceClient,
  courierLabel: string,
  events: PolledEvent[]
): Promise<{ polled: number; matched: number; updated: number }> {
  let polled = 0;
  let matched = 0;
  let updated = 0;

  // 2026-12-18 — process events with a small worker pool. Sequential writes
  // took ~50ms+ per HTTP round-trip to Supabase, which pushed a 150-AWB FedEx
  // batch past the route's 60s limit before the other couriers even started.
  let next = 0;
  async function worker() {
    while (next < events.length) {
      const event = events[next++];
      polled += 1;
      const logId = await logCourierWebhook(supabase, courierLabel, event.awbNo, event.logPayload);

      if (event.parseError || !event.awbNo) {
        await markCourierWebhookError(supabase, logId, event.parseError ?? "Missing AWB in courier response.");
        continue;
      }

      const { matched: didMatch } = await applyTrackingEvent(supabase, {
        awbNo: event.awbNo,
        bucket: event.bucket,
        deliveredDate: event.deliveredDate,
        rawStatusText: event.rawStatusText,
      });

      if (didMatch) {
        matched += 1;
        if (event.bucket === "DELIVERED" || event.bucket === "RTO" || event.bucket === "IN_TRANSIT") updated += 1;
        await markCourierWebhookProcessed(supabase, logId);
      } else {
        await markCourierWebhookError(supabase, logId, `No order_shipments row found for AWB ${event.awbNo}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(10, events.length) }, () => worker()));

  return { polled, matched, updated };
}

// ---------------------------------------------------------------------------
// 2026-12-18 — Tracking for the rest of the couriers staff actually enter:
// Shipglobal, OnPoint, Delhivery (pull API) and UPS (pull API). Before this
// only FedEx/Aramex/DHL could be polled and Delhivery/UPS needed a push
// webhook that was never registered, so those AWBs never updated.
// ---------------------------------------------------------------------------

export type PollableFamily =
  | "fedex"
  | "aramex"
  | "dhl"
  | "ups"
  | "delhivery"
  | "shipglobal"
  | "onpoint";

/** Which pollable courier family a free-text courier_name belongs to. */
export function pollableFamilyForCourierName(courierName: string | null | undefined): PollableFamily | null {
  const name = (courierName ?? "").toLowerCase();
  if (name.includes("shipglobal") || name.includes("ship global")) return "shipglobal";
  if (name.includes("onpoint") || name.includes("on point")) return "onpoint";
  if (name.includes("delhivery") || name.trim() === "delivery") return "delhivery";
  if (name.includes("fedex")) return "fedex";
  if (name.includes("aramex")) return "aramex";
  if (name.includes("dhl")) return "dhl";
  if (name.includes("ups")) return "ups";
  return null;
}

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36";

function classifyStatusText(text: string): TrackingBucket {
  const s = text.toLowerCase();
  if (/return|\brto\b/.test(s)) return "RTO";
  if (/lost|damage/.test(s)) return "LOST";
  // "out for delivery" / "not delivered" contain 'deliver' but are not delivered.
  if (/\bdelivered\b|delivery successful|signed for/.test(s) && !/out for delivery|not delivered|attempted|undeliver/.test(s)) {
    return "DELIVERED";
  }
  return "OTHER";
}

// --- Shipglobal public tracking endpoint (used by shipglobal.in/tracking).
// GET https://app.shipglobal.in/api/tracking/{awb} returns
// { success, data: { awbInfo: { awb_status, ... }, awbEvents: [{ awb_history_datetime, awb_history_location, awb_history_comment }] } }.
const SHIPGLOBAL_TRACK_BASE = process.env.SHIPGLOBAL_TRACKING_BASE_URL || "https://app.shipglobal.in/api/tracking";

export async function fetchShipglobalTracking(awbNo: string): Promise<PolledEvent> {
  try {
    const res = await fetch(`${SHIPGLOBAL_TRACK_BASE}/${encodeURIComponent(awbNo)}`, {
      headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      return {
        awbNo,
        bucket: "OTHER",
        deliveredDate: null,
        rawStatusText: null,
        logPayload: { status: res.status, body: (await res.text()).slice(0, 300) },
        parseError: `Shipglobal tracking request failed ${res.status}`,
      };
    }
    const data = (await res.json()) as {
      success?: boolean;
      data?: {
        awbInfo?: { awb_status?: string | null; awb_number?: string | null };
        awbEvents?: Array<{ awb_history_datetime?: string | null; awb_history_location?: string | null; awb_history_comment?: string | null }>;
      };
    };
    const events = data.data?.awbEvents ?? [];
    const latest = events[0];
    const statusText = data.data?.awbInfo?.awb_status ?? latest?.awb_history_comment ?? null;
    if (!data.success || (!statusText && events.length === 0)) {
      return { awbNo, bucket: "OTHER", deliveredDate: null, rawStatusText: null, logPayload: data };
    }
    const bucket = classifyStatusText(statusText ?? "") !== "OTHER"
      ? classifyStatusText(statusText ?? "")
      : classifyStatusText(events.map((e) => e.awb_history_comment ?? "").join(" | "));
    let deliveredDate: string | null = null;
    if (bucket === "DELIVERED") {
      const deliveredEvent = events.find((e) => classifyStatusText(e.awb_history_comment ?? "") === "DELIVERED");
      deliveredDate = deliveredEvent?.awb_history_datetime?.slice(0, 10) ?? latest?.awb_history_datetime?.slice(0, 10) ?? null;
    }
    return {
      awbNo,
      bucket: bucket === "OTHER" ? "IN_TRANSIT" : bucket,
      deliveredDate,
      rawStatusText: statusText,
      logPayload: data,
    };
  } catch (err) {
    return {
      awbNo,
      bucket: "OTHER",
      deliveredDate: null,
      rawStatusText: null,
      logPayload: null,
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

// --- OnPoint public tracking (the same POST onpoint.in/tracking uses).
// Needs the page's CSRF token + session cookie, then returns JSON:
// { shipment: { ShipmentDataDetails: [...], ShipmentCurrentStatusDetails: [...], ShipmentHistoryDetails: [...] } }.
const ONPOINT_TRACK_URL = process.env.ONPOINT_TRACKING_URL || "https://onpoint.in/tracking";

export async function fetchOnpointTracking(awbNo: string): Promise<PolledEvent> {
  try {
    const pageRes = await fetch(ONPOINT_TRACK_URL, {
      headers: { "User-Agent": BROWSER_UA, Accept: "text/html" },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!pageRes.ok) {
      return {
        awbNo,
        bucket: "OTHER",
        deliveredDate: null,
        rawStatusText: null,
        logPayload: { status: pageRes.status },
        parseError: `OnPoint tracking page failed ${pageRes.status}`,
      };
    }
    const html = await pageRes.text();
    const token =
      html.match(/name="csrf-token"\s+content="([^"]+)"/)?.[1] ??
      html.match(/name="_token"\s+value="([^"]+)"/)?.[1] ??
      "";
    const setCookies =
      typeof pageRes.headers.getSetCookie === "function"
        ? pageRes.headers.getSetCookie()
        : pageRes.headers.get("set-cookie")
          ? [pageRes.headers.get("set-cookie") as string]
          : [];
    const cookie = setCookies.map((c) => c.split(";")[0]).filter(Boolean).join("; ");

    const body = new URLSearchParams({ tracking_number: awbNo, _token: token });
    const res = await fetch(ONPOINT_TRACK_URL, {
      method: "POST",
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
        Referer: ONPOINT_TRACK_URL,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body.toString(),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    const textBody = await res.text();
    if (!res.ok) {
      return {
        awbNo,
        bucket: "OTHER",
        deliveredDate: null,
        rawStatusText: null,
        logPayload: { status: res.status, body: textBody.slice(0, 300) },
        parseError: `OnPoint tracking request failed ${res.status}`,
      };
    }
    let data: {
      shipment?: {
        ShipmentDataDetails?: Array<{ PacketStatus?: string | null; Message?: string | null }>;
        ShipmentCurrentStatusDetails?: Array<{ PacketStatus?: string | null }>;
        ShipmentHistoryDetails?: Array<{ StatusDate?: string | null; StatusTime?: string | null; StatusDetail?: string | null; Location?: string | null }>;
      };
    };
    try {
      data = JSON.parse(textBody);
    } catch {
      return {
        awbNo,
        bucket: "OTHER",
        deliveredDate: null,
        rawStatusText: null,
        logPayload: textBody.slice(0, 300),
        parseError: "OnPoint tracking returned non-JSON response.",
      };
    }
    const shipment = data.shipment;
    const details = shipment?.ShipmentDataDetails?.[0];
    const current = shipment?.ShipmentCurrentStatusDetails?.[0];
    const history = shipment?.ShipmentHistoryDetails ?? [];
    const statusText = current?.PacketStatus ?? details?.PacketStatus ?? history[0]?.StatusDetail ?? null;
    if (!shipment || !details || (!statusText && history.length === 0)) {
      return { awbNo, bucket: "OTHER", deliveredDate: null, rawStatusText: null, logPayload: data };
    }
    let bucket = classifyStatusText(statusText ?? "");
    if (bucket === "OTHER") {
      bucket = classifyStatusText(`${details.PacketStatus ?? ""} ${details.Message ?? ""} ${history.map((h) => h.StatusDetail ?? "").join(" | ")}`);
    }
    let deliveredDate: string | null = null;
    if (bucket === "DELIVERED") {
      const deliveredScan = history.find((h) => classifyStatusText(h.StatusDetail ?? "") === "DELIVERED") ?? history[0];
      if (deliveredScan?.StatusDate) {
        const parsed = new Date(deliveredScan.StatusDate);
        if (!Number.isNaN(parsed.getTime())) deliveredDate = parsed.toISOString().slice(0, 10);
      }
    }
    // OnPoint's ShipmentDataDetails.Message is always "AWB No Found." even for
    // valid parcels (the real status is PacketStatus / CurrentStatus, e.g.
    // "INTRANSIT" or "EXPECTED ARRIVAL ..."). Never treat that message as
    // "no tracking" — if the shipment block exists, it is at least in transit.
    return {
      awbNo,
      bucket: bucket !== "OTHER" ? bucket : "IN_TRANSIT",
      deliveredDate,
      rawStatusText: statusText,
      logPayload: data,
    };
  } catch (err) {
    return {
      awbNo,
      bucket: "OTHER",
      deliveredDate: null,
      rawStatusText: null,
      logPayload: null,
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

// --- Delhivery pull tracking API (documented B2C endpoint). One request can
// carry up to 50 comma-separated waybills.
const DELHIVERY_TRACK_BASE = process.env.DELHIVERY_API_BASE_URL || "https://track.delhivery.com";

export async function fetchDelhiveryBatchNormalized(token: string, awbNos: string[]): Promise<PolledEvent[]> {
  const requested = Array.from(new Set(awbNos.filter(Boolean)));
  const out: PolledEvent[] = [];
  for (let i = 0; i < requested.length; i += 50) {
    const chunk = requested.slice(i, i + 50);
    try {
      const res = await fetch(`${DELHIVERY_TRACK_BASE}/api/v1/packages/json/?waybill=${encodeURIComponent(chunk.join(","))}`, {
        headers: { Authorization: `Token ${token}`, Accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(12_000),
      });
      const text = await res.text();
      if (!res.ok) {
        for (const awb of chunk) out.push({ awbNo: awb, bucket: "OTHER", deliveredDate: null, rawStatusText: null, logPayload: { status: res.status, body: text.slice(0, 300) }, parseError: `Delhivery tracking failed ${res.status}` });
        continue;
      }
      let data: { ShipmentData?: Array<{ Shipment?: { AWB?: string; Status?: { Status?: string | null; StatusType?: string | null; StatusDateTime?: string | null } } }> };
      try {
        data = JSON.parse(text);
      } catch {
        for (const awb of chunk) out.push({ awbNo: awb, bucket: "OTHER", deliveredDate: null, rawStatusText: null, logPayload: text.slice(0, 300), parseError: "Delhivery tracking returned non-JSON response." });
        continue;
      }
      const byAwb = new Map<string, { Status?: { Status?: string | null; StatusType?: string | null; StatusDateTime?: string | null } }>();
      for (const row of data.ShipmentData ?? []) {
        const s = row.Shipment;
        if (s?.AWB) byAwb.set(s.AWB.toUpperCase(), s);
      }
      for (const awb of chunk) {
        const s = byAwb.get(awb.toUpperCase());
        if (!s?.Status) {
          out.push({ awbNo: awb, bucket: "OTHER", deliveredDate: null, rawStatusText: null, logPayload: data });
          continue;
        }
        const type = (s.Status.StatusType ?? "").toUpperCase();
        let bucket: TrackingBucket = "OTHER";
        if (type === "DL") bucket = "DELIVERED";
        else if (type === "RT") bucket = "RTO";
        else if (type === "UD") bucket = "IN_TRANSIT";
        else bucket = classifyStatusText(s.Status.Status ?? "");
        const deliveredDate = bucket === "DELIVERED" && s.Status.StatusDateTime ? s.Status.StatusDateTime.slice(0, 10) : null;
        out.push({ awbNo: awb, bucket, deliveredDate, rawStatusText: s.Status.Status ?? null, logPayload: s });
      }
    } catch (err) {
      for (const awb of chunk) out.push({ awbNo: awb, bucket: "OTHER", deliveredDate: null, rawStatusText: null, logPayload: null, parseError: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

// --- UPS Tracking API (OAuth client_credentials token from ups-ship.ts).
const UPS_TRACK_BASE = process.env.UPS_API_BASE_URL || "https://onlinetools.ups.com";

type UpsActivity = {
  status?: { type?: string; code?: string; description?: string; simplifiedTextDescription?: string };
  date?: string;
};
type UpsPackage = {
  trackingNumber?: string;
  activity?: UpsActivity[];
  deliveryDate?: Array<{ type?: string; date?: string }>;
};
function upsDate(yyyymmdd: string | undefined): string | null {
  if (!yyyymmdd || yyyymmdd.length !== 8) return null;
  return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
}

export async function fetchUpsTracking(accessToken: string, awbNo: string): Promise<PolledEvent> {
  try {
    const res = await fetch(`${UPS_TRACK_BASE}/api/track/v1/details/${encodeURIComponent(awbNo)}?locale=en_US&returnSignature=false`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        transId: crypto.randomUUID(),
        transactionSrc: "NYKOMART-OMS",
        Accept: "application/json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok) {
      return { awbNo, bucket: "OTHER", deliveredDate: null, rawStatusText: null, logPayload: { status: res.status, body: text.slice(0, 300) }, parseError: `UPS tracking failed ${res.status}` };
    }
    let data: { trackResponse?: { shipment?: Array<{ package?: UpsPackage[] }> } };
    try {
      data = JSON.parse(text);
    } catch {
      return { awbNo, bucket: "OTHER", deliveredDate: null, rawStatusText: null, logPayload: text.slice(0, 300), parseError: "UPS tracking returned non-JSON response." };
    }
    const pkg = data.trackResponse?.shipment?.[0]?.package?.[0];
    const latest = pkg?.activity?.[0];
    if (!pkg || !latest?.status) {
      return { awbNo, bucket: "OTHER", deliveredDate: null, rawStatusText: null, logPayload: data };
    }
    const type = (latest.status.type ?? "").toUpperCase();
    const desc = latest.status.description ?? latest.status.simplifiedTextDescription ?? "";
    let bucket: TrackingBucket = "OTHER";
    if (type === "D") bucket = "DELIVERED";
    else if (type === "RS" || type === "RTO" || /return/.test(desc.toLowerCase())) bucket = "RTO";
    else if (type === "I" || type === "P" || type === "M" || type === "MV" || type === "O") bucket = "IN_TRANSIT";
    else bucket = classifyStatusText(desc);
    const deliveredDate =
      bucket === "DELIVERED"
        ? upsDate(pkg.deliveryDate?.find((d) => d.type === "DEL" || d.type === "D")?.date) ?? upsDate(latest.date)
        : null;
    return { awbNo, bucket, deliveredDate, rawStatusText: desc || null, logPayload: pkg };
  } catch (err) {
    return { awbNo, bucket: "OTHER", deliveredDate: null, rawStatusText: null, logPayload: null, parseError: err instanceof Error ? err.message : String(err) };
  }
}
