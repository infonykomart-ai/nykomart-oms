// 2026-12-11 — Meta Ads dashboard tab (server component).
//
// 2026-12-12 — every card is a SUM of APPROVED entries only (draft,
// submitted and rejected spend never enters the official totals); pending
// spend gets its own small line under the cards.
// 2026-12-12b — the old OMS-attributed ROAS/CPA cards are gone. They read
// from ad_order_attributions (empty, no write path), so they only ever
// showed blank. The store-wise table below is the one ROAS/CPA view: it
// uses ALL orders of each store against approved spend — not
// ad-attributed orders. One number set, one place.
import { fmtCompact, fmtInr, fmtNum, formatUnconvertedSpend, type SpendTotals } from "@/lib/meta-ads/spend-rules";

export type MetaDailyPoint = { date: string; totalInr: number; spendInr: number };

export type MetaCampaignSummary = {
  campaignId: string;
  name: string;
  totalInr: number;
  impressions: number;
  clicks: number;
  entries: number;
};

export type MetaStoreRoasViewRow = {
  storeId: string | null;
  storeName: string;
  orders: number;
  revenueUsd: number;
  revenueInr: number | null;
  approvedSpendInr: number;
  roas: number | null;
  cpa: number | null;
};

function Card({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-3">
      <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-1 text-lg font-bold text-slate-900">{value}</p>
      {hint && <p className="mt-0.5 text-[11px] text-slate-400">{hint}</p>}
    </div>
  );
}

