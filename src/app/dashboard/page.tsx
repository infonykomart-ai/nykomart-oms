import { getAuthedEmployee } from "@/lib/auth/require-capability";
import { launcherTilesFor } from "@/lib/capability-info";
import { NavTile, NavTileGrid } from "@/components/nav-tile";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { checkSchemaStatus } from "@/lib/db/schema-status";
import { SchemaHealthCard } from "@/components/schema-health-card";
import { unstable_cache } from "next/cache";

// 2026-12-23 (speed) — the schema probe fires ~20 small queries on every
// Admin/MD home load although migrations only change when someone runs SQL.
// Cached for 5 minutes so the landing page does not wait on them each time.
const getCachedSchemaStatus = unstable_cache(
  async () => checkSchemaStatus(createServiceRoleClient()),
  ["dashboard-schema-status"],
  { revalidate: 300 }
);

/**
 * Post-login landing view — a work-summary tile grid of everything the
 * signed-in employee's role can do, one tile per capability. Direct answer
 * to the user's ask: "login karne se pahle work report show honi chahiye
 * sabhi work ki jo uske pass allot hai". Per-module summary counts (e.g.
 * "3 pending approvals") get added module-by-module as each one is built —
 * this shell is the professional landing surface they attach to.
 */
export default async function DashboardHome() {
  const employee = await getAuthedEmployee();
  // 2026-12-02 — grouped launcher: the admin tools (Help Centre, Audit Log,
  // Automation, AI Companion, Error Tab) are ONE "Admin Tools" card here
  // instead of five, at the owner's request. /dashboard/admin-tools lists them.
  const tiles = launcherTilesFor(employee.capabilities);

  // 2026-10-21 — "admin ko dikhta nahi ki kaunsi migration abhi bhi pending
  // hai": a pending SQL file degrades features through tolerant column
  // fallbacks instead of erroring, so an Admin-only card on the landing page
  // is the one place that surfaces it proactively. Admin/MD only (same
  // permissions_admin gate the audit stamps on Document Entry use), and it
  // probes existence only — see src/lib/db/schema-status.ts.
  const schemaStatus = employee.capabilities.includes("permissions_admin")
    ? await getCachedSchemaStatus()
    : null;

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-slate-900">
          Welcome, {employee.name.split(" ")[0]}
        </h1>
      </div>

      {schemaStatus && <SchemaHealthCard status={schemaStatus} />}

      <NavTileGrid>
        {tiles.map((tile, i) => (
          <NavTile
            key={`${tile.code}:${tile.href}`}
            href={tile.href}
            icon={tile.icon}
            label={tile.label}
            index={i}
            // 2026-08-25: same fix as dashboard-sidebar.tsx's tiles, and the
            // one actually missed on the first pass — THIS is the /dashboard
            // route itself, so its own ~20-30 module cards were still
            // auto-prefetching (full layout+page data per card) on every
            // single dashboard load even after the sidebar was fixed. Live
            // Chrome re-test after that first fix showed the identical
            // request storm/503s, unchanged — this grid was the other half
            // of it.
            prefetch={false}
          />
        ))}
      </NavTileGrid>

      {tiles.length === 0 && (
        <p className="text-sm text-slate-500">
          No capabilities have been assigned to your role yet — please contact an Admin.
        </p>
      )}
    </div>
  );
}
