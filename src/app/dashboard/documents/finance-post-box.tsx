"use client";

// 2026-10-29 — the Finance-ledger gate for Purchase / Printing bills.
//
// User: "jab tak usko finance ledger se company se bheja nahi jaye ... ledger
// ya bill pass register me reflect nahi hoga" and "baad me bhi finance ledger
// me bhejne ke baad bhi company change ki ja sake".
//
// One box per vendor invoice:
//  - NOT sent yet → pick the company that actually books this bill, confirm the
//    payable (pre-filled with the invoice's own grand total — editable for a
//    reviewed amount), press Send. Nothing has reached Bill Payment / Party
//    Ledger before this click.
//  - Already sent → shows which company holds it and offers Change company,
//    which MOVES the existing ledger row (payments and notes travel with it)
//    instead of forcing a delete + re-post (the old duplicate-entry trap).
import { useActionState, useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  moveBillFinanceCompany,
  removePurchaseBillFromFinance,
  sendPurchaseBillInvoiceToFinance,
  type FinancePostState,
  type SimpleResult,
} from "./actions";
import { RoundOffField } from "./round-off-field";

const initialPost: FinancePostState = { error: null, success: null };
const initialMove: SimpleResult = { error: null, success: false };
const inputClass =
  "rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900 outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500";

/**
 * 2026-10-29 — "finance ledger me bhejne ke baad bhi company change ki ja
 * sake": a one-line mover for a bill that is already in the Finance ledger
 * (Courier / Duty / anything with a bill_pass_register row). It MOVES the same
 * entry — payments and notes stay attached — instead of delete + re-post.
 */
