import Link from "next/link";
import { requireAnyCapability } from "@/lib/auth/require-capability";
import { adminToolTilesFor } from "@/lib/capability-info";
import { NavTile, NavTileGrid } from "@/components/nav-tile";

/**
 * 2026-12-02 — the one page behind the dashboard's single "Admin Tools" tile.
 * The home grid used to give Help Center Admin, Audit Log, Activity Log,
 * Automation Rules, AI Companion Access and the Error Tab a card each, which
 * took most of a column for screens an Admin opens rarely. They now collapse
 * into one card here, and this page lists exactly the ones the signed-in
 * employee is allowed to open (same capability gate as the screens themselves
 * — the page's own requireAnyCapability only stops someone holding NONE of
 * them from landing on an empty grid).
 */
export default async function AdminToolsPage() {
  const employee = await requireAnyCapability(
    "help_center_admin",
    "audit_log_view",
    "automation_admin",
    "companion_admin",
    "error_log_view",
  );
  const tiles = adminToolTilesFor(employee.capabilities);

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">🧰 Admin Tools</h1>
          <p className="mt-1 text-sm text-slate-500">
            Admin-only screens, kept in one place so they don&apos;t take a card each on the dashboard.
          </p>
        </div>
        <Link href="/dashboard" className="shrink-0 text-sm text-slate-500 hover:underline">
          ← Back to Dashboard
        </Link>
      </div>

      <NavTileGrid>
        {tiles.map((tile, i) => (
          <NavTile
            key={`${tile.code}:${tile.href}`}
            href={tile.href}
            icon={tile.icon}
            label={tile.label}
            index={i}
            prefetch={false}
          />
        ))}
      </NavTileGrid>

      {tiles.length === 0 && (
        <p className="text-sm text-slate-500">None of the admin tools are enabled for your role.</p>
      )}
    </div>
  );
}
