// Courier POLLING cron — FedEx, Aramex, AND DHL share this one job. All
// three are request/response-only APIs (no push webhook available),
// unlike Delhivery/UPS/Shiprocket which POST to us — see
// src/app/api/webhooks/courier/delhivery and .../ups and .../shiprocket
// for those.
//
// WHY ONE FILE FOR THREE COURIERS (important, don't split this back out
// without reading this first): Vercel's Hobby plan hard-caps a project at
// 2 cron jobs total in vercel.json — see the batch46 postmortem in this
// project's own notes for the full story, but the short version is that
// exceeding Hobby's cron limits doesn't fail loudly, it silently blocks
// EVERY future deployment from being created at all, which is a brutal
// thing to debug. This project already spends both cron slots
// (sync-orders + this one), so every courier needing polling (rather than
// a webhook) gets folded into THIS route rather than getting its own
// vercel.json entry. Kept the historical filename/route path
// (poll-fedex-tracking) rather than renaming to something more generic —
// a rename would leave an orphaned old route file that the manual
// GitHub-upload workflow can't delete (add/replace only), same class of
// cleanup debt as the stale webapp/ folder — not worth it for a filename.
//
// FedEx: researched before building — FedEx's true push mechanism
// ("Advanced Integrated Visibility" tracking-number subscription) exists
// but requires FedEx account-rep approval and its payload schema isn't
// publicly documented. FedEx's self-serve "Track API"
// (developer.fedex.com) is polling-only. OAuth2 client_credentials +
// Track API docs: https://developer.fedex.com/api/en-us/catalog/track.html
//
// Aramex: the user uploaded Aramex's own official WSDL kit (Rate/Location/
// Tracking/Shipping SOAP services + client SDK samples) — nothing in it
// describes a webhook/callback mechanism, only request/response SOAP
// calls, so this is polling too. Full detail on the SOAP request/response
// shape, auth, and the (unconfirmed) status-code mapping lives in
// src/lib/couriers/aramex-tracking.ts's header comment.
//
// DHL: researched from DHL's own public docs (developer.dhl.com) — no
// docs were uploaded for this one. Uses the "Unified Tracking API", which
// DHL documents as covering all their divisions (Express, eCommerce,
// Freight, Global Forwarding, Post & Parcel Germany, Supply Chain) behind
// one endpoint. IMPORTANT CAVEAT specific to DHL: this API has NO batch
// endpoint (one trackingNumber per request) and a hard rate limit (250
// calls/day, 1 call per 5 seconds) — see src/lib/couriers/dhl-tracking.ts's
// header comment for the full explanation and DHL_MAX_PER_RUN below for
// how that's bounded to fit inside this route's shared 60s maxDuration.
//
// All three couriers run independently per request — one being
// unconfigured or erroring never blocks the others; each courier's
// result/error is reported under its own key in the response JSON.
//
// SECURITY: same bearer-token pattern as sync-orders — only callable with
// `Authorization: Bearer $CRON_SECRET`.

import { NextRequest, NextResponse } from "next/server";
import { isTrackingCronAuthorized } from "@/lib/auth/cron-auth";
import { createServiceRoleClient } from "@/lib/supabase/server";
// 2026-12-18 — one shared poller for EVERY courier staff enter: FedEx,
// Aramex, DHL, UPS, Delhivery, Shipglobal and OnPoint, using each company's
// saved Account Setup credentials where available. The per-courier fetchers
// live in src/lib/couriers/tracking-poll.ts.
// 2026-10-24 — the two daily Telegram digests ride along with this 03:00 UTC
// (08:30 IST) job. vercel.json has no free cron slot (see the Hobby-cap note at
// the top of this file), so a separate schedule was not an option; calling the
// shared runners here is what actually STARTS them. Both are best-effort: a
// digest failure is reported under `digests` and never fails the courier poll.
// Set TRACKING_DIGESTS=off once an external scheduler hits
// /api/cron/leave-digest and /api/cron/overdue-digest directly, so the same
// message is not sent twice a day.
import { runLeaveDigest } from "@/lib/leave/digest-run";
import { runOverdueDigest } from "@/lib/parties/overdue-digest";
import { pollAllPendingTracking } from "@/lib/couriers/poll-all-tracking";

export const maxDuration = 60;

export async function GET(req: NextRequest) {
  if (!isTrackingCronAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabase = createServiceRoleClient();
  const results: Record<string, unknown> = {};

  try {
    results.tracking = await pollAllPendingTracking(supabase);
  } catch (err) {
    results.tracking = { error: err instanceof Error ? err.message : String(err) };
  }

  // Daily digests LAST, after every courier has had its turn: a slow Telegram
  // call must never delay tracking, and a digest error must never mark the
  // tracking run as failed (a scheduler retry would re-poll everything).
  // 2026-12-18 — the Vercel Pro cron now calls this route every 15 minutes
  // (vercel.json), so digests run only on the first run of the 03:00 UTC
  // (08:30 IST) slot. Every other run skips digests so the poll finishes
  // inside the function's 60s limit. ?digests=off (GitHub backup workflow)
  // still forces them off.
  const now = new Date();
  const isDailyDigestSlot = now.getUTCHours() === 3 && now.getUTCMinutes() < 15;
  const skipDigests =
    req.nextUrl.searchParams.get("digests") === "off" ||
    !isDailyDigestSlot ||
    String(process.env.TRACKING_DIGESTS ?? "").toLowerCase() === "off";
  if (!skipDigests) {
    const digests: Record<string, unknown> = {};
    try {
      const leave = await runLeaveDigest(supabase);
      digests.leave = leave.error
        ? { error: leave.error }
        : { sent: leave.sent, onLeave: leave.onLeaveCount, wouldSendTo: leave.wouldSendTo, note: leave.note, failed: leave.failed };
    } catch (err) {
      digests.leave = { error: err instanceof Error ? err.message : String(err) };
    }
    try {
      // skipEmpty: a "nothing overdue" message every morning is noise — the
      // Ageing report still shows the zero state.
      const overdue = await runOverdueDigest(supabase, { skipEmpty: true });
      digests.overdue = overdue.error
        ? { error: overdue.error }
        : { sent: overdue.sent, overdue: overdue.overdue, skipped: overdue.skipped, note: overdue.note, failed: overdue.failed };
    } catch (err) {
      digests.overdue = { error: err instanceof Error ? err.message : String(err) };
    }
    results.digests = digests;
  }

  return NextResponse.json(results);
}
