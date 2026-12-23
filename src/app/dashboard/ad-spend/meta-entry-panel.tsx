"use client";

// 2026-12-12 — Meta setup + daily spend live in the Daily Entry tab.
//
// Owner's shape (2026-12-12): "STORE NAME ALLREADY SYSTEM ME HAI TO VAHA SE
// SELECT HO JAYE ... FACEBOOK INSTAGRAM KA ACCOUNT ADD KARNE KA OPTION HO ...
// ACCORDING TO COMPANY."
//   • Company select first — the Meta account and the store list follow it.
//   • One Facebook / Instagram account per company, added here by name (no API
//     integration).
//   • A store campaign is added by PICKING the store from the existing store
//     master; the campaign name is the only thing typed (ETSY — 1, AMAZON — 1).
//   • Daily entry then picks the same store, so the campaign is never chosen
//     twice, and approvals sit on the same screen.
import { useActionState, useState } from "react";
import { closeStoreCampaign, saveMetaAccount, saveStoreCampaign, saveSpendEntry, type MetaActionState } from "./meta-actions";
import { MetaApprovalQueue, MetaEntriesTable } from "./meta-entries-table";
import { computeAmounts, fmtInr } from "@/lib/meta-ads/spend-rules";
import type { MetaAccountOption, MetaApprovalRow, MetaCampaignOption, MetaEntryRow } from "./meta-types";

const EMPTY: MetaActionState = { error: null, success: false, message: "" };
const CURRENCIES = ["INR", "USD", "EUR", "GBP", "AED", "AUD", "CAD"];
const inputClass =
  "w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500";
const labelClass = "mb-1 block text-xs font-medium text-slate-500";

type StoreRow = { id: string; name: string; company_id: string };

