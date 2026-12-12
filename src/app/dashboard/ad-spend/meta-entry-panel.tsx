"use client";

// 2026-12-12 — "DUSRA STORE AD SPEND PAGE ME DAILY ENTRY VALE SECTION ME HI
// ADD KARNA PADE EK BAAR SETUP KAR KE META DESBOARD SAHI HAI".
//
// Same shape as the store entry form next to it:
//   1. Setup (once)   — ONE Meta account (Facebook + Instagram) for the company,
//                       and one campaign per store (ETSY-1, AMAZON-1, …).
//   2. Daily entry    — pick the store, type the day's spend; the campaign is
//                       the store's own campaign, so nobody chooses it twice.
//   3. Entries        — recent rows with submit / verify / approve buttons,
//                       and the approval queue, all on this one screen.
// The Meta Dashboard tab stays as its own tab and reads the same rows.
import { useActionState, useState } from "react";
import { saveMetaSetup, saveSpendEntry, type MetaActionState } from "./meta-actions";
import { MetaApprovalQueue, MetaEntriesTable } from "./meta-entries-table";
import { computeAmounts, fmtInr } from "@/lib/meta-ads/spend-rules";
import type { MetaAccountOption, MetaApprovalRow, MetaCampaignOption, MetaEntryRow } from "./meta-types";

const EMPTY: MetaActionState = { error: null, success: false, message: "" };
const CURRENCIES = ["INR", "USD", "EUR", "GBP", "AED", "AUD", "CAD"];
const inputClass =
  "w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500";
const labelClass = "mb-1 block text-xs font-medium text-slate-500";

