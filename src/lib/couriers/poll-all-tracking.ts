// 2026-12-18 — One tracking poller for every courier staff actually enter:
// FedEx, Aramex, DHL, UPS, Delhivery, Shipglobal and OnPoint.
//
// Before this, only FedEx/Aramex/DHL could be polled (env credentials only).
// Delhivery and UPS relied on push webhooks that were never registered, and
// Shipglobal/OnPoint had no tracking code at all, so those shipments stayed
// "Shipped" forever. This module:
//   • uses each company's saved Account Setup credentials for FedEx/UPS/
//     Aramex/Delhivery (env vars still work as the fallback), and
//   • polls Shipglobal/OnPoint through their public tracking endpoints.
//
// Shared by the daily Vercel cron, the GitHub Actions poll workflow and the
// "Check tracking" buttons on the order page and Track Shipments tab.

import type { createServiceRoleClient } from "@/lib/supabase/server";
import { resolveCourierCredentials } from "@/lib/couriers/credentials";
import { getFedexAccessToken } from "@/lib/couriers/fedex-auth";
import { getUpsAccessToken } from "@/lib/couriers/ups-ship";
import { getAramexClientInfo } from "@/lib/couriers/aramex-tracking";
import { getDhlApiKey } from "@/lib/couriers/dhl-tracking";
import {
  DHL_MAX_PER_RUN,
  applyPolledEvents,
  fetchAramexBatchNormalized,
  fetchDelhiveryBatchNormalized,
  fetchDhlBatchNormalized,
  fetchFedexBatchNormalized,
  fetchOnpointTracking,
  fetchShipglobalTracking,
  fetchUpsTracking,
  pollableFamilyForCourierName,
  type PollableFamily,
  type PolledEvent,
} from "@/lib/couriers/tracking-poll";

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

export type TrackingTarget = {
  awbNo: string;
  /** Free-text courier name from order_shipments / manual entry. */
  courierName: string | null;
  companyId: string;
};

export type TrackingFamilyResult = {
  polled: number;
  matched: number;
  updated: number;
  errors: string[];
};

export type PollTrackingResult = {
  polled: number;
  matched: number;
  updated: number;
  errors: string[];
  byFamily: Partial<Record<PollableFamily, TrackingFamilyResult>>;
};

// Per-run caps so the shared 60s Vercel function never times out — remaining
// pending rows continue on the next run (every 30 minutes). The on-demand
// buttons poll just the rows the user asked for and never hit these caps.
const DEFAULT_CAPS: Record<PollableFamily, number> = {
  fedex: 100,
  aramex: 20,
  dhl: DHL_MAX_PER_RUN,
  ups: 15,
  delhivery: 25,
  shipglobal: 10,
  onpoint: 10,
};

// Smallest/most-stuck couriers first, FedEx last. Without a fixed order, the
// biggest group (FedEx) could use the whole time budget and the other couriers
// never got polled on a run.
const FAMILY_ORDER: PollableFamily[] = ["onpoint", "delhivery", "dhl", "ups", "aramex", "shipglobal", "fedex"];

// Leave headroom inside the route's maxDuration = 60 seconds.
const DEFAULT_TIME_BUDGET_MS = 38_000;