export function MetaEntryPanel({
  accounts,
  campaigns,
  stores,
  companies,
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
  stores: StoreRow[];
  companies: { id: string; name: string }[];
  entries: MetaEntryRow[];
  approvals: MetaApprovalRow[];
  today: string;
  canSetup: boolean;
  canEnter: boolean;
  canReview: boolean;
  canApprove: boolean;
  editEntry: MetaEntryRow | null;
}) {
  // The company this panel is working on. Starts with the company of the row
  // being edited, else the first company that actually has a store.
  const companyOfStore = (id: string) => stores.find((s) => s.id === id)?.company_id ?? "";
  const [companyId, setCompanyId] = useState(
    (editEntry && companyOfStore(campaigns.find((c) => c.id === editEntry.campaignId)?.storeId ?? "")) ||
      companies[0]?.id ||
      "",
  );
  const companyStores = stores.filter((s) => s.company_id === companyId);
  const companyAccount = accounts.find((a) => a.companyId === companyId) ?? null;
  const companyCampaigns = campaigns.filter((c) => c.storeId && companyStores.some((s) => s.id === c.storeId));
  const campaignByStore = new Map<string, MetaCampaignOption>();
  for (const c of companyCampaigns) if (c.storeId && !campaignByStore.has(c.storeId)) campaignByStore.set(c.storeId, c);

  const [accountState, accountAction, accountPending] = useActionState(saveMetaAccount, EMPTY);
  const [campaignState, campaignAction, campaignPending] = useActionState(saveStoreCampaign, EMPTY);
  const [closeState, closeAction, closePending] = useActionState(closeStoreCampaign, EMPTY);
  const [accountOpen, setAccountOpen] = useState(false);

  const companySelect = (
    <div className="max-w-xs">
      <label className={labelClass} htmlFor="meta_company">Company</label>
      <select
        id="meta_company"
        value={companyId}
        onChange={(e) => {
          setCompanyId(e.target.value);
          setAccountOpen(false);
        }}
        className={inputClass}
      >
        {companies.map((c) => (
          <option key={c.id} value={c.id}>{c.name}</option>
        ))}
      </select>
    </div>
  );

  return (
    <div className="space-y-6">
      {/* ── 1. Account + store campaigns (set up once) ─────────────────── */}
      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-slate-700">📣 Meta setup (one time)</h2>
        <p className="mt-0.5 text-xs text-slate-500">
          One Facebook / Instagram ad account runs the ads for every store. Each store has its own campaign inside
          that account (Etsy — 1, Amazon — 1). Set it once; the Meta Dashboard and the entry below read it.
        </p>
        <div className="mt-3">{companySelect}</div>

        {/* Account */}
        <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3">
          {companyAccount ? (
            <div className="flex flex-wrap items-start justify-between gap-2">
              <p className="text-xs text-slate-700">
                Facebook / Instagram account: <b>{companyAccount.name}</b> · currency{" "}
                <b>{companyAccount.currency}</b>
              </p>
              {canSetup && (
                <button
                  type="button"
                  onClick={() => setAccountOpen((v) => !v)}
                  className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
                >
                  {accountOpen ? "Close" : "Change account"}
                </button>
              )}
            </div>
          ) : (
            <p className="text-xs text-slate-600">
              {canSetup
                ? "No Facebook / Instagram account added for this company yet — add it below."
                : "No Facebook / Instagram account added for this company yet. Ask an admin (Meta approve right) to add it."}
            </p>
          )}

          {canSetup && (!companyAccount || accountOpen) && (
            <form action={accountAction} className="mt-2 space-y-2">
              <input type="hidden" name="company_id" value={companyId} />
              <div className="grid gap-2 sm:grid-cols-3">
                <div>
                  <label className={labelClass} htmlFor="ma_name">Account name *</label>
                  <input
                    id="ma_name"
                    name="account_name"
                    required
                    defaultValue={companyAccount?.name ?? "Meta — Facebook & Instagram"}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="ma_ext">Meta account id (optional)</label>
                  <input id="ma_ext" name="external_account_id" placeholder="act_123…" className={inputClass} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="ma_cur">Account currency *</label>
                  <select id="ma_cur" name="currency" defaultValue={companyAccount?.currency ?? "INR"} className={inputClass}>
                    {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button disabled={accountPending} className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-900 disabled:opacity-50">
                  {accountPending ? "Saving…" : companyAccount ? "Update account" : "Add account"}
                </button>
                {accountState.error && <span className="text-xs text-red-600">{accountState.error}</span>}
                {accountState.success && <span className="text-xs text-emerald-700">{accountState.message}</span>}
              </div>
            </form>
          )}
        </div>

        {/* Store → campaign */}
        <div className="mt-3 rounded-lg border border-slate-200 p-3">
          <p className="text-xs font-medium text-slate-600">Store campaign</p>
          <p className="mt-0.5 text-[11px] text-slate-500">
            Pick the store from the store list, then type that store&apos;s campaign name. Saving the same store
            again renames its campaign — it never makes a second one.
          </p>
          {canSetup ? (
            <form action={campaignAction} className="mt-2 flex flex-wrap items-end gap-2">
              <input type="hidden" name="company_id" value={companyId} />
              <div className="min-w-48 flex-1">
                <label className={labelClass} htmlFor="mc_store">Store *</label>
                <select id="mc_store" name="store_id" required className={inputClass} defaultValue="">
                  <option value="" disabled>Select store</option>
                  {companyStores.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}{campaignByStore.has(s.id) ? ` — ${campaignByStore.get(s.id)?.name}` : ""}
                    </option>
                  ))}
                </select>
              </div>
              <div className="min-w-40 flex-1">
                <label className={labelClass} htmlFor="mc_name">Campaign name *</label>
                <input id="mc_name" name="campaign_name" required placeholder="e.g. ETSY — 1" className={inputClass} />
              </div>
              <button
                disabled={campaignPending || !companyAccount}
                className="rounded-lg bg-slate-800 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-900 disabled:opacity-50"
              >
                {campaignPending ? "Saving…" : "Save campaign"}
              </button>
              {!companyAccount && <span className="text-[11px] text-amber-700">Add the account first.</span>}
              {campaignState.error && <span className="w-full text-xs text-red-600">{campaignState.error}</span>}
              {campaignState.success && <span className="w-full text-xs text-emerald-700">{campaignState.message}</span>}
            </form>
          ) : (
            <p className="mt-1 text-[11px] text-slate-500">Only a Meta approver can change this.</p>
          )}

          {canSetup && (
            <form
              action={closeAction}
              className="mt-3 flex flex-wrap items-end gap-2 border-t border-slate-100 pt-3"
            >
              <div className="min-w-48 flex-1">
                <label className={labelClass} htmlFor="mc_close_store">Close campaign — store *</label>
                <select id="mc_close_store" name="store_id" required className={inputClass} defaultValue="">
                  <option value="" disabled>Select store</option>
                  {companyStores
                    .filter((s) => campaignByStore.has(s.id))
                    .map((s) => {
                      const c = campaignByStore.get(s.id);
                      return (
                        <option key={s.id} value={s.id}>
                          {s.name} — {c?.name}{c?.closedOn ? ` (closed ${c.closedOn})` : ""}
                        </option>
                      );
                    })}
                </select>
              </div>
              <div>
                <label className={labelClass} htmlFor="mc_closed_on">Closed on *</label>
                <input id="mc_closed_on" name="closed_date" type="date" required defaultValue={today} className={inputClass} />
              </div>
              <button
                disabled={closePending}
                className="rounded-lg border border-rose-300 bg-white px-3 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
              >
                {closePending ? "Saving…" : "Close campaign"}
              </button>
              {closeState.error && <span className="w-full text-xs text-red-600">{closeState.error}</span>}
              {closeState.success && <span className="w-full text-xs text-emerald-700">{closeState.message}</span>}
            </form>
          )}

          {companyStores.length === 0 ? (
            <p className="mt-2 text-xs text-amber-700">No store of this company is assigned to your login.</p>
          ) : (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {companyStores.map((s) => {
                const c = campaignByStore.get(s.id);
                return (
                  <span
                    key={s.id}
                    className={`rounded-full border px-2 py-0.5 text-[11px] ${
                      c
                        ? c.closedOn
                          ? "border-rose-200 bg-rose-50 text-rose-800"
                          : "border-emerald-200 bg-emerald-50 text-emerald-800"
                        : "border-slate-200 bg-slate-50 text-slate-500"
                    }`}
                  >
                    {s.name}: {c ? (c.closedOn ? `${c.name} — closed ${c.closedOn}` : c.name) : "no campaign"}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* ── 2. Daily entry ────────────────────────────────────────────── */}
      {companyAccount && canEnter && (
        <MetaSpendBox
          companyId={companyId}
          entryStores={companyStores.filter((s) => campaignByStore.has(s.id))}
          campaigns={companyCampaigns}
          account={companyAccount}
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
  companyId,
  account,
  entryStores,
  campaigns,
  today,
  editEntry,
}: {
  companyId: string;
  account: MetaAccountOption;
  entryStores: StoreRow[];
  campaigns: MetaCampaignOption[];
  today: string;
  editEntry: MetaEntryRow | null;
}) {
  const [state, action, pending] = useActionState(saveSpendEntry, EMPTY);
  const initialStoreId = editEntry ? campaigns.find((c) => c.id === editEntry.campaignId)?.storeId ?? "" : "";
  const [storeId, setStoreId] = useState(initialStoreId);
  const [currency, setCurrency] = useState(editEntry?.currency ?? account.currency);
  const [amount, setAmount] = useState(editEntry ? String(editEntry.amountSpent) : "");
  const [rate, setRate] = useState(
    editEntry ? String(editEntry.exchangeRate) : account.currency === "INR" ? "1" : "",
  );
  const [taxRate, setTaxRate] = useState(editEntry?.taxRate != null ? String(editEntry.taxRate) : "");
  const [spendDate, setSpendDate] = useState(editEntry?.spendDate ?? today);

  const campaign = campaigns.find((c) => c.storeId === storeId) ?? null;
  const preview = computeAmounts(Number(amount || 0), Number(rate || 0), taxRate ? Number(taxRate) : null);

  if (entryStores.length === 0) {
    return (
      <p className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
        No store campaign yet for this company. Save one in the setup box above, then type the daily spend here.
      </p>
    );
  }

  return (
    <form
      action={action}
      className={`rounded-xl border bg-white p-4 ${editEntry ? "border-amber-400 ring-1 ring-amber-200" : "border-slate-200"}`}
    >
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
            {entryStores.map((s) => {
              const c = campaigns.find((x) => x.storeId === s.id);
              return (
                <option key={s.id} value={c?.id ?? ""}>
                  {s.name} — {c?.name}{c?.closedOn ? ` (closed ${c.closedOn})` : ""}
                </option>
              );
            })}
          </select>
        </div>
        <div>
          <label className={labelClass} htmlFor="ms_date">Date *</label>
          <input
            id="ms_date"
            name="spend_date"
            type="date"
            required
            max={today}
            value={spendDate}
            onChange={(e) => setSpendDate(e.target.value)}
            className={inputClass}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor="ms_currency">Currency</label>
          <select
            id="ms_currency"
            name="currency"
            value={currency}
            onChange={(e) => {
              setCurrency(e.target.value);
              setRate(e.target.value === "INR" ? "1" : "");
            }}
            className={inputClass}
          >
            {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        <div>
          <label className={labelClass} htmlFor="ms_amount">Amount spent ({currency}) *</label>
          <input
            id="ms_amount"
            name="amount_spent"
            inputMode="decimal"
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0.00"
            className={inputClass}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor="ms_rate">1 {currency} = ? INR *</label>
          <input
            id="ms_rate"
            name="exchange_rate"
            inputMode="decimal"
            required
            value={rate}
            onChange={(e) => setRate(e.target.value)}
            placeholder="rate"
            className={inputClass}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor="ms_tax">Tax % (optional)</label>
          <input
            id="ms_tax"
            name="tax_rate"
            inputMode="decimal"
            value={taxRate}
            onChange={(e) => setTaxRate(e.target.value)}
            placeholder="0"
            className={inputClass}
          />
        </div>
        <div className="grid grid-cols-3 gap-2">
          <div>
            <label className={labelClass} htmlFor="ms_reach">Reach</label>
            <input id="ms_reach" name="reach" inputMode="numeric" defaultValue={editEntry?.reach ?? ""} className={inputClass} />
          </div>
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
          <input
            id="ms_notes"
            name="notes"
            defaultValue={editEntry?.note ?? ""}
            placeholder="Anything the approver should know"
            className={inputClass}
          />
        </div>
      </div>

      <input type="hidden" name="meta_company_id" value={companyId} />

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          name="submit_now"
          value="0"
          disabled={pending}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          {editEntry ? "Update draft" : "Save draft"}
        </button>
        <button
          name="submit_now"
          value="1"
          disabled={pending}
          className="rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
        >
          {pending ? "Saving…" : "Submit for approval"}
        </button>
        {state.error && <span className="text-xs font-medium text-red-600">{state.error}</span>}
        {state.success && <span className="text-xs font-medium text-emerald-700">{state.message}</span>}
      </div>
    </form>
  );
}