export function MetaEntryPanel({
  accounts,
  campaigns,
  stores,
  entries,
  approvals,
  today,
  canSetup,
  canEnter,
  canReview,
  canApprove,
  editEntry,
}: {
  accounts: MetaAccountOption[];
  campaigns: MetaCampaignOption[];
  stores: { id: string; name: string }[];
  entries: MetaEntryRow[];
  approvals: MetaApprovalRow[];
  today: string;
  canSetup: boolean;
  canEnter: boolean;
  canReview: boolean;
  canApprove: boolean;
  editEntry: MetaEntryRow | null;
}) {
  const account = accounts[0] ?? null;
  const [setupState, setupAction, setupPending] = useActionState(saveMetaSetup, EMPTY);
  const [setupOpen, setSetupOpen] = useState(false);

  // Store → its campaign (one campaign per store, as the owner described:
  // "CAMPAIGN EACH STORE DIFFERENT ... ACCOUNT LIKE ETSY-1 CAMPAIGN").
  const campaignByStore = new Map<string, MetaCampaignOption>();
  for (const c of campaigns) if (c.storeId && !campaignByStore.has(c.storeId)) campaignByStore.set(c.storeId, c);
  const entryStores = stores.filter((s) => campaignByStore.has(s.id));

  return (
    <div className="space-y-6">
      {/* ── 1. Setup once ─────────────────────────────────────────────── */}
      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-700">📣 Meta setup (one time)</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              One Meta account runs Facebook and Instagram ads for every store. Each store has its own campaign
              inside that account (Etsy — 1, Amazon — 1). Set it once here; the Meta Dashboard then reads it.
            </p>
          </div>
          {account && canSetup && (
            <button
              type="button"
              onClick={() => setSetupOpen((v) => !v)}
              className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
            >
              {setupOpen ? "Close setup" : "Change setup"}
            </button>
          )}
        </div>

        {account && (
          <p className="mt-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700">
            Account: <b>{account.name}</b> · currency <b>{account.currency}</b> ·{" "}
            {campaigns.length} campaign{campaigns.length === 1 ? "" : "s"} mapped
          </p>
        )}

        {canSetup && (!account || setupOpen) && (
          <form action={setupAction} className="mt-3 space-y-3">
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className={labelClass} htmlFor="ms_name">Meta account name *</label>
                <input id="ms_name" name="account_name" required defaultValue={account?.name ?? "Meta — Facebook & Instagram"} className={inputClass} />
              </div>
              <div>
                <label className={labelClass} htmlFor="ms_currency">Account currency *</label>
                <select id="ms_currency" name="currency" defaultValue={account?.currency ?? "INR"} className={inputClass}>
                  {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
              <div>
                <label className={labelClass} htmlFor="ms_ext">Meta account id (optional)</label>
                <input id="ms_ext" name="external_account_id" placeholder="act_123…" className={inputClass} />
              </div>
            </div>

            <div>
              <p className="mb-1 text-xs font-medium text-slate-500">
                Campaign for each store — leave a box blank to skip that store
              </p>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {stores.map((s) => (
                  <label key={s.id} className="flex items-center gap-2 text-xs text-slate-600">
                    <span className="min-w-32 flex-1 truncate" title={s.name}>{s.name}</span>
                    <input
                      name={`campaign_${s.id}`}
                      defaultValue={campaignByStore.get(s.id)?.name ?? ""}
                      placeholder="e.g. ETSY — 1"
                      className="w-36 rounded-lg border border-slate-300 px-2 py-1 text-sm"
                    />
                  </label>
                ))}
              </div>
              {stores.length === 0 && <p className="text-xs text-amber-700">No store is assigned to this login.</p>}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button disabled={setupPending} className="rounded-lg bg-slate-800 px-3 py-2 text-sm font-semibold text-white hover:bg-slate-900 disabled:opacity-50">
                {setupPending ? "Saving…" : "Save Meta setup"}
              </button>
              {setupState.error && <span className="text-xs text-red-600">{setupState.error}</span>}
              {setupState.success && <span className="text-xs text-emerald-700">{setupState.message}</span>}
            </div>
          </form>
        )}

        {!canSetup && !account && (
          <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            No Meta account yet. Ask an admin (Meta approve right) to set it up here.
          </p>
        )}
      </div>

      {/* ── 2. Daily entry ────────────────────────────────────────────── */}
      {account && canEnter && (
        <MetaSpendBox
          account={account}
          entryStores={entryStores}
          campaigns={campaigns}
          today={today}
          editEntry={editEntry}
        />
      )}

      {/* ── 3. Entries + approvals ────────────────────────────────────── */}
      <div>
        <h3 className="mb-2 text-sm font-semibold text-slate-800">Meta daily entries</h3>
        <MetaEntriesTable
          rows={entries}
          canSubmit={canEnter}
          canReview={canReview}
          canApprove={canApprove}
          emptyText="No Meta entry in this period yet."
        />
      </div>

      {(canReview || canApprove) && (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-slate-800">Waiting for approval</h3>
          <MetaApprovalQueue rows={approvals} canReview={canReview} canApprove={canApprove} />
        </div>
      )}
    </div>
  );
}

function MetaSpendBox({
  account,
  entryStores,
  campaigns,
  today,
  editEntry,
}: {
  account: MetaAccountOption;
  entryStores: { id: string; name: string }[];
  campaigns: MetaCampaignOption[];
  today: string;
  editEntry: MetaEntryRow | null;
}) {
  const [state, action, pending] = useActionState(saveSpendEntry, EMPTY);
  const initialStoreId = editEntry ? campaigns.find((c) => c.id === editEntry.campaignId)?.storeId ?? "" : "";
  const [storeId, setStoreId] = useState(initialStoreId);
  const [currency, setCurrency] = useState(editEntry?.currency ?? account.currency);
  const [amount, setAmount] = useState(editEntry ? String(editEntry.amountSpent) : "");
  const [rate, setRate] = useState(editEntry ? String(editEntry.exchangeRate) : account.currency === "INR" ? "1" : "");
  const [taxRate, setTaxRate] = useState(editEntry?.taxRate != null ? String(editEntry.taxRate) : "");
  const [spendDate, setSpendDate] = useState(editEntry?.spendDate ?? today);

  const campaign = campaigns.find((c) => c.storeId === storeId) ?? null;
  const preview = computeAmounts(Number(amount || 0), Number(rate || 0), taxRate ? Number(taxRate) : null);

  if (entryStores.length === 0) {
    return (
      <p className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
        Map a campaign to a store in the setup box above first — every spend row belongs to one store campaign.
      </p>
    );
  }

  return (
    <form action={action} className={`rounded-xl border bg-white p-4 ${editEntry ? "border-amber-400 ring-1 ring-amber-200" : "border-slate-200"}`}>
      {editEntry && <input type="hidden" name="entry_id" value={editEntry.id} />}
      <h2 className="text-sm font-semibold text-slate-700">
        {editEntry ? `Edit Meta spend — ${editEntry.campaignName}, ${editEntry.spendDate}` : "Meta daily spend"}
      </h2>
      <p className="mt-0.5 text-xs text-slate-500">
        Type the amount Meta showed for that store that day. INR value and tax are calculated from the rate.
      </p>

      <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <label className={labelClass} htmlFor="ms_store">Store / campaign *</label>
          <select
            id="ms_store"
            name="campaign_id"
            required
            value={campaign?.id ?? ""}
            onChange={(e) => setStoreId(campaigns.find((c) => c.id === e.target.value)?.storeId ?? "")}
            className={inputClass}
          >
            <option value="" disabled>Select store</option>
            {entryStores.map((s) => (
              <option key={s.id} value={campaigns.find((c) => c.storeId === s.id)?.id ?? ""}>
                {s.name} — {campaigns.find((c) => c.storeId === s.id)?.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={labelClass} htmlFor="ms_date">Date *</label>
          <input id="ms_date" name="spend_date" type="date" required max={today} value={spendDate} onChange={(e) => setSpendDate(e.target.value)} className={inputClass} />
        </div>
        <div>
          <label className={labelClass} htmlFor="ms_currency">Currency</label>
          <select id="ms_currency" name="currency" value={currency} onChange={(e) => { setCurrency(e.target.value); setRate(e.target.value === "INR" ? "1" : ""); }} className={inputClass}>
            {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        <div>
          <label className={labelClass} htmlFor="ms_amount">Amount spent ({currency}) *</label>
          <input id="ms_amount" name="amount_spent" inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" className={inputClass} />
        </div>
        <div>
          <label className={labelClass} htmlFor="ms_rate">1 {currency} = ? INR *</label>
          <input id="ms_rate" name="exchange_rate" inputMode="decimal" required value={rate} onChange={(e) => setRate(e.target.value)} placeholder="rate" className={inputClass} />
        </div>
        <div>
          <label className={labelClass} htmlFor="ms_tax">Tax % (optional)</label>
          <input id="ms_tax" name="tax_rate" inputMode="decimal" value={taxRate} onChange={(e) => setTaxRate(e.target.value)} placeholder="0" className={inputClass} />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className={labelClass} htmlFor="ms_clicks">Clicks</label>
            <input id="ms_clicks" name="clicks" inputMode="numeric" defaultValue={editEntry?.clicks ?? ""} className={inputClass} />
          </div>
          <div>
            <label className={labelClass} htmlFor="ms_impr">Impressions</label>
            <input id="ms_impr" name="impressions" inputMode="numeric" defaultValue={editEntry?.impressions ?? ""} className={inputClass} />
          </div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-700">
          <div>Spend: <b>{fmtInr(preview.amountInr)}</b></div>
          <div>Tax: <b>{fmtInr(preview.taxAmountInr)}</b></div>
          <div>Total: <b>{fmtInr(preview.totalExpenseInr)}</b></div>
        </div>
        <div className="sm:col-span-2 lg:col-span-4">
          <label className={labelClass} htmlFor="ms_notes">Remarks</label>
          <input id="ms_notes" name="notes" defaultValue={editEntry?.note ?? ""} placeholder="Anything the approver should know" className={inputClass} />
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button name="submit_now" value="0" disabled={pending} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
          {editEntry ? "Update draft" : "Save draft"}
        </button>
        <button name="submit_now" value="1" disabled={pending} className="rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
          {pending ? "Saving…" : "Submit for approval"}
        </button>
        {state.error && <span className="text-xs font-medium text-red-600">{state.error}</span>}
        {state.success && <span className="text-xs font-medium text-emerald-700">{state.message}</span>}
      </div>
    </form>
  );
}