function emptyFamily(): TrackingFamilyResult {
  return { polled: 0, matched: 0, updated: 0, errors: [] };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

async function applyEvents(
  supabase: ServiceClient,
  target: TrackingFamilyResult,
  courierLabel: string,
  events: PolledEvent[]
): Promise<void> {
  if (events.length === 0) return;
  // "OTHER" events (no clear courier status yet) carry nothing to write and
  // would log a row on every poll — only feed real status changes/errors in.
  const useful = events.filter((e) => e.parseError || e.bucket !== "OTHER");
  target.polled += events.length;
  if (useful.length === 0) return;
  const applied = await applyPolledEvents(supabase, courierLabel, useful);
  target.matched += applied.matched;
  target.updated += applied.updated;
}

export async function pollTrackingTargets(
  supabase: ServiceClient,
  targets: TrackingTarget[],
  options: { caps?: Partial<Record<PollableFamily, number>>; timeBudgetMs?: number } = {}
): Promise<PollTrackingResult> {
  const caps = { ...DEFAULT_CAPS, ...(options.caps ?? {}) };
  const deadline = Date.now() + (options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);
  const byFamily: Partial<Record<PollableFamily, TrackingFamilyResult>> = {};
  const result: PollTrackingResult = { polled: 0, matched: 0, updated: 0, errors: [], byFamily };

  // Group by family, then by company (credentials + courier labels are per company).
  const groups = new Map<PollableFamily, Map<string, string[]>>();
  const seen = new Set<string>();
  for (const t of targets) {
    const awb = (t.awbNo ?? "").trim();
    if (!awb) continue;
    const family = pollableFamilyForCourierName(t.courierName);
    if (!family) continue;
    const key = `${family}:${t.companyId}:${awb.toUpperCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const perCompany = groups.get(family) ?? new Map<string, string[]>();
    const awbs = perCompany.get(t.companyId) ?? [];
    if (awbs.length < caps[family]) awbs.push(awb);
    perCompany.set(t.companyId, awbs);
    groups.set(family, perCompany);
  }

  for (const family of FAMILY_ORDER) {
    const perCompany = groups.get(family);
    if (!perCompany) continue;
    const fam = (byFamily[family] = emptyFamily());
    for (const [companyId, awbs] of perCompany) {
      if (awbs.length === 0) continue;
      if (Date.now() >= deadline) {
        fam.errors.push("Time budget reached — remaining rows will continue on the next run.");
        break;
      }
      try {
        if (family === "fedex") {
          const creds = await resolveCourierCredentials(supabase, companyId, "fedex");
          const envClientId = process.env.FEDEX_API_CLIENT_ID;
          const envClientSecret = process.env.FEDEX_API_CLIENT_SECRET;

          const runWith = async (clientId: string | undefined, clientSecret: string | undefined) => {
            const token = await getFedexAccessToken({ clientId, clientSecret });
            for (let i = 0; i < awbs.length; i += 30) {
              if (Date.now() >= deadline) break;
              const batch = awbs.slice(i, i + 30);
              await applyEvents(supabase, fam, "FedEx", await fetchFedexBatchNormalized(token, batch));
            }
          };

          const polledBefore = fam.polled;
          try {
            await runWith(creds.client_id, creds.client_secret);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // A company's saved FedEx app can lose its Track API grant (403
            // FORBIDDEN) while the deployment-level FEDEX_API_* app still
            // works. Retry once with the env app before reporting a failure,
            // but only if we haven't already processed a batch (avoid
            // duplicate work after a mid-run network error).
            const canFallback =
              fam.polled === polledBefore &&
              envClientId &&
              envClientSecret &&
              (creds.client_id !== envClientId || creds.client_secret !== envClientSecret) &&
              /401|403|forbidden|unauthori[sz]ed|credential/i.test(msg);
            if (!canFallback) throw err;
            await runWith(envClientId, envClientSecret);
          }
        } else if (family === "aramex") {
          const creds = await resolveCourierCredentials(supabase, companyId, "aramex");
          const client = getAramexClientInfo({
            userName: creds.username,
            password: creds.password,
            accountNumber: creds.account_number,
            accountPin: creds.account_pin,
            accountEntity: creds.account_entity,
            accountCountryCode: creds.account_country_code,
          });
          for (let i = 0; i < awbs.length; i += 30) {
            if (Date.now() >= deadline) break;
            const batch = awbs.slice(i, i + 30);
            await applyEvents(supabase, fam, "Aramex", await fetchAramexBatchNormalized(client, batch));
          }
        } else if (family === "dhl") {
          const apiKey = getDhlApiKey();
          await applyEvents(supabase, fam, "DHL", await fetchDhlBatchNormalized(apiKey, awbs));
        } else if (family === "delhivery") {
          const creds = await resolveCourierCredentials(supabase, companyId, "delhivery");
          if (!creds.api_token) throw new Error("Delhivery API token is not set (Account Setup or DELHIVERY_API_TOKEN).");
          await applyEvents(supabase, fam, "Delhivery", await fetchDelhiveryBatchNormalized(creds.api_token, awbs));
        } else if (family === "ups") {
          const creds = await resolveCourierCredentials(supabase, companyId, "ups");
          const token = await getUpsAccessToken({ clientId: creds.client_id, clientSecret: creds.client_secret });
          const events = await mapLimit(awbs, 8, (awb) => fetchUpsTracking(token, awb));
          await applyEvents(supabase, fam, "UPS", events);
        } else if (family === "shipglobal") {
          const events = await mapLimit(awbs, 5, (awb) => fetchShipglobalTracking(awb));
          await applyEvents(supabase, fam, "Shipglobal", events);
        } else if (family === "onpoint") {
          const events = await mapLimit(awbs, 5, (awb) => fetchOnpointTracking(awb));
          await applyEvents(supabase, fam, "OnPoint", events);
        }
      } catch (err) {
        fam.errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    result.polled += fam.polled;
    result.matched += fam.matched;
    result.updated += fam.updated;
    result.errors.push(...fam.errors);
  }

  return result;
}

/**
 * Every pending AWB in order_shipments (not yet marked Delivered), with its
 * order's company_id so per-company credentials can be resolved.
 */
export async function loadPendingTrackingTargets(
  supabase: ServiceClient,
  limit = 1000
): Promise<TrackingTarget[]> {
  const { data: pending, error } = await supabase
    .from("order_shipments")
    .select("order_id, awb_no, courier_name")
    .not("awb_no", "is", null)
    .is("delivered_status", null)
    .limit(limit);
  if (error || !pending || pending.length === 0) return [];

  const orderIds = Array.from(new Set(pending.map((p) => p.order_id)));
  const companyByOrder = new Map<string, string>();
  for (let i = 0; i < orderIds.length; i += 100) {
    const chunk = orderIds.slice(i, i + 100);
    const { data: orders } = await supabase.from("orders").select("id, company_id").in("id", chunk);
    for (const o of orders ?? []) companyByOrder.set(o.id, o.company_id);
  }

  const targets: TrackingTarget[] = [];
  for (const p of pending) {
    const companyId = companyByOrder.get(p.order_id);
    if (!companyId || !p.awb_no) continue;
    targets.push({ awbNo: p.awb_no, courierName: p.courier_name, companyId });
  }
  return targets;
}

export async function pollAllPendingTracking(
  supabase: ServiceClient
): Promise<PollTrackingResult> {
  const targets = await loadPendingTrackingTargets(supabase);
  return pollTrackingTargets(supabase, targets);
}