export function MetaDashboard({
  totals,
  pendingTotals,
  daily,
  campaigns,
  from,
  to,
  storeRoas,
  revenueUsdToInr,
}: {
  totals: SpendTotals;
  pendingTotals?: SpendTotals;
  daily: MetaDailyPoint[];
  campaigns: MetaCampaignSummary[];
  from: string;
  to: string;
  /** 2026-12-12 — per-store OMS orders vs approved Meta spend. */
  storeRoas?: MetaStoreRoasViewRow[];
  revenueUsdToInr?: number | null;
}) {
  const peak = daily.reduce((m, d) => Math.max(m, d.totalInr), 0);
  // Table total row — same rows, same period, so the overall ROAS/CPA can
  // never disagree with the per-store lines above it.
  const tableOrders = storeRoas?.reduce((s, r) => s + r.orders, 0) ?? 0;
  const tableRevenueUsd = storeRoas?.reduce((s, r) => s + r.revenueUsd, 0) ?? 0;
  const tableRevenueInr =
    storeRoas && storeRoas.every((r) => r.revenueInr != null)
      ? storeRoas.reduce((s, r) => s + (r.revenueInr ?? 0), 0)
      : null;
  const tableSpendInr = storeRoas?.reduce((s, r) => s + r.approvedSpendInr, 0) ?? 0;
  const tableRoas = tableRevenueInr != null && tableSpendInr > 0 ? tableRevenueInr / tableSpendInr : null;
  const tableCpa = tableSpendInr > 0 && tableOrders > 0 ? tableSpendInr / tableOrders : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-800">
          Meta Ads dashboard · {from} → {to}
        </h2>
        <span className="text-[11px] text-slate-500">
          Source: approved saved entries only. No Meta API connected yet.
        </span>
      </div>

      {pendingTotals && pendingTotals.totalInr > 0 && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Pending approval — not counted in the totals above:{" "}
          <b>{fmtInr(pendingTotals.totalInr)}</b> total cost (spend {fmtInr(pendingTotals.spendInr)} +
          tax {fmtInr(pendingTotals.taxInr)}).
        </p>
      )}

      {(totals.unconverted.length > 0 || pendingTotals?.unconverted.length) && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          ⚠ Some Meta spend has no INR amount stored (rate missing at save time), so it is <b>NOT</b> in the
          INR totals or ROAS above:{" "}
          {totals.unconverted.length > 0 && (
            <>
              approved spend <b>{formatUnconvertedSpend(totals.unconverted)}</b>
              {pendingTotals?.unconverted.length ? " · " : ""}
            </>
          )}
          {pendingTotals?.unconverted.length ? (
            <>pending spend <b>{formatUnconvertedSpend(pendingTotals.unconverted)}</b></>
          ) : null}{" "}
          — open the entry, type the rate (1 {totals.unconverted[0]?.currency ?? pendingTotals?.unconverted[0]?.currency ?? ""} = ? INR), save and approve it again so it counts.
        </p>
      )}

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Card label="Ad spend (base)" value={fmtInr(totals.spendInr)} hint="Before tax" />
        <Card label="Tax" value={fmtInr(totals.taxInr)} hint="Kept separate from spend" />
        <Card label="Total advertising cost" value={fmtInr(totals.totalInr)} hint="Spend + tax" />
        <Card label="Meta purchases" value={fmtNum(totals.metaPurchases)} hint="Meta's own reported figure" />
        <Card label="Impressions" value={fmtCompact(totals.impressions)} />
        <Card label="Reach" value={fmtCompact(totals.reach)} />
        <Card label="Clicks / link clicks" value={`${fmtNum(totals.clicks)} / ${fmtNum(totals.linkClicks)}`} />
        <Card label="CTR / CPC / CPM" value={`${totals.ctr != null ? `${totals.ctr}%` : "—"} / ${totals.cpc != null ? fmtInr(totals.cpc) : "—"} / ${totals.cpm != null ? fmtInr(totals.cpm) : "—"}`} />
        <Card label="Estimated CPA (Meta)" value={totals.cpa != null ? fmtInr(totals.cpa) : "—"} hint="Uses Meta purchases, not OMS orders" />
      </div>

      {storeRoas ? (
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h3 className="text-sm font-semibold text-slate-800">Store-wise ROAS &amp; CPA — all store orders vs approved Meta spend</h3>
          <p className="mt-1 text-[11px] font-medium text-amber-900">
            This uses ALL orders of the store in this period — not ad-attributed orders. OMS has no click or
            UTM marker on orders, so no order is marked as brought by an ad. Read it as store income against
            ad spend, not as ad credit per order.
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            Orders are joined to spend by store and effective date (PO date, fallback order date) for{" "}
            {from} → {to}. A multi-part PO (1/2, 2/2) counts as one order. Revenue = order value (USD)
            {revenueUsdToInr != null
              ? ` × ₹${revenueUsdToInr.toLocaleString("en-IN", { maximumFractionDigits: 2 })} (live rate).`
              : " — live USD→INR rate unavailable, ROAS is blank until a rate loads."}{" "}
            Spend counts APPROVED entries only; company-wide campaigns have no store, so they sit in their own row.
          </p>
          {storeRoas.length === 0 ? (
            <p className="mt-3 text-sm text-slate-500">No approved Meta spend and no store orders in this period yet.</p>
          ) : (
            <table className="mt-3 w-full text-[11px]">
              <thead>
                <tr className="text-left text-slate-500">
                  <th className="py-1">Store</th>
                  <th className="py-1 text-right">All store orders</th>
                  <th className="py-1 text-right">Revenue (USD)</th>
                  <th className="py-1 text-right">Revenue (INR)</th>
                  <th className="py-1 text-right">Approved Meta cost</th>
                  <th className="py-1 text-right">ROAS</th>
                  <th className="py-1 text-right">CPA</th>
                </tr>
              </thead>
              <tbody>
                {storeRoas.map((r) => (
                  <tr key={r.storeId ?? "company-wide"} className="border-t border-slate-100">
                    <td className="max-w-44 truncate py-1 font-medium text-slate-700">{r.storeName}</td>
                    <td className="py-1 text-right">{fmtNum(r.orders)}</td>
                    <td className="py-1 text-right">{fmtInr(r.revenueUsd).replace("₹", "$")}</td>
                    <td className="py-1 text-right">{r.revenueInr != null ? fmtInr(r.revenueInr) : "—"}</td>
                    <td className="py-1 text-right">{fmtInr(r.approvedSpendInr)}</td>
                    <td className="py-1 text-right font-semibold text-slate-800">{r.roas != null ? `${r.roas.toFixed(2)}×` : "—"}</td>
                    <td className="py-1 text-right">{r.cpa != null ? fmtInr(r.cpa) : "—"}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-slate-200 font-semibold text-slate-800">
                  <td className="py-1">Total</td>
                  <td className="py-1 text-right">{fmtNum(tableOrders)}</td>
                  <td className="py-1 text-right">{fmtInr(tableRevenueUsd).replace("₹", "$")}</td>
                  <td className="py-1 text-right">{tableRevenueInr != null ? fmtInr(tableRevenueInr) : "—"}</td>
                  <td className="py-1 text-right">{fmtInr(tableSpendInr)}</td>
                  <td className="py-1 text-right">{tableRoas != null ? `${tableRoas.toFixed(2)}×` : "—"}</td>
                  <td className="py-1 text-right">{tableCpa != null ? fmtInr(tableCpa) : "—"}</td>
                </tr>
              </tfoot>
            </table>
          )}
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h3 className="text-sm font-semibold text-slate-800">Daily advertising cost</h3>
          {daily.length === 0 ? (
            <p className="mt-6 text-sm text-slate-500">No entries in this period yet.</p>
          ) : (
            <div className="mt-3 space-y-1.5">
              {daily.map((d) => (
                <div key={d.date} className="flex items-center gap-2 text-[11px]">
                  <span className="w-20 shrink-0 text-slate-500">{d.date.slice(5)}</span>
                  <div className="h-3 flex-1 rounded bg-slate-100">
                    <div
                      className="h-3 rounded bg-indigo-500"
                      style={{ width: `${peak > 0 ? Math.max(2, (d.totalInr / peak) * 100) : 0}%` }}
                    />
                  </div>
                  <span className="w-24 shrink-0 text-right font-medium text-slate-700">{fmtInr(d.totalInr)}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h3 className="text-sm font-semibold text-slate-800">Campaign performance</h3>
          {campaigns.length === 0 ? (
            <p className="mt-6 text-sm text-slate-500">No campaign has spend in this period.</p>
          ) : (
            <table className="mt-3 w-full text-[11px]">
              <thead>
                <tr className="text-left text-slate-500">
                  <th className="py-1">Campaign</th>
                  <th className="py-1 text-right">Cost</th>
                  <th className="py-1 text-right">Impr.</th>
                  <th className="py-1 text-right">Clicks</th>
                  <th className="py-1 text-right">CTR</th>
                </tr>
              </thead>
              <tbody>
                {campaigns.map((c) => (
                  <tr key={c.campaignId} className="border-t border-slate-100">
                    <td className="max-w-40 truncate py-1 font-medium text-slate-700">{c.name}</td>
                    <td className="py-1 text-right">{fmtInr(c.totalInr)}</td>
                    <td className="py-1 text-right">{fmtCompact(c.impressions)}</td>
                    <td className="py-1 text-right">{fmtNum(c.clicks)}</td>
                    <td className="py-1 text-right">
                      {c.impressions > 0 ? `${((c.clicks / c.impressions) * 100).toFixed(2)}%` : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
