// 2026-12-11 — the spend list and the approval queue. Server component: rows
// are already scoped by meta-data.ts (company + date range + not deleted), and
// each row's buttons call the server action that re-checks the capability.
import Link from "next/link";
import { MetaEntryActions } from "./meta-entry-actions";
import { fmtInr, fmtNum } from "@/lib/meta-ads/spend-rules";
import type { MetaApprovalRow, MetaEntryRow } from "./meta-types";

export function MetaEntriesTable({
  rows,
  canSubmit,
  canReview,
  canApprove,
  emptyText,
}: {
  rows: MetaEntryRow[];
  canSubmit: boolean;
  canReview: boolean;
  canApprove: boolean;
  emptyText: string;
}) {
  if (rows.length === 0) {
    return <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">{emptyText}</p>;
  }
  return (
    <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
      <table className="w-full text-xs">
        <thead className="bg-slate-50 text-left uppercase tracking-wide text-slate-500">
          <tr>
            <th className="px-2 py-2">Date</th>
            <th className="px-2 py-2">Campaign</th>
            <th className="px-2 py-2">By</th>
            <th className="px-2 py-2 text-right">Spend</th>
            <th className="px-2 py-2 text-right">INR</th>
            <th className="px-2 py-2 text-right">Tax</th>
            <th className="px-2 py-2 text-right">Total</th>
            <th className="px-2 py-2 text-right">Reach / Impr. / Clicks</th>
            <th className="px-2 py-2">Note</th>
            <th className="px-2 py-2 text-right">Action</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-t border-slate-100 align-top">
              <td className="px-2 py-2 whitespace-nowrap">
                {r.spendDate}
                <Link
                  href={`/dashboard/ad-spend?tab=entry&meta_entry=${r.id}#meta-spend`}
                  className="ml-1 text-[10px] text-sky-700 underline"
                >
                  edit
                </Link>
              </td>
              <td className="max-w-48 px-2 py-2 font-medium text-slate-800">{r.campaignName}</td>
              <td className="px-2 py-2 text-slate-600">{r.creatorName}</td>
              <td className="px-2 py-2 text-right whitespace-nowrap">{r.currency} {r.amountSpent.toFixed(2)}</td>
              <td className="px-2 py-2 text-right">{fmtInr(r.amountInr)}</td>
              <td className="px-2 py-2 text-right">{fmtInr(r.taxAmountInr)}</td>
              <td className="px-2 py-2 text-right font-semibold">{fmtInr(r.totalExpenseInr)}</td>
              <td className="px-2 py-2 text-right">{fmtNum(r.reach)} / {fmtNum(r.impressions)} / {fmtNum(r.clicks)}</td>
              <td className="max-w-40 px-2 py-2 text-slate-500">{r.note || "—"}</td>
              <td className="px-2 py-2">
                <MetaEntryActions
                  entryId={r.id}
                  status={r.status}
                  canSubmit={canSubmit}
                  canReview={canReview}
                  canApprove={canApprove}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function MetaApprovalQueue({
  rows,
  canReview,
  canApprove,
}: {
  rows: MetaApprovalRow[];
  canReview: boolean;
  canApprove: boolean;
}) {
  if (rows.length === 0) {
    return (
      <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">
        Nothing waiting. Submitted entries appear here for review, verification and approval.
      </p>
    );
  }
  return (
    <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
      <table className="w-full text-xs">
        <thead className="bg-slate-50 text-left uppercase tracking-wide text-slate-500">
          <tr>
            <th className="px-2 py-2">Date</th>
            <th className="px-2 py-2">Campaign</th>
            <th className="px-2 py-2">Entered by</th>
            <th className="px-2 py-2 text-right">Total cost</th>
            <th className="px-2 py-2">Note</th>
            <th className="px-2 py-2 text-right">Stage</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-t border-slate-100 align-top">
              <td className="px-2 py-2 whitespace-nowrap">{r.spendDate}</td>
              <td className="max-w-48 px-2 py-2 font-medium text-slate-800">{r.campaignName}</td>
              <td className="px-2 py-2 text-slate-600">{r.creatorName}</td>
              <td className="px-2 py-2 text-right font-semibold">{fmtInr(r.totalExpenseInr)}</td>
              <td className="max-w-48 px-2 py-2 text-slate-500">{r.note || "—"}</td>
              <td className="px-2 py-2">
                <MetaEntryActions
                  entryId={r.id}
                  status={r.status}
                  canSubmit={false}
                  canReview={canReview}
                  canApprove={canApprove}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