export function FinanceCompanyMover({
  billPassRegisterId,
  currentCompanyId,
  companies,
}: {
  billPassRegisterId: string | null;
  currentCompanyId: string | null;
  companies: { id: string; name: string }[];
}) {
  const [state, action, pending] = useActionState(moveBillFinanceCompany, initialMove);
  if (!billPassRegisterId) return null;
  const current = currentCompanyId ?? companies[0]?.id ?? "";
  const nameOf = (id: string) => companies.find((c) => c.id === id)?.name ?? "—";
  return (
    <div className="mt-1 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-600">
      {state.success ? (
        <span className="text-green-700">
          ✓ Company changed — the same Finance entry now sits in the new company.
          {state.notice && <span className="mt-0.5 block text-slate-600">{state.notice}</span>}
        </span>
      ) : (
        <form action={action} className="flex flex-wrap items-center gap-1.5">
          <input type="hidden" name="bill_pass_register_id" value={billPassRegisterId} />
          <span>Booked in <strong>{nameOf(current)}</strong> —</span>
          <select name="company_id" defaultValue={current} className={inputClass} aria-label="Move this bill to another company">
            {companies.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
          <button
            type="submit"
            disabled={pending}
            className="rounded border border-slate-300 bg-white px-2 py-0.5 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            {pending ? "Moving…" : "↔ Change company"}
          </button>
          <span className="text-[10px] text-slate-400">keeps this invoice&apos;s number and payments</span>
        </form>
      )}
      {state.error && <p className="mt-0.5 text-red-700">{state.error}</p>}
    </div>
  );
}

export function PurchaseFinanceBox({
  billIds,
  companies,
  defaultCompanyId,
  total,
  sent,
  postedCount = 0,
  postedTotal = 0,
  canRemoveFromFinance = false,
}: {
  billIds: string[];
  companies: { id: string; name: string }[];
  /** The bill's own company — pre-selected, but the booking company wins. */
  defaultCompanyId: string | null;
  /** Invoice payable (sum of the item rows) — the amount being posted. */
  total: number;
  /** Existing Finance entry for this invoice, if any. */
  sent: { billPassRegisterId: string; companyId: string } | null;
  /** How many of this invoice's item rows already have a ledger row. */
  postedCount?: number;
  /** What those already-posted rows add up to. */
  postedTotal?: number;
  /** 2026-12-08g — Admin only: reveals "Remove from Finance". */
  canRemoveFromFinance?: boolean;
}) {
  const [postState, postAction, postPending] = useActionState(sendPurchaseBillInvoiceToFinance, initialPost);
  const [moveState, moveAction, movePending] = useActionState(moveBillFinanceCompany, initialMove);
  // 2026-11-01 — an invoice can be HALF booked ("ledger me 11,482.80 dikha
  // raha, aana 18,460 chahiye"): some item rows have a ledger row, the rest
  // never reached Finance. Only a fully booked invoice counts as sent; the
  // remaining amount is what its box offers to post, so the ledger can be
  // completed to the real bill total instead of staying short for ever.
  // 2026-12-02 — counts alone were not enough: 13 of 13 items booked with
  // ₹48,384 against a ₹53,445 bill showed a green "In Finance ledger ✓" while
  // the ledger was short. Only a fully booked invoice whose AMOUNTS also add up
  // counts as sent; anything else stays in the amber "short by ₹…" state and
  // can be completed.
  const fullyPosted = postedCount >= billIds.length && Math.abs(postedTotal - total) <= 0.01;
  const partiallyPosted = postedCount > 0 && !fullyPosted;
  const remaining = Math.max(0, Math.round((total - postedTotal) * 100) / 100);
  const amountToPost = partiallyPosted ? remaining : total;

  const [open, setOpen] = useState(false);
  const [companyId, setCompanyId] = useState(sent?.companyId || defaultCompanyId || companies[0]?.id || "");
  const [amount, setAmount] = useState(amountToPost.toFixed(2));
  const [reviewed, setReviewed] = useState(false);

  // Keep the amount in step with the invoice (or with what is still unbooked)
  // until the server data changes — after a post the figure updates itself.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAmount(amountToPost.toFixed(2));
  }, [amountToPost]);

  const companyName = (id: string) => companies.find((c) => c.id === id)?.name ?? "—";

  if (sent && fullyPosted) {
    const current = sent.companyId;
    const moved = moveState.success;
    return (
      <div className="mt-1.5 rounded-lg border border-green-200 bg-green-50/60 px-2.5 py-1.5 text-[11px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-green-800">
            ✓ In Finance ledger · {companyName(current)} — showing in Bill Payment / Party Ledger under this same company.
          </span>
          <div className="flex shrink-0 flex-wrap gap-1.5">
          {canRemoveFromFinance && <PurchaseRemoveFromFinance billIds={billIds} />}
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="rounded border border-slate-300 bg-white px-2 py-0.5 font-medium text-slate-600 hover:bg-slate-50"
          >
            {open ? "Close" : "↔ Change company"}
          </button>
          </div>
        </div>
        {moved && (
          <p className="mt-1 text-green-700">
            Company changed — the same ledger entry (with its payments) now sits in the new company.
            {moveState.notice && <span className="mt-0.5 block text-slate-600">{moveState.notice}</span>}
          </p>
        )}
        {moveState.error && <p className="mt-1 text-red-700">{moveState.error}</p>}
        {open && (
          <form action={moveAction} className="mt-1.5 flex flex-wrap items-end gap-2">
            <input type="hidden" name="bill_pass_register_id" value={sent.billPassRegisterId} />
            <div>
              <label className="mb-0.5 block text-[10px] font-medium text-slate-500" htmlFor={`move_${sent.billPassRegisterId}`}>
                Move this bill to
              </label>
              <select id={`move_${sent.billPassRegisterId}`} name="company_id" defaultValue={current} className={inputClass}>
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              disabled={movePending}
              className="rounded-lg bg-slate-800 px-3 py-1 font-semibold text-white hover:bg-slate-700 disabled:opacity-50"
            >
              {movePending ? "Moving…" : "Change company"}
            </button>
            <span className="text-[10px] text-slate-500">
              Payments, notes and the invoice number stay exactly as they are.
            </span>
          </form>
        )}
      </div>
    );
  }

  return (
    <div className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50/60 px-2.5 py-1.5 text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-amber-900">
          {partiallyPosted ? (
            <>
              ⚠ <strong>Partly</strong> in the Finance ledger — ₹{postedTotal.toFixed(2)} of ₹{total.toFixed(2)} is booked
              ({postedCount} of {billIds.length} items), so the ledger is short by ₹{remaining.toFixed(2)}.
            </>
          ) : (
            <>
              ⚠ Not in the Finance ledger yet — it will <strong>not</strong> appear in Bill Payment / Party Ledger until you send it.
            </>
          )}
        </span>
        <div className="flex shrink-0 flex-wrap gap-1.5">
          {canRemoveFromFinance && postedCount > 0 && <PurchaseRemoveFromFinance billIds={billIds} />}
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="rounded border border-amber-300 bg-white px-2 py-0.5 font-medium text-amber-700 hover:bg-amber-100"
          >
            {open ? "Close" : "➜ Send to Finance"}
          </button>
        </div>
      </div>
      {postState.success && <p className="mt-1 text-green-700">{postState.success}</p>}
      {postState.error && <p className="mt-1 text-red-700">{postState.error}</p>}
      {open && (
        <form action={postAction} className="mt-1.5 space-y-1.5">
          <input type="hidden" name="purchase_bill_ids" value={JSON.stringify(billIds)} />
          <input type="hidden" name="confirm_reviewed_amount" value={reviewed ? "1" : "0"} />
          <div className="flex flex-wrap items-end gap-2">
            <div>
              <label className="mb-0.5 block text-[10px] font-medium text-slate-500" htmlFor={`post_co_${billIds[0] ?? "x"}`}>
                Company that books this bill
              </label>
              <select
                id={`post_co_${billIds[0] ?? "x"}`}
                name="company_id"
                value={companyId}
                onChange={(e) => setCompanyId(e.target.value)}
                className={inputClass}
              >
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-0.5 block text-[10px] font-medium text-slate-500" htmlFor={`post_amt_${billIds[0] ?? "x"}`}>
                Amount payable{partiallyPosted ? " (still unbooked)" : ""}
              </label>
              <input
                id={`post_amt_${billIds[0] ?? "x"}`}
                name="total_amt"
                type="number"
                step="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className={`${inputClass} w-28`}
              />
            </div>
            <div className="min-w-40 flex-1">
              <label className="mb-0.5 block text-[10px] font-medium text-slate-500" htmlFor={`post_rem_${billIds[0] ?? "x"}`}>
                Remark (optional)
              </label>
              <input id={`post_rem_${billIds[0] ?? "x"}`} name="remark" className={`${inputClass} w-full`} />
            </div>
            <button
              type="submit"
              disabled={postPending}
              className="rounded-lg bg-amber-500 px-3 py-1 font-semibold text-white hover:bg-amber-600 disabled:opacity-50"
            >
              {postPending ? "Sending…" : "Confirm — Send to Finance"}
            </button>
          </div>
          {/* 2026-10-29e — round-off belongs to this same moment: "kaha par
              kare — bill pass me roundoff ho jayega kya?" The Amount above is
              the invoice's gross; this signed figure is ADDED to it server-side
              before the ledger row is written, so Purchase / Printing reach
              Finance at the round figure too — same control Courier and Duty
              now use. */}
          <RoundOffField
            id={`post_ro_${billIds[0] ?? "x"}`}
            payable={Number(amount) || 0}
            label="Round Off at Bill Pass"
            hint="Applied to the amount posted to the Finance ledger — + rounds up, − rounds down."
          />
          {/* 2026-12-02 — the Amount above starts at the invoice total, but it
              was editable and the form posted whatever was on screen: when the
              list had not refreshed after the last item was saved, a stale
              partial figure went to the ledger (invoices 334 / 337 / 343 came
              out short by ₹5,061 / ₹6,552 / ₹19,931.79). The server now refuses
              any amount the bill does not support; this is where the admin
              approves a genuinely different (reviewed) figure. */}
          {Math.abs((Number(amount) || 0) - (partiallyPosted ? remaining : total)) > 0.01 && (
            <div className="rounded border border-red-200 bg-red-50 px-2 py-1.5 text-[11px] text-red-800">
              <p>
                ⚠ This invoice&apos;s items total ₹{(partiallyPosted ? remaining : total).toFixed(2)} — the amount above is
                ₹{((Number(amount) || 0) - (partiallyPosted ? remaining : total)).toFixed(2)} different. Nothing has been
                adjusted on this bill, so it will be refused unless you confirm.
              </p>
              <label className="mt-1 flex items-center gap-1.5 font-medium">
                <input type="checkbox" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} />
                Post this reviewed amount (discount / short supply — recorded in the audit log)
              </label>
            </div>
          )}
          <p className="text-[10px] text-slate-500">
            One ledger entry is created for this whole vendor invoice ({billIds.length} item{billIds.length === 1 ? "" : "s"}), in the
            company picked above.
          </p>
        </form>
      )}
    </div>
  );
}

