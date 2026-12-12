"use client";

// 2026-12-11 — Daily Ad Spend entry (Meta Ads tab, manual).
//
// Why it looks like this: the employee types the day's spend and the numbers
// Meta showed on the same screen. Nothing is guessed — an empty metric stays
// empty ("not recorded"), and the INR total is computed by the server action
// from the rate + tax typed here. The form says what will be saved, and a
// duplicate day is refused with a message instead of overwriting quietly.
import { useActionState, useState } from "react";
import { createAdAccount, saveSpendEntry, type MetaActionState } from "./meta-actions";
import { computeAmounts, fmtInr } from "@/lib/meta-ads/spend-rules";
import type { MetaAccountOption, MetaCampaignOption, MetaEntryRow } from "./meta-types";

const EMPTY: MetaActionState = { error: null, success: false, message: "" };
const CURRENCIES = ["USD", "EUR", "GBP", "INR", "AUD", "CAD", "AED", "JPY"];

export function MetaSpendForm({
  campaigns,
  accounts,
  rates,
  today,
  canAddAccount,
  editEntry,
}: {
  campaigns: MetaCampaignOption[];
  accounts: MetaAccountOption[];
  rates: Record<string, number>;
  today: string;
  canAddAccount: boolean;
  editEntry?: MetaEntryRow | null;
}) {
  const [state, action, pending] = useActionState(saveSpendEntry, EMPTY);
  const [accountState, accountAction, accountPending] = useActionState(createAdAccount, EMPTY);
  const [currency, setCurrency] = useState(editEntry?.currency ?? "USD");
  const [amount, setAmount] = useState(editEntry ? String(editEntry.amountSpent) : "");
  const [rate, setRate] = useState(
    editEntry ? String(editEntry.exchangeRate) : String(rates.USD ?? ""),
  );
  const [taxRate, setTaxRate] = useState(editEntry?.taxRate != null ? String(editEntry.taxRate) : "");
  const [expanded, setExpanded] = useState(false);

  const preview = computeAmounts(Number(amount || 0), Number(rate || 0), taxRate ? Number(taxRate) : null);

  function pickCurrency(next: string) {
    setCurrency(next);
    setRate(next === "INR" ? "1" : String(rates[next] ?? ""));
  }

  return (
    <div className="space-y-4">
      {canAddAccount && (
        <details
          className="rounded-xl border border-slate-200 bg-white p-4"
          open={expanded}
          onToggle={(e) => setExpanded((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary className="cursor-pointer text-sm font-semibold text-slate-700">
            ➕ Add Meta ad account (one time)
          </summary>
          <form action={accountAction} className="mt-3 grid gap-3 sm:grid-cols-4">
            <input name="name" required placeholder="Account name" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            <input name="external_account_id" placeholder="Meta account id (optional)" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            <select name="currency" defaultValue="USD" className="rounded-lg border border-slate-300 px-3 py-2 text-sm">
              {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <button disabled={accountPending} className="rounded-lg bg-slate-800 px-3 py-2 text-sm font-semibold text-white hover:bg-slate-900 disabled:opacity-50">
              {accountPending ? "Saving…" : "Add account"}
            </button>
            {accountState.error && <p className="sm:col-span-4 text-xs text-red-600">{accountState.error}</p>}
            {accountState.success && <p className="sm:col-span-4 text-xs text-emerald-700">{accountState.message}</p>}
          </form>
        </details>
      )}

      {accounts.length === 0 ? (
        <p className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          No Meta ad account yet. {canAddAccount ? "Add one above" : "Ask an admin"} to add it, then campaigns can be created.
        </p>
      ) : campaigns.length === 0 ? (
        <p className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          No campaign yet. Create a campaign in the <b>Campaigns</b> tab first — every spend row belongs to one campaign.
        </p>
      ) : (
        <form action={action} className="rounded-xl border border-slate-200 bg-white p-4">
          {editEntry && <input type="hidden" name="entry_id" value={editEntry.id} />}
          <h3 className="text-sm font-semibold text-slate-800">
            {editEntry ? `Edit entry — ${editEntry.campaignName}, ${editEntry.spendDate}` : "Daily ad spend entry"}
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Amount in the account currency. INR value and tax are calculated from the rate you type, and the server
            recalculates them before saving.
          </p>

          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="text-xs font-medium text-slate-600">
              Advertising date
              <input type="date" name="spend_date" defaultValue={editEntry?.spendDate ?? today} max={today} required className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-800" />
            </label>
            <label className="text-xs font-medium text-slate-600 sm:col-span-2">
              Campaign
              <select name="campaign_id" required defaultValue={editEntry?.campaignId ?? ""} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-800">
                <option value="">Choose campaign…</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} — {c.accountName}{c.storeName ? ` · ${c.storeName}` : ""}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs font-medium text-slate-600">
              Currency
              <select name="currency" value={currency} onChange={(e) => pickCurrency(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-800">
                {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>

            <label className="text-xs font-medium text-slate-600">
              Amount spent ({currency})
              <input name="amount_spent" inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-800" />
            </label>
            <label className="text-xs font-medium text-slate-600">
              1 {currency} = ? INR
              <input name="exchange_rate" inputMode="decimal" required value={rate} onChange={(e) => setRate(e.target.value)} placeholder="rate" className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-800" />
            </label>
            <label className="text-xs font-medium text-slate-600">
              Tax % (optional)
              <input name="tax_rate" inputMode="decimal" value={taxRate} onChange={(e) => setTaxRate(e.target.value)} placeholder="0" className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-800" />
            </label>
            <div className="rounded-lg bg-slate-50 p-2 text-xs text-slate-700">
              <div>Spend: <b>{fmtInr(preview.amountInr)}</b></div>
              <div>Tax: <b>{fmtInr(preview.taxAmountInr)}</b></div>
              <div>Total: <b>{fmtInr(preview.totalExpenseInr)}</b></div>
            </div>

            <label className="text-xs font-medium text-slate-600">
              Impressions
              <input name="impressions" inputMode="numeric" defaultValue={editEntry?.impressions ?? ""} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </label>
            <label className="text-xs font-medium text-slate-600">
              Reach
              <input name="reach" inputMode="numeric" defaultValue={editEntry?.reach ?? ""} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </label>
            <label className="text-xs font-medium text-slate-600">
              Clicks
              <input name="clicks" inputMode="numeric" defaultValue={editEntry?.clicks ?? ""} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </label>
            <label className="text-xs font-medium text-slate-600">
              Link clicks
              <input name="link_clicks" inputMode="numeric" defaultValue={editEntry?.linkClicks ?? ""} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </label>
            <label className="text-xs font-medium text-slate-600">
              Meta purchases
              <input name="meta_purchases" inputMode="numeric" defaultValue={editEntry?.metaPurchases ?? ""} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </label>
            <label className="text-xs font-medium text-slate-600">
              Meta purchase value ({currency})
              <input name="meta_purchase_value" inputMode="decimal" defaultValue={editEntry?.metaPurchaseValue ?? ""} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </label>
            <label className="text-xs font-medium text-slate-600">
              Payment method
              <select name="payment_method" defaultValue={editEntry?.paymentMethod ?? ""} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
                <option value="">—</option>
                <option>Card</option>
                <option>Bank</option>
                <option>Wallet</option>
                <option>Credit</option>
              </select>
            </label>
            <label className="text-xs font-medium text-slate-600">
              Billing reference
              <input name="billing_reference" defaultValue={editEntry?.billingReference ?? ""} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </label>
            <label className="text-xs font-medium text-slate-600 sm:col-span-2 lg:col-span-4">
              Remarks
              <input name="notes" defaultValue={editEntry?.note ?? ""} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" placeholder="Anything the approver should know" />
            </label>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button name="submit_now" value="0" disabled={pending} className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
              {editEntry ? "Update draft" : "Save draft"}
            </button>
            <button name="submit_now" value="1" disabled={pending} className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
              {pending ? "Saving…" : "Submit for approval"}
            </button>
            {state.error && <span className="text-xs font-medium text-red-600">{state.error}</span>}
            {state.success && <span className="text-xs font-medium text-emerald-700">{state.message}</span>}
          </div>
        </form>
      )}
    </div>
  );
}
