"use client";

// 2026-12-11 — Meta Ads reports tab. One table, every money column shown
// separately (spend, tax, total), plus CSV / Excel / Print from the shared
// export bar. Filters are client-side over the rows the server already scoped
// to this company, so no extra query runs on every keystroke.
import { useMemo, useState } from "react";
import { ExportBar } from "@/components/export-bar";
import type { ExportColumn } from "@/lib/export/export-table";
import { fmtInr, fmtNum, formatUnconvertedSpend, summarizeApproved, summarizePending, type SpendStatus, STATUS_LABEL } from "@/lib/meta-ads/spend-rules";

export type MetaReportRow = {
  id: string;
  spendDate: string;
  campaignName: string;
  accountName: string;
  currency: string;
  amountSpent: number;
  exchangeRate: number;
  amountInr: number;
  taxAmountInr: number;
  totalExpenseInr: number;
  impressions: number | null;
  reach: number | null;
  clicks: number | null;
  linkClicks: number | null;
  metaPurchases: number | null;
  status: SpendStatus;
  creatorName: string;
};

export function MetaReports({ rows }: { rows: MetaReportRow[] }) {
  const [campaign, setCampaign] = useState("");
  const [status, setStatus] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const campaigns = useMemo(
    () => Array.from(new Set(rows.map((r) => r.campaignName))).sort(),
    [rows],
  );

  const filtered = useMemo(
    () =>
      rows.filter(
        (r) =>
          (!campaign || r.campaignName === campaign) &&
          (!status || r.status === status) &&
          (!from || r.spendDate >= from) &&
          (!to || r.spendDate <= to),
      ),
    [rows, campaign, status, from, to],
  );

  const totalsInput = filtered.map((r) => ({
      totalExpenseInr: r.totalExpenseInr,
      amountInr: r.amountInr,
      taxAmountInr: r.taxAmountInr,
      impressions: r.impressions,
      clicks: r.clicks,
      linkClicks: r.linkClicks,
      reach: r.reach,
      metaPurchases: r.metaPurchases,
      metaPurchaseValue: null,
      status: r.status,
      // 2026-12-12 — own-currency amount + rate, so summarize() flags rows
      // whose INR was never stored instead of totalling them as ₹0.
      currency: r.currency,
      amountSpent: r.amountSpent,
      exchangeRate: r.exchangeRate,
    }));
  // 2026-12-12 — the footer and the cards are the OFFICIAL (approved only)
  // total; pending rows keep their own line so draft/submitted spend is
  // visible but never counted as official, and REJECTED rows count nowhere.
  // Rows themselves still list every status — filtering is unchanged.
  const totals = summarizeApproved(totalsInput);
  const pendingTotals = summarizePending(totalsInput);

  const columns: ExportColumn<MetaReportRow>[] = [
    { key: "date", label: "Date", value: (r) => r.spendDate },
    { key: "campaign", label: "Campaign", value: (r) => r.campaignName },
    { key: "account", label: "Ad account", value: (r) => r.accountName },
    { key: "currency", label: "Currency", value: (r) => r.currency },
    { key: "amount", label: "Spend (currency)", value: (r) => r.amountSpent },
    { key: "rate", label: "Rate", value: (r) => r.exchangeRate },
    { key: "spend", label: "Spend INR", value: (r) => r.amountInr },
    { key: "tax", label: "Tax INR", value: (r) => r.taxAmountInr },
    { key: "total", label: "Total cost INR", value: (r) => r.totalExpenseInr },
    { key: "impressions", label: "Impressions", value: (r) => r.impressions ?? "" },
    { key: "reach", label: "Reach", value: (r) => r.reach ?? "" },
    { key: "clicks", label: "Clicks", value: (r) => r.clicks ?? "" },
    { key: "link", label: "Link clicks", value: (r) => r.linkClicks ?? "" },
    { key: "purchases", label: "Meta purchases", value: (r) => r.metaPurchases ?? "" },
    { key: "status", label: "Status", value: (r) => STATUS_LABEL[r.status] },
    { key: "by", label: "Entered by", value: (r) => r.creatorName },
  ];

  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-slate-200 bg-white p-3">
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs font-medium text-slate-600">
            Campaign
            <select value={campaign} onChange={(e) => setCampaign(e.target.value)} className="mt-1 block rounded-lg border border-slate-300 px-2 py-1.5 text-sm">
              <option value="">All</option>
              {campaigns.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <label className="text-xs font-medium text-slate-600">
            Status
            <select value={status} onChange={(e) => setStatus(e.target.value)} className="mt-1 block rounded-lg border border-slate-300 px-2 py-1.5 text-sm">
              <option value="">All</option>
              {(Object.keys(STATUS_LABEL) as SpendStatus[]).map((s) => (
                <option key={s} value={s}>{STATUS_LABEL[s]}</option>
              ))}
            </select>
          </label>
          <label className="text-xs font-medium text-slate-600">
            From
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="mt-1 block rounded-lg border border-slate-300 px-2 py-1.5 text-sm" />
          </label>
          <label className="text-xs font-medium text-slate-600">
            To
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="mt-1 block rounded-lg border border-slate-300 px-2 py-1.5 text-sm" />
          </label>
          <div className="ml-auto">
            <ExportBar
              title="Meta Ads spend"
              filenameBase="meta-ads-spend"
              columns={columns}
              rows={filtered}
            />
          </div>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
        {[
          { label: "Approved rows", value: fmtNum(totalsInput.filter((r) => r.status === "APPROVED").length) },
          { label: "Approved spend", value: fmtInr(totals.spendInr) },
          { label: "Tax", value: fmtInr(totals.taxInr) },
          { label: "Approved total cost", value: fmtInr(totals.totalInr) },
          { label: "CTR / CPC", value: `${totals.ctr != null ? `${totals.ctr}%` : "—"} / ${totals.cpc != null ? fmtInr(totals.cpc) : "—"}` },
        ].map((c) => (
          <div key={c.label} className="rounded-xl border border-slate-200 bg-white p-3">
            <p className="text-[11px] uppercase tracking-wide text-slate-500">{c.label}</p>
            <p className="mt-1 text-base font-bold text-slate-900">{c.value}</p>
          </div>
        ))}
      </div>

      {pendingTotals.totalInr > 0 && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Pending approval — not counted in the approved totals above: <b>{fmtInr(pendingTotals.totalInr)}</b> total
          cost (spend {fmtInr(pendingTotals.spendInr)} + tax {fmtInr(pendingTotals.taxInr)}).
        </p>
      )}

      {(totals.unconverted.length > 0 || pendingTotals.unconverted.length > 0) && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          ⚠ Some Meta spend has no INR amount stored (rate missing at save time), so it is <b>NOT</b> in the
          approved totals above:{" "}
          {totals.unconverted.length > 0 && (
            <>
              approved spend <b>{formatUnconvertedSpend(totals.unconverted)}</b>
              {pendingTotals.unconverted.length > 0 ? " · " : ""}
            </>
          )}
          {pendingTotals.unconverted.length > 0 && (
            <>pending spend <b>{formatUnconvertedSpend(pendingTotals.unconverted)}</b></>
          )}{" "}
          — open the entry, type the rate (1 {totals.unconverted[0]?.currency ?? pendingTotals.unconverted[0]?.currency ?? ""} = ? INR), save and approve it again so it counts.
        </p>
      )}

      <div id="meta-ads-report-print" className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 text-left uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-2 py-2">Date</th>
              <th className="px-2 py-2">Campaign</th>
              <th className="px-2 py-2">Account</th>
              <th className="px-2 py-2 text-right">Spend</th>
              <th className="px-2 py-2 text-right">Rate</th>
              <th className="px-2 py-2 text-right">Spend INR</th>
              <th className="px-2 py-2 text-right">Tax INR</th>
              <th className="px-2 py-2 text-right">Total INR</th>
              <th className="px-2 py-2 text-right">Reach</th>
              <th className="px-2 py-2 text-right">Impr.</th>
              <th className="px-2 py-2 text-right">Clicks</th>
              <th className="px-2 py-2 text-right">Meta purch.</th>
              <th className="px-2 py-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={13} className="px-3 py-8 text-center text-slate-500">No rows for this filter.</td>
              </tr>
            ) : (
              filtered.map((r) => (
                <tr key={r.id} className="border-t border-slate-100">
                  <td className="px-2 py-1.5">{r.spendDate}</td>
                  <td className="px-2 py-1.5 font-medium text-slate-800">{r.campaignName}</td>
                  <td className="px-2 py-1.5 text-slate-600">{r.accountName}</td>
                  <td className="px-2 py-1.5 text-right">{r.currency} {r.amountSpent.toFixed(2)}</td>
                  <td className="px-2 py-1.5 text-right">{r.exchangeRate}</td>
                  <td className="px-2 py-1.5 text-right">{fmtInr(r.amountInr)}</td>
                  <td className="px-2 py-1.5 text-right">{fmtInr(r.taxAmountInr)}</td>
                  <td className="px-2 py-1.5 text-right font-semibold">{fmtInr(r.totalExpenseInr)}</td>
                  <td className="px-2 py-1.5 text-right">{fmtNum(r.reach)}</td>
                  <td className="px-2 py-1.5 text-right">{fmtNum(r.impressions)}</td>
                  <td className="px-2 py-1.5 text-right">{fmtNum(r.clicks)}</td>
                  <td className="px-2 py-1.5 text-right">{fmtNum(r.metaPurchases)}</td>
                  <td className="px-2 py-1.5">{STATUS_LABEL[r.status]}</td>
                </tr>
              ))
            )}
          </tbody>
          <tfoot className="bg-slate-50 font-semibold text-slate-800">
            <tr>
              <td className="px-2 py-2" colSpan={5}>Approved total</td>
              <td className="px-2 py-2 text-right">{fmtInr(totals.spendInr)}</td>
              <td className="px-2 py-2 text-right">{fmtInr(totals.taxInr)}</td>
              <td className="px-2 py-2 text-right">{fmtInr(totals.totalInr)}</td>
              <td className="px-2 py-2 text-right">{fmtNum(totals.reach)}</td>
              <td className="px-2 py-2 text-right">{fmtNum(totals.impressions)}</td>
              <td className="px-2 py-2 text-right">{fmtNum(totals.clicks)}</td>
              <td className="px-2 py-2 text-right">{fmtNum(totals.metaPurchases)}</td>
              <td className="px-2 py-2" />
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