/**
 * 2026-12-08g — "Remove from Finance" for a posted Purchase / Printing
 * invoice.
 *
 * "ek baar finance register ko bhejne ke baad delete nahi kiya ja raha": the
 * box above offered only "Change company" and the bill's own Delete refused
 * while the ledger entry existed, so a wrong invoice was stuck in Finance. This
 * pulls the invoice's ledger rows back out (bill + items stay in Documents) so
 * it can be fixed and sent again.
 *
 * Admin only (permissions_admin, enforced server-side) and audited. A ledger
 * entry that already has Bill Payment rows needs the second, explicit yes —
 * the server refuses the first attempt and returns the count and amount, which
 * is what the tick box below names.
 */
function PurchaseRemoveFromFinance({ billIds }: { billIds: string[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [payAck, setPayAck] = useState<{ count: number; total: number } | null>(null);
  const [ackPayments, setAckPayments] = useState(false);

  async function run(confirmPayments: boolean) {
    setError(null);
    const res = await removePurchaseBillFromFinance(billIds, confirmPayments);
    if (res.success) {
      setPayAck(null);
      setAckPayments(false);
      setOpen(false);
      router.refresh();
      return;
    }
    if (res.paymentCount) {
      setPayAck({ count: res.paymentCount, total: res.paymentTotal ?? 0 });
      setAckPayments(false);
    }
    setError(res.error ?? "Could not remove this invoice from Finance.");
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="Admin only — removes this invoice's Finance-ledger entry (audited); the bill and its items stay here"
        className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 font-medium text-amber-800 hover:bg-amber-100"
      >
        🔓 Remove from Finance
      </button>
    );
  }

  return (
    <div className="w-full rounded-lg border border-amber-300 bg-amber-50 p-2 text-amber-900">
      <p className="font-semibold">Remove this invoice from the Finance ledger?</p>
      <p className="mt-0.5">
        Its Bill Payment / Party Ledger entry disappears (this is logged). The bill and its items stay
        here, so it can be fixed and sent to Finance again.
      </p>
      {payAck && (
        <label className="mt-1.5 flex items-start gap-1.5 font-semibold">
          <input
            type="checkbox"
            checked={ackPayments}
            onChange={(e) => setAckPayments(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            Also delete the {payAck.count} payment{payAck.count === 1 ? "" : "s"} (₹
            {payAck.total.toLocaleString("en-IN", { maximumFractionDigits: 2 })}) — I understand this
            payment history is removed.
          </span>
        </label>
      )}
      {error && <p className="mt-1 text-red-700">{error}</p>}
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        <button
          type="button"
          disabled={pending || (!!payAck && !ackPayments)}
          onClick={() =>
            startTransition(async () => {
              await run(!!payAck);
            })
          }
          className="rounded border border-red-200 bg-red-50 px-2 py-0.5 font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50"
        >
          {pending ? "Removing…" : payAck ? "Delete payments & remove from Finance" : "Remove from Finance"}
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() => {
            setOpen(false);
            setPayAck(null);
            setAckPayments(false);
            setError(null);
          }}
          className="rounded border border-slate-300 bg-white px-2 py-0.5 font-medium text-slate-600 hover:bg-slate-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
