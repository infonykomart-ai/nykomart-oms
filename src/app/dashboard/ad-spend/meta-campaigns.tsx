"use client";

// 2026-12-11 — Campaign master (Meta Ads tab). A campaign belongs to one ad
// account and optionally to one store. Ad sets and ads get their own master
// later in the same tab once Meta API sync exists; the spend entry works at
// campaign level today, which is exactly what the employee reads from Ads
// Manager.
import { useActionState } from "react";
import { createCampaign, type MetaActionState } from "./meta-actions";
import type { MetaAccountOption } from "./meta-types";

const EMPTY: MetaActionState = { error: null, success: false, message: "" };

export type CampaignListRow = {
  id: string;
  name: string;
  accountName: string;
  storeName: string;
  status: string;
  objective: string | null;
  currency: string;
  dailyBudget: number | null;
  lifetimeBudget: number | null;
  startDate: string | null;
  endDate: string | null;
  /** Date the campaign was closed (status ARCHIVED + end_date), or null. */
  closedOn: string | null;
};

export function MetaCampaigns({
  accounts,
  stores,
  campaigns,
  canCreate,
}: {
  accounts: MetaAccountOption[];
  stores: { id: string; name: string }[];
  campaigns: CampaignListRow[];
  canCreate: boolean;
}) {
  const [state, action, pending] = useActionState(createCampaign, EMPTY);

  return (
    <div className="space-y-4">
      {canCreate && accounts.length > 0 && (
        <form action={action} className="rounded-xl border border-slate-200 bg-white p-4">
          <h3 className="text-sm font-semibold text-slate-800">New campaign</h3>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="text-xs font-medium text-slate-600">
              Campaign name
              <input name="name" required className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" placeholder="e.g. Winter rugs — USA" />
            </label>
            <label className="text-xs font-medium text-slate-600">
              Ad account
              <select name="ad_account_id" required className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
                <option value="">Choose…</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.currency})</option>)}
              </select>
            </label>
            <label className="text-xs font-medium text-slate-600">
              Store (optional)
              <select name="store_id" className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
                <option value="">Company-wide</option>
                {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
            <label className="text-xs font-medium text-slate-600">
              Objective
              <input name="objective" className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" placeholder="Sales / Traffic / Awareness" />
            </label>
            <label className="text-xs font-medium text-slate-600">
              Budget type
              <select name="budget_type" className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
                <option value="DAILY">Daily</option>
                <option value="LIFETIME">Lifetime</option>
              </select>
            </label>
            <label className="text-xs font-medium text-slate-600">
              Daily budget
              <input name="daily_budget" inputMode="decimal" className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </label>
            <label className="text-xs font-medium text-slate-600">
              Lifetime budget
              <input name="lifetime_budget" inputMode="decimal" className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs font-medium text-slate-600">
                Start
                <input type="date" name="start_date" className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-2 text-sm" />
              </label>
              <label className="text-xs font-medium text-slate-600">
                End
                <input type="date" name="end_date" className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-2 text-sm" />
              </label>
            </div>
          </div>
          <div className="mt-3 flex items-center gap-3">
            <button disabled={pending} className="rounded-lg bg-slate-800 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-900 disabled:opacity-50">
              {pending ? "Saving…" : "Create campaign"}
            </button>
            {state.error && <span className="text-xs text-red-600">{state.error}</span>}
            {state.success && <span className="text-xs text-emerald-700">{state.message}</span>}
          </div>
        </form>
      )}

      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-3 py-2">Campaign</th>
              <th className="px-3 py-2">Ad account</th>
              <th className="px-3 py-2">Store</th>
              <th className="px-3 py-2">Objective</th>
              <th className="px-3 py-2 text-right">Daily budget</th>
              <th className="px-3 py-2 text-right">Lifetime</th>
              <th className="px-3 py-2">Start / End</th>
              <th className="px-3 py-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {campaigns.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-3 py-8 text-center text-sm text-slate-500">
                  No campaign yet. {accounts.length === 0 ? "Add a Meta ad account in the Daily Ad Spend tab first." : "Create the first campaign above."}
                </td>
              </tr>
            ) : (
              campaigns.map((c) => (
                <tr key={c.id} className="border-t border-slate-100">
                  <td className="px-3 py-2 font-medium text-slate-800">{c.name}</td>
                  <td className="px-3 py-2 text-slate-600">{c.accountName}</td>
                  <td className="px-3 py-2 text-slate-600">{c.storeName || "—"}</td>
                  <td className="px-3 py-2 text-slate-600">{c.objective || "—"}</td>
                  <td className="px-3 py-2 text-right text-slate-700">{c.dailyBudget != null ? `${c.currency} ${c.dailyBudget.toFixed(2)}` : "—"}</td>
                  <td className="px-3 py-2 text-right text-slate-700">{c.lifetimeBudget != null ? `${c.currency} ${c.lifetimeBudget.toFixed(2)}` : "—"}</td>
                  <td className="px-3 py-2 text-slate-600">{c.startDate || "—"} → {c.endDate || "—"}</td>
                  <td className="px-3 py-2">
                    {c.closedOn ? (
                      <span className="rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-700">
                        Closed on {c.closedOn}
                      </span>
                    ) : (
                      <span className="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-semibold text-slate-600">{c.status}</span>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
