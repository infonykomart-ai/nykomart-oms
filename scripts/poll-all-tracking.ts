// One-off/manual runner for the shared tracking poller.
// Usage (from repo root):
//   node --import tsx --env-file=.env.local scripts/poll-all-tracking.ts
// Uses the same code path as /api/cron/poll-fedex-tracking and the on-demand
// "Check tracking" buttons. Local .env.local needs SUPABASE_SERVICE_ROLE_KEY,
// NEXT_PUBLIC_SUPABASE_URL and ENCRYPTION_KEY (to read Account Setup creds).
import { createClient } from "@supabase/supabase-js";
import { pollTrackingTargets, loadPendingTrackingTargets } from "../src/lib/couriers/poll-all-tracking";

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing");
  const supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const client = supabase as unknown as Parameters<typeof pollTrackingTargets>[0];

  const targets = await loadPendingTrackingTargets(client);
  console.log(`pending AWB targets: ${targets.length}`);
  const result = await pollTrackingTargets(client, targets);
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
