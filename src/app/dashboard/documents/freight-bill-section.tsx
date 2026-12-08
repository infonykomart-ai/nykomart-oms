"use client";

import { useActionState, useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { PrintDialog } from "@/components/print-dialog";
import {
  saveFreightBill,
  deleteFreightBill,
  removeCourierBillFromFinance,
  assignFreightAwb,
  deleteFreightAwbAssignment,
  lookupOrderForReconciliation,
  bulkAssignFreightAwbs,
  updateFreightAwbAssignmentNotes,
  sendFreightBillToFinance,
  sendDutyBillToFinance,
  resyncFreightBillFinanceAmount,
  resyncDutyBillFinanceAmount,
  updateFreightBillDetails,
  type DocFormState,
  type ReconciliationLookup,
  type SimpleResult,
  type BulkAwbResult,
  type RelatedNote,
} from "./actions";
import { groupPartyOptions, type PartyOption } from "./party-options";
import { RelatedNotesBadge } from "./related-notes-badge";
import { RoundOffField } from "./round-off-field";
import { FinanceCompanyMover } from "./finance-post-box";
// 2026-09-15 — 📄 View opens this bill's read-only statement sheet. The
// bill_pass_register id comes from the first related note (present only
// after Send to Finance); before that the bill has no Finance row yet and
// the button doesn't render — the statement IS the finance-ledger record.
import { BillStatementDialog } from "@/components/bill-statement-dialog";

const initialFormState: DocFormState = { error: null, success: null };
const initialSimple: SimpleResult = { error: null, success: false };
const inputClass =
  "w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500";
const labelClass = "mb-1 block text-xs font-medium text-slate-500";

export type FreightBillAssignment = {
  id: string;
  order_ref_no: string;
  bill_weight_kg: number | null;
  dimensional_weight_kg: number | null;
  difference_amt: number | null;
  // 2026-09-01: booking-cost-vs-billed-cost recheck — see
  // db/2026-09-01-multi-courier-booking-and-freight-recon.sql.
  billed_freight_amt: number | null;
  // 2026-09-21 per-AWB charge breakup (see the schema comment on
  // freight_bill_awb_assignments) — read here so each row can show that AWB's
  // own GST and total instead of only the invoice-level figure.
  billed_base_amt: number | null;
  billed_fuel_amt: number | null;
  billed_remote_amt: number | null;
  billed_other_amt: number | null;
  billed_gst_amt: number | null;
  /** 2026-10-28e — this AWB's own round-off (entered at assignment time). */
  round_off_amt: number | null;
  booked_freight_amt: number | null;
  booked_currency: string | null;
  booked_amount_source: "api" | "rate_card_estimate" | "manual" | null;
  credit_note_no: string | null;
  credit_note_date: string | null;
  credit_note_amt: number | null;
  debit_note_no: string | null;
  debit_note_date: string | null;
  debit_note_amt: number | null;
  remark: string | null;
};

export type FreightBillRow = {
  id: string;
  invoice_no: string;
  invoice_date: string | null;
  bill_weight_kg: number | null;
  freight_amt: number;
  fuel_amt: number;
  other_charges: number;
  total_amt: number | null;
  gst_18pct_amt: number | null;
  gross_total_amt: number | null;
  credit_note_no: string | null;
  credit_note_date: string | null;
  credit_note_amt: number;
  /** 2026-10-24b — round-figure adjustment; net payable = gross + this. */
  round_off_amt?: number;
  assignments: FreightBillAssignment[];
  sentToFinance: boolean;
  /** 2026-10-29 — its Finance ledger row (for the company mover). */
  financeBprId?: string | null;
  financeCompanyId?: string | null;
  // 2026-08-17: which courier/vendor party issued this bill — optional
  // (existing bills + PDF/CSV imports won't have this), see actions.ts's
  // comment on FreightBillParams.vendorPartyId for why this was added.
  vendor_party_id: string | null;
  vendor_name: string | null;
  // 2026-08-27 (later same day) — real linked Credit/Debit Note records
  // (via bill_pass_register once this bill has been sent to Finance) —
  // distinct from the free-text credit_note_no/debit_note_no fields
  // above/on each assignment, which are just manual notes, not links to
  // actual note records.
  related_notes: RelatedNote[];
};

// Courier Bill (freight_bills) — an invoice-level header covering MANY
// AWBs/orders at once (can span all 3 companies — see actions.ts's header
// comment), so this is NOT a flat create-form like the other doc types:
// it's a header create-form + a list of headers, each expandable to
// assign AWBs (one at a time, or in bulk — 2026-08-12 round 10) and to
// see/remove its already-assigned AWBs, plus (round 10) send the whole
// bill to the Finance ledger once reviewed.
export function FreightBillSection({
  bills,
  companies,
  parties,
  filter,
  canSeeAudit,
  canRemoveFromFinance,
}: {
  bills: FreightBillRow[];
  companies: { id: string; name: string }[];
  parties: PartyOption[];
  // Admin only: entry/updated stamps.
  canSeeAudit: boolean;
  // 2026-12-08h — Admin (employee_admin or permissions_admin): reveals
  // "Remove from Finance and edit".
  canRemoveFromFinance: boolean;
  // 2026-08-22: current {vendor, from, to} filter values (from page.tsx's
  // searchParams via document-entry-tabs.tsx) — used only to pre-fill the
  // filter form below with `defaultValue` after a GET-form round-trip;
  // `bills` itself already arrives pre-filtered from the server.
  filter: { vendor: string; from: string; to: string };
}) {
  const [state, formAction, pending] = useActionState(saveFreightBill, initialFormState);
  const partyGroups = groupPartyOptions(parties);
  // 2026-10-28 — the new Courier Bill's amount fields are held in state so the
  // round-off control can show the payable it is rounding: gross is exactly
  // (freight + fuel + other) × 1.18, the same generated column the save uses.
  const [freightAmt, setFreightAmt] = useState("");
  const [fuelAmt, setFuelAmt] = useState("");
  const [otherAmt, setOtherAmt] = useState("");
  const amountOr0 = (v: string) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const preRoundBase = Math.round((amountOr0(freightAmt) + amountOr0(fuelAmt) + amountOr0(otherAmt)) * 100) / 100;
  const preRoundPayable = Math.round(preRoundBase * 1.18 * 100) / 100;

  return (
    <div className="space-y-4">
      <form action={formAction} className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
        <h3 className="text-sm font-semibold text-slate-900">New Courier Bill</h3>
        {state.error && <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">{state.error}</p>}
        {state.success && (
          <p className="rounded-lg bg-green-50 px-3 py-2 text-xs text-green-800">
            Courier Bill saved — <strong>{state.success.docNo}</strong>.
          </p>
        )}
        {/* 2026-08-17: "SABHI PARTY KE LADGER BHI NAHI BANE" — optional (not
            required, so this doesn't block saving a bill before the courier
            has been added to Party Master), but selecting it here is what
            lets this bill later show up in that courier's Party Ledger. */}
        <div>
          <label className={labelClass} htmlFor="fb_party">Vendor / Courier Party</label>
          <select id="fb_party" name="vendor_party_id" defaultValue="" className={inputClass}>
            <option value="">— Not linked to a party yet —</option>
            {partyGroups.map((g) => (
              <optgroup key={g.label} label={g.label}>
                {g.parties.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelClass} htmlFor="fb_inv_no">Invoice No. *</label>
            <input id="fb_inv_no" name="invoice_no" required className={inputClass} />
          </div>
          <div>
            <label className={labelClass} htmlFor="fb_inv_date">Invoice Date</label>
            <input id="fb_inv_date" name="invoice_date" type="date" className={inputClass} />
          </div>
          <div>
            <label className={labelClass} htmlFor="fb_weight">Bill Weight (kg)</label>
            <input id="fb_weight" name="bill_weight_kg" type="number" step="0.01" className={inputClass} />
          </div>
          <div>
            <label className={labelClass} htmlFor="fb_freight">Freight Amt</label>
            <input id="fb_freight" name="freight_amt" type="number" step="0.01" value={freightAmt} onChange={(e) => setFreightAmt(e.target.value)} className={inputClass} />
          </div>
          <div>
            <label className={labelClass} htmlFor="fb_fuel">Fuel Amt</label>
            <input id="fb_fuel" name="fuel_amt" type="number" step="0.01" value={fuelAmt} onChange={(e) => setFuelAmt(e.target.value)} className={inputClass} />
          </div>
          <div>
            <label className={labelClass} htmlFor="fb_other">Other Charges</label>
            <input id="fb_other" name="other_charges" type="number" step="0.01" value={otherAmt} onChange={(e) => setOtherAmt(e.target.value)} className={inputClass} />
          </div>
          {/* 2026-10-24b — "SABHI PARKAR KE BILLS ME ROUND FIGURE SET KARNE KA
              OPTION AAYE FREIGHT DUTY ...": negative rounds the payable down,
              positive up; the ledger hand-off below starts at gross + this.
              2026-10-28 — now the shared +/− control, with the round-figure
              shortcuts, same as Purchase / Printing bills. */}
          <RoundOffField
            id="fb_round_new"
            payable={preRoundPayable}
            baseAmount={preRoundBase}
            gstAmount={Math.round((preRoundPayable - preRoundBase) * 100) / 100}
            gstLabel="GST 18% (CGST 9% + SGST 9%)"
          />
        </div>

        {/* 2026-08-12: "shipment ke against me courier ka credit note
            aagya" — optional, only fill in if the courier actually issued
            one against this invoice. */}
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
          <div className="mb-1.5 text-xs font-medium text-amber-800">Courier Credit Note (if any) — whole-invoice level</div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <label className={labelClass} htmlFor="fb_cn_no">Credit Note No.</label>
              <input id="fb_cn_no" name="credit_note_no" className={inputClass} placeholder="optional" />
            </div>
            <div>
              <label className={labelClass} htmlFor="fb_cn_date">Credit Note Date</label>
              <input id="fb_cn_date" name="credit_note_date" type="date" className={inputClass} />
            </div>
            <div>
              <label className={labelClass} htmlFor="fb_cn_amt">Credit Note Amt</label>
              <input id="fb_cn_amt" name="credit_note_amt" type="number" step="0.01" className={inputClass} placeholder="0" />
            </div>
          </div>
        </div>
        <button
          type="submit"
          disabled={pending}
          className="w-full rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-white transition hover:bg-amber-600 disabled:opacity-50"
        >
          {pending ? "Saving..." : "Save Courier Bill"}
        </button>
      </form>

      <div className="space-y-2">
        <h3 className="text-sm font-semibold text-slate-700">Recent Courier Bills</h3>
        <form method="get" action="/dashboard/documents" className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
          <input type="hidden" name="tab" value="courier-bill" />
          <div>
            <label className="mb-0.5 block text-[11px] font-medium text-slate-500" htmlFor="fbVendor">Vendor / Courier</label>
            <select id="fbVendor" name="fbVendor" defaultValue={filter.vendor} className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs outline-none focus:border-amber-500">
              <option value="">All</option>
              {partyGroups.map((g) => (
                <optgroup key={g.label} label={g.label}>
                  {g.parties.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-0.5 block text-[11px] font-medium text-slate-500" htmlFor="fbFrom">From</label>
            <input id="fbFrom" name="fbFrom" type="date" defaultValue={filter.from} className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs outline-none focus:border-amber-500" />
          </div>
          <div>
            <label className="mb-0.5 block text-[11px] font-medium text-slate-500" htmlFor="fbTo">To</label>
            <input id="fbTo" name="fbTo" type="date" defaultValue={filter.to} className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs outline-none focus:border-amber-500" />
          </div>
          <button type="submit" className="rounded-lg bg-slate-800 px-3 py-1 text-xs font-semibold text-white hover:bg-slate-700">
            Filter
          </button>
          <a href="/dashboard/documents?tab=courier-bill" className="text-[11px] text-slate-400 underline">Clear</a>
        </form>
        {bills.map((b) => (
          <FreightBillCard
            key={b.id}
            bill={b}
            companies={companies}
            parties={parties}
            canSeeAudit={canSeeAudit}
            canRemoveFromFinance={canRemoveFromFinance}
          />
        ))}
        {bills.length === 0 && <p className="text-xs text-slate-400">None created yet.</p>}
      </div>
    </div>
  );
}

function FreightBillCard({
  bill,
  companies,
  parties,
  canSeeAudit,
  canRemoveFromFinance,
}: {
  bill: FreightBillRow;
  companies: { id: string; name: string }[];
  parties: PartyOption[];
  canSeeAudit: boolean;
  /** 2026-12-08h — Admin: reveals "Remove from Finance & edit". */
  canRemoveFromFinance: boolean;
}) {
  const router = useRouter();
  const [expanded, setExpanded] = useState(false);
  const [bulkMode, setBulkMode] = useState(false);
  const [financeMode, setFinanceMode] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  // 2026-12-08f — payments found on the mirrored entry: the server's count is
  // shown here and must be ticked before the unlink is attempted again.
  const [payAck, setPayAck] = useState<{ count: number; total: number } | null>(null);
  const [ackPayments, setAckPayments] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [editState, editAction, editPending] = useActionState(updateFreightBillDetails, initialSimple);
  const partyGroups = groupPartyOptions(parties);

  useEffect(() => {
    if (editState.success) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setEditMode(false);
    }
  }, [editState.success]);

  // 2026-12-08e — unlink the Finance mirror right here, then open the edit
  // form, so a wrong bill no longer needs a detour through the Party Ledger.
  // The mirror is what the ledger shows; the bill + its AWBs stay put.
  // 2026-12-08f — a mirrored bill that already has payments needs a second,
  // explicit yes before its payment history goes: the server refuses the first
  // attempt and hands back the count/amount, and the panel below shows the same
  // tick box the Party Ledger uses.
  async function runRemoveFromFinance(confirmPayments: boolean) {
    setDeleteError("");
    const result = await removeCourierBillFromFinance(bill.id, confirmPayments);
    if (result.success) {
      setPayAck(null);
      setAckPayments(false);
      setEditMode(true);
      // Re-fetch the server data so "in Bill Pass Register" / the mover go away.
      router.refresh();
      return;
    }
    if (result.paymentCount) {
      setPayAck({ count: result.paymentCount, total: result.paymentTotal ?? 0 });
      setAckPayments(false);
    }
    setDeleteError(result.error ?? "Could not remove this bill from Finance.");
  }

  function handleRemoveFromFinance() {
    if (payAck) {
      void runRemoveFromFinance(ackPayments);
      return;
    }
    if (
      !window.confirm(
        `Remove Courier Bill "${bill.invoice_no}" from the Finance ledger so it can be edited?\n\nIts party-ledger entry disappears (this is logged). The bill and its AWBs stay here.`
      )
    )
      return;
    startTransition(async () => {
      await runRemoveFromFinance(false);
    });
  }

  function handleDeleteBill() {
    if (!window.confirm(`Delete Courier Bill "${bill.invoice_no}"? This cannot be undone.`)) return;
    setDeleteError("");
    startTransition(async () => {
      const result = await deleteFreightBill(bill.id);
      if (result.error) setDeleteError(result.error);
    });
  }

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3 text-xs">
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-1.5 font-medium text-slate-900">
            {bill.invoice_no}
            <RelatedNotesBadge notes={bill.related_notes} />
            {bill.related_notes[0] && <BillStatementDialog billId={bill.related_notes[0].billPassRegisterId} />}
          </div>
          <div className="text-slate-400">
            {bill.invoice_date ?? "—"} · {bill.assignments.length} AWB(s) assigned
            {bill.sentToFinance && <span className="ml-1 text-green-700">· ✓ in Bill Pass Register</span>}
          </div>
          {/* 2026-10-29 — a posted courier bill can still be moved to the company
              that actually books it, without deleting and re-posting it. */}
          {bill.sentToFinance && (
            <FinanceCompanyMover billPassRegisterId={bill.financeBprId ?? null} currentCompanyId={bill.financeCompanyId ?? null} companies={companies} />
          )}
          <div className={bill.vendor_name ? "text-slate-500" : "text-amber-600"}>
            {bill.vendor_name ? `🚚 ${bill.vendor_name}` : "⚠ No vendor/courier party linked — won't appear in a Party Ledger"}
          </div>
        </div>
        <div className="text-right">
          <div className="text-slate-700">₹{bill.gross_total_amt ?? bill.total_amt ?? 0}</div>
          <div className="text-slate-400">
            Freight ₹{bill.freight_amt} + Fuel ₹{bill.fuel_amt} + Other ₹{bill.other_charges}
          </div>
          {bill.credit_note_amt > 0 && (
            <div className="text-purple-700">
              CN {bill.credit_note_no ?? "—"} · −₹{bill.credit_note_amt}
            </div>
          )}
        </div>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-1.5">
        <p className="text-red-600">{deleteError}</p>
        <div className="flex shrink-0 flex-wrap gap-1.5">
          <PrintDialog
            href={`/dashboard/documents/freight-bills/${bill.id}/report`}
            label="📄 Report / PDF"
            title="Freight / Courier Bill"
          />
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="rounded border border-slate-300 bg-white px-2 py-0.5 font-medium text-slate-600 hover:bg-slate-50"
          >
            {expanded ? "Hide AWBs" : "Assign / View AWBs"}
          </button>
          <button
            type="button"
            onClick={() => setEditMode((v) => !v)}
            className="rounded border border-slate-300 bg-white px-2 py-0.5 font-medium text-slate-600 hover:bg-slate-50"
          >
            ✏️ Edit Bill
          </button>
          {!bill.sentToFinance && (
            <button
              type="button"
              onClick={() => setFinanceMode((v) => !v)}
              className="rounded border border-green-200 bg-green-50 px-2 py-0.5 font-medium text-green-700 hover:bg-green-100"
            >
              💰 Send to Bill Pass Register
            </button>
          )}
          {canRemoveFromFinance && bill.sentToFinance && (
            <button
              type="button"
              disabled={isPending}
              onClick={handleRemoveFromFinance}
              title="Admin only — deletes this bill's Finance-ledger entry (audited) and opens the edit form"
              className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
            >
              🔓 Remove from Finance &amp; edit
            </button>
          )}
          <button
            type="button"
            disabled={isPending}
            onClick={handleDeleteBill}
            className="rounded border border-red-200 bg-red-50 px-2 py-0.5 font-medium text-red-600 hover:bg-red-100 disabled:opacity-50"
          >
            Delete
          </button>
        </div>
      </div>

      {payAck && (
        <div className="mt-2 rounded-lg border border-amber-300 bg-amber-50 p-2 text-amber-900">
          <label className="flex items-start gap-1.5 font-semibold">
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
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            <button
              type="button"
              disabled={isPending || !ackPayments}
              onClick={() =>
                startTransition(async () => {
                  await runRemoveFromFinance(true);
                })
              }
              className="rounded border border-red-200 bg-red-50 px-2 py-0.5 font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50"
            >
              {isPending ? "Removing…" : "Delete payments & remove from Finance"}
            </button>
            <button
              type="button"
              disabled={isPending}
              onClick={() => {
                setPayAck(null);
                setAckPayments(false);
                setDeleteError("");
              }}
              className="rounded border border-slate-300 bg-white px-2 py-0.5 font-medium text-slate-600 hover:bg-slate-50"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {editMode && (
        <form action={editAction} className="mt-2 space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
          <input type="hidden" name="freight_bill_id" value={bill.id} />
          {editState.error && <p className="rounded bg-red-50 px-2 py-1.5 text-red-800">{editState.error}</p>}
          <div>
            <label className={labelClass}>Vendor / Courier Party</label>
            <select name="vendor_party_id" defaultValue={bill.vendor_party_id ?? ""} className={inputClass}>
              <option value="">— Not linked to a party —</option>
              {partyGroups.map((g) => (
                <optgroup key={g.label} label={g.label}>
                  {g.parties.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <div>
              <label className={labelClass}>Invoice No. *</label>
              <input name="invoice_no" required defaultValue={bill.invoice_no} className={inputClass} />
            </div>
            <div>
              <label className={labelClass}>Invoice Date</label>
              <input name="invoice_date" type="date" defaultValue={bill.invoice_date ?? ""} className={inputClass} />
            </div>
            <div>
              <label className={labelClass}>Bill Weight (kg)</label>
              <input name="bill_weight_kg" type="number" step="0.01" defaultValue={bill.bill_weight_kg ?? ""} className={inputClass} />
            </div>
            <div>
              <label className={labelClass}>Freight Amt</label>
              <input name="freight_amt" type="number" step="0.01" defaultValue={bill.freight_amt} className={inputClass} />
            </div>
            <div>
              <label className={labelClass}>Fuel Amt</label>
              <input name="fuel_amt" type="number" step="0.01" defaultValue={bill.fuel_amt} className={inputClass} />
            </div>
            <div>
              <label className={labelClass}>Other Charges</label>
              <input name="other_charges" type="number" step="0.01" defaultValue={bill.other_charges} className={inputClass} />
            </div>
            <RoundOffField
              id={`fb_round_${bill.id}`}
              payable={Number(bill.gross_total_amt ?? (Number(bill.freight_amt) + Number(bill.fuel_amt) + Number(bill.other_charges)) * 1.18)}
              baseAmount={Number(bill.freight_amt) + Number(bill.fuel_amt) + Number(bill.other_charges)}
              gstAmount={
                Math.round(
                  (Number(bill.gross_total_amt ?? (Number(bill.freight_amt) + Number(bill.fuel_amt) + Number(bill.other_charges)) * 1.18) -
                    (Number(bill.freight_amt) + Number(bill.fuel_amt) + Number(bill.other_charges))) *
                    100
                ) / 100
              }
              gstLabel="GST 18% (CGST 9% + SGST 9%)"
              defaultValue={bill.round_off_amt ?? 0}
            />
          </div>
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-2">
            <div className="mb-1 text-[11px] font-medium text-amber-800">Courier Credit Note (if any)</div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              <input name="credit_note_no" defaultValue={bill.credit_note_no ?? ""} placeholder="Credit Note No." className={inputClass} />
              <input name="credit_note_date" type="date" defaultValue={bill.credit_note_date ?? ""} className={inputClass} />
              <input name="credit_note_amt" type="number" step="0.01" defaultValue={bill.credit_note_amt} placeholder="Amt" className={inputClass} />
            </div>
          </div>
          {bill.sentToFinance && (
            <div className="text-[11px] text-slate-400">
              <p>
                This bill is already in Bill Pass Register — Invoice No./Date/Vendor saved here also update that entry. Amount there stays as
                reviewed when it was sent, EXCEPT the amounts / round-off: changing them here adjusts that entry&apos;s total by the same difference.
                The Courier Credit Note is posted to that entry as its own Credit Note column (never shaved off the total), so it shows up as a
                Debit line in the Party Ledger and Bill Payment nets it. Credit Note / round-off entered BEFORE this fix went in? Use the button
                below once.
              </p>
              <ResyncFinanceAmountButton billId={bill.id} kind="freight" />
            </div>
          )}
          <button
            type="submit"
            disabled={editPending}
            className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-amber-600 disabled:opacity-50"
          >
            {editPending ? "Saving..." : "Save Changes"}
          </button>
        </form>
      )}

      {financeMode && (
        <SendToFinanceForm
          billId={bill.id}
          kind="freight"
          companies={companies}
          defaultAmt={
            Number(bill.gross_total_amt ?? bill.total_amt ?? 0) +
            Number(bill.round_off_amt ?? 0) +
            // 2026-10-28e — every AWB's own round-off counts too.
            // 2026-11-02 — the Courier Credit Note is NOT subtracted here any
            // more: it travels to Finance in its own column (see
            // sendFreightBillToFinance) so the ledger can show it as a Debit
            // line instead of losing it inside the bill amount.
            bill.assignments.reduce((s, a) => s + Number(a.round_off_amt ?? 0), 0)
          }
          onDone={() => setFinanceMode(false)}
        />
      )}

      {expanded && (
        <div className="mt-3 space-y-3 border-t border-slate-100 pt-3">
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setBulkMode(false)}
              className={`rounded-full px-2.5 py-1 font-medium ${!bulkMode ? "bg-amber-500 text-white" : "bg-slate-100 text-slate-600"}`}
            >
              One at a time
            </button>
            <button
              type="button"
              onClick={() => setBulkMode(true)}
              className={`rounded-full px-2.5 py-1 font-medium ${bulkMode ? "bg-amber-500 text-white" : "bg-slate-100 text-slate-600"}`}
            >
              Bulk (many AWBs at once)
            </button>
          </div>
          {bulkMode ? <BulkAssignAwbForm freightBillId={bill.id} /> : <AssignAwbForm freightBillId={bill.id} />}
          {/* 2026-10-24b — "PER-AWB GST COURIER ... FORM PAR DIKHE": the same
              summary the purchase bill form gives per PO, here per AWB. */}
          {bill.assignments.length > 0 &&
            (() => {
              let gst = 0;
              let preTaxTotal = 0;
              // 2026-10-28e — per-order round-offs add up on top of the bill's
              // own header round-off.
              let awbRoundOff = 0;
              for (const a of bill.assignments) {
                const breakup =
                  Number(a.billed_base_amt ?? 0) +
                  Number(a.billed_fuel_amt ?? 0) +
                  Number(a.billed_remote_amt ?? 0) +
                  Number(a.billed_other_amt ?? 0);
                // AWB billed as one lump sum (no breakup) still counts.
                const preTax = breakup > 0 ? breakup : Number(a.billed_freight_amt ?? 0);
                preTaxTotal += preTax;
                awbRoundOff += Number(a.round_off_amt ?? 0);
                gst += a.billed_gst_amt != null ? Number(a.billed_gst_amt) : Math.round(preTax * 18) / 100;
              }
              const roundOffTotal = awbRoundOff + Number(bill.round_off_amt ?? 0);
              return (
                <div className="grid grid-cols-2 gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-600 sm:grid-cols-5">
                  <div>
                    <span className="block text-slate-400">AWBs</span>
                    <span className="font-semibold text-slate-900">{bill.assignments.length}</span>
                  </div>
                  <div>
                    <span className="block text-slate-400">Base + Fuel + Remote/Other</span>
                    <span className="font-semibold text-slate-900">₹{preTaxTotal.toFixed(2)}</span>
                  </div>
                  <div>
                    <span className="block text-slate-400">GST</span>
                    <span className="font-semibold text-slate-900">₹{gst.toFixed(2)}</span>
                  </div>
                  <div>
                    <span className="block text-slate-400">Round off (AWB{awbRoundOff !== 0 ? ` ${awbRoundOff.toFixed(2)}` : ""} + bill)</span>
                    <span className="font-semibold text-slate-900">₹{roundOffTotal.toFixed(2)}</span>
                  </div>
                  <div>
                    <span className="block text-slate-400">Payable</span>
                    <span className="font-semibold text-slate-900">₹{(preTaxTotal + gst + roundOffTotal).toFixed(2)}</span>
                  </div>
                </div>
              );
            })()}
          <div className="space-y-1.5">
            {bill.assignments.map((a) => (
              <AssignmentRow key={a.id} assignment={a} />
            ))}
            {bill.assignments.length === 0 && <p className="text-slate-400">No AWBs assigned yet.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * "Send to Bill Pass Register" — shared by Courier Bill and Duty & Tax
 * Bill cards. Explicit + reviewed (not automatic on save): these headers
 * have no company_id of their own since one invoice can span AWBs across
 * multiple companies with no stored split — see actions.ts's comment on
 * sendFreightBillToFinance/sendDutyBillToFinance.
 */
export function SendToFinanceForm({
  billId,
  kind,
  companies,
  defaultAmt,
  onDone,
}: {
  billId: string;
  kind: "freight" | "duty";
  companies: { id: string; name: string }[];
  defaultAmt: number;
  onDone: () => void;
}) {
  const action = kind === "freight" ? sendFreightBillToFinance : sendDutyBillToFinance;
  const [state, formAction, pending] = useActionState(action, initialSimple);
  // 2026-10-29e — "bill pass me roundoff ho jayega kya?" YES: the Amount below
  // stays the bill's gross and the Round Off control underneath it is added to
  // it server-side, so the figure that lands in the Finance ledger is the round
  // one the admin approved. Controlled (not defaultValue) so the Round Off
  // preview always tracks what is actually typed.
  const [amount, setAmount] = useState(defaultAmt.toFixed(2));

  useEffect(() => {
    if (state.success) onDone();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.success]);

  return (
    <form action={formAction} className="mt-2 space-y-2 rounded-lg border border-green-200 bg-green-50 p-3">
      <input type="hidden" name={kind === "freight" ? "freight_bill_id" : "duty_tax_bill_id"} value={billId} />
      {state.error && <p className="rounded bg-red-50 px-2 py-1.5 text-xs text-red-800">{state.error}</p>}
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className={labelClass}>Company *</label>
          <select name="company_id" required defaultValue="" className={inputClass}>
            <option value="" disabled>Select company</option>
            {companies.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>
        <div>
          <label className={labelClass}>Amount (gross)</label>
          <input
            name="total_amt"
            type="number"
            step="0.01"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className={inputClass}
          />
        </div>
      </div>
      <RoundOffField
        id={`send_ro_${billId}`}
        payable={Number(amount) || 0}
        label="Round Off at Bill Pass"
        hint="Applied to the amount posted to the Finance ledger — + rounds up, − rounds down."
      />
      <div>
        <label className={labelClass}>Remark</label>
        <input name="remark" className={inputClass} placeholder="optional" />
      </div>
      <button
        type="submit"
        disabled={pending}
        className="rounded-lg bg-green-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-green-700 disabled:opacity-50"
      >
        {pending ? "Sending..." : "Confirm — Send to Finance"}
      </button>
    </form>
  );
}

function AssignAwbForm({ freightBillId }: { freightBillId: string }) {
  const [state, formAction, pending] = useActionState(assignFreightAwb, initialFormState);
  const [query, setQuery] = useState("");
  const [lookup, setLookup] = useState<ReconciliationLookup | null>(null);
  const [isLooking, startLookup] = useTransition();
  // 2026-10-31 — controlled so this AWB's own round-off can show the same
  // auto calculation as the bill forms: Base + Fuel + Remote/Other (without
  // GST) → GST → total → round off → AWB total. Mirrors AssignmentRow, where
  // the charge breakup wins and Billed Amt is the fallback, and GST is the
  // billed figure when entered, else 18% of the pre-tax charges.
  const [billedAmtInput, setBilledAmtInput] = useState("");
  const [baseChargeInput, setBaseChargeInput] = useState("");
  const [fuelChargeInput, setFuelChargeInput] = useState("");
  const [remoteChargeInput, setRemoteChargeInput] = useState("");
  const [gstChargeInput, setGstChargeInput] = useState("");
  const awbCharges =
    (Number(baseChargeInput) || 0) + (Number(fuelChargeInput) || 0) + (Number(remoteChargeInput) || 0);
  const awbBase = Math.round((awbCharges > 0 ? awbCharges : Number(billedAmtInput) || 0) * 100) / 100;
  const awbGst =
    gstChargeInput.trim() === "" ? Math.round(awbBase * 18) / 100 : Math.round((Number(gstChargeInput) || 0) * 100) / 100;

  useEffect(() => {
    if (state.success) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setQuery("");
      setLookup(null);
    }
  }, [state.success]);

  function handleLookup() {
    startLookup(async () => {
      const r = await lookupOrderForReconciliation(query, "freight");
      setLookup(r);
    });
  }

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
      <label className={labelClass}>Find order by PO/RF/RG or AWB No.</label>
      <div className="flex gap-2">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), handleLookup())}
          placeholder="e.g. PO-0001 or AWB123456"
          className={inputClass}
        />
        <button
          type="button"
          onClick={handleLookup}
          disabled={isLooking}
          className="shrink-0 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-slate-700 disabled:opacity-50"
        >
          {isLooking ? "..." : "Find"}
        </button>
      </div>

      {lookup?.error && <p className="mt-2 text-xs text-red-600">{lookup.error}</p>}

      {lookup?.order && (
        <div className="mt-2 space-y-1 rounded-lg bg-white p-2 text-xs text-slate-600">
          <p>
            <strong className="text-slate-900">{lookup.order.ref_no}</strong>
          </p>
          {lookup.dispatch || lookup.shipmentAwbNo ? (
            <p>
              AWB: {lookup.shipmentAwbNo ?? lookup.dispatch?.awb_no ?? "—"} · {lookup.dispatch?.courier_name ?? "—"} ·{" "}
              {lookup.dispatch?.buyer_country ?? "—"} · Booked wt {lookup.bookedWeightKg ?? "—"} kg
              {lookup.volumetricWeightKg != null && ` · Dim wt ${lookup.volumetricWeightKg} kg`}
            </p>
          ) : (
            <p className="text-slate-400">No dispatch record found for this order yet.</p>
          )}
          {lookup.orderValueInr != null && lookup.orderValueInr > 0 && (
            <p className="text-slate-500">Order sale value: ₹{lookup.orderValueInr.toFixed(2)}</p>
          )}
          {lookup.alreadyAssigned && <p className="text-amber-600">⚠ Already assigned to a Courier Bill.</p>}
          {lookup.bookedFreightAmt != null && (
            <p className="text-slate-500">
              Booked freight: {lookup.bookedCurrency} {lookup.bookedFreightAmt.toFixed(2)}
              {lookup.bookedAmountSource === "rate_card_estimate" ? " (rate-card estimate)" : lookup.bookedAmountSource === "manual" ? " (manual entry)" : ""} — compare
              against Billed Amt below.
            </p>
          )}
        </div>
      )}

      {lookup?.order && !lookup.alreadyAssigned && (
        <form action={formAction} className="mt-3 space-y-2 border-t border-slate-200 pt-3">
          <input type="hidden" name="freight_bill_id" value={freightBillId} />
          <input type="hidden" name="order_id" value={lookup.order.id} />
          <input type="hidden" name="order_shipment_id" value={lookup.orderShipmentId ?? ""} />
          {state.error && <p className="rounded-lg bg-red-50 px-2 py-1.5 text-xs text-red-800">{state.error}</p>}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className={labelClass}>Bill Weight (kg)</label>
              {/* 2026-09-21: prefill from what we actually booked on this
                  shipment (falls back to the order-level dispatch summary). */}
              <input
                name="bill_weight_kg"
                type="number"
                step="0.01"
                defaultValue={lookup.bookedWeightKg ?? lookup.dispatch?.shipping_weight_kg ?? ""}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Dimensional Weight (kg)</label>
              {/* 2026-09-21: prefill from the booked volumetric weight
                  (L×W×H/5000) instead of forcing manual entry. */}
              <input
                name="dimensional_weight_kg"
                type="number"
                step="0.01"
                defaultValue={lookup.volumetricWeightKg ?? ""}
                className={inputClass}
              />
            </div>
          </div>
          <div>
            <label className={labelClass}>Difference Amt</label>
            <input name="difference_amt" type="number" step="0.01" className={inputClass} />
          </div>
          <div>
            {/* 2026-09-01: booking-cost-vs-billed-cost recheck — non-blocking,
                see the "Booked freight" line above once a shipment with a
                captured booking cost is found. */}
            <label className={labelClass}>Billed Amt (this AWB)</label>
            <input
              name="billed_freight_amt"
              type="number"
              step="0.01"
              value={billedAmtInput}
              onChange={(e) => setBilledAmtInput(e.target.value)}
              className={inputClass}
            />
          </div>
          {/* 2026-09-21: per-AWB charge breakup off the courier bill —
              "total shipping amt = per awb charges jisme fuel+remote+other
              hote hai phir GST alag aata hai". The report reads these
              straight into its Total Shipping / GST / Gross columns. */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div>
              <label className={labelClass}>Base Charge</label>
              <input
                name="billed_base_amt"
                type="number"
                step="0.01"
                value={baseChargeInput}
                onChange={(e) => setBaseChargeInput(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Fuel Charge</label>
              <input
                name="billed_fuel_amt"
                type="number"
                step="0.01"
                value={fuelChargeInput}
                onChange={(e) => setFuelChargeInput(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Remote / Other</label>
              <input
                name="billed_remote_amt"
                type="number"
                step="0.01"
                value={remoteChargeInput}
                onChange={(e) => setRemoteChargeInput(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>GST on this AWB</label>
              <input
                name="billed_gst_amt"
                type="number"
                step="0.01"
                value={gstChargeInput}
                onChange={(e) => setGstChargeInput(e.target.value)}
                placeholder="blank = 18%"
                className={inputClass}
              />
            </div>
          </div>
          {/* 2026-10-28e — "roundoff value entry ke time hi per order honi
              chahiye": this AWB/order gets its own round-off, with the same
              +/− control every other amount uses. It adds to / deducts from
              the bill's payable and reaches the Finance ledger. */}
          <RoundOffField
            id={`fb_awb_round_${freightBillId}`}
            label="Round Off (this AWB/order)"
            baseAmount={awbBase}
            gstAmount={awbGst}
            gstLabel={gstChargeInput.trim() === "" ? "GST 18% (auto)" : "GST (as billed)"}
          />
          <div>
            <label className={labelClass}>Remark</label>
            <input name="remark" className={inputClass} />
          </div>
          <button
            type="submit"
            disabled={pending}
            className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-amber-600 disabled:opacity-50"
          >
            {pending ? "Assigning..." : "Assign to this Bill"}
          </button>
        </form>
      )}
    </div>
  );
}

/**
 * 2026-08-12 (round 10): "SUPOSE KARO PICHLE MAHINE 200 SHIPMENT GAYI...
 * AWB TRACKING NO KO SELECT KARNE KA OPTION HO PHIR UNKE AGAINST ME DETAIL
 * DALNE KA OPTION HO" — paste many PO/RF/RG-or-AWB numbers at once, look
 * them all up, fill in per-row figures, assign all in one submit.
 * Individual bad rows don't block the rest (bulkAssignFreightAwbs is
 * partial-failure-tolerant).
 */
function BulkAssignAwbForm({ freightBillId }: { freightBillId: string }) {
  const [raw, setRaw] = useState("");
  const [rows, setRows] = useState<
    {
      query: string;
      billWeightKg: string;
      dimensionalWeightKg: string;
      differenceAmt: string;
      remark: string;
      billedFreightAmt: string;
      billedBaseAmt: string;
      billedFuelAmt: string;
      billedRemoteAmt: string;
      billedGstAmt: string;
      /** 2026-10-28e — per-AWB round-off, typed per pasted row. */
      roundOffAmt: string;
    }[]
  >([]);
  const [results, setResults] = useState<BulkAwbResult[] | null>(null);
  const [isPending, startTransition] = useTransition();

  function handleParse() {
    const queries = raw
      .split(/\r?\n|,/)
      .map((s) => s.trim())
      .filter(Boolean);
    setRows(
      queries.map((q) => ({
        query: q,
        billWeightKg: "",
        dimensionalWeightKg: "",
        differenceAmt: "",
        remark: "",
        billedFreightAmt: "",
        billedBaseAmt: "",
        billedFuelAmt: "",
        billedRemoteAmt: "",
        billedGstAmt: "",
        roundOffAmt: "",
      }))
    );
    setResults(null);
  }

  function updateRow(i: number, patch: Partial<(typeof rows)[number]>) {
    setRows((prev) => prev.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  }

  function handleAssignAll() {
    startTransition(async () => {
      const r = await bulkAssignFreightAwbs(
        freightBillId,
        rows.map((r) => ({
          query: r.query,
          billWeightKg: r.billWeightKg ? Number(r.billWeightKg) : null,
          dimensionalWeightKg: r.dimensionalWeightKg ? Number(r.dimensionalWeightKg) : null,
          differenceAmt: r.differenceAmt ? Number(r.differenceAmt) : null,
          remark: r.remark || null,
          billedFreightAmt: r.billedFreightAmt ? Number(r.billedFreightAmt) : null,
          billedBaseAmt: r.billedBaseAmt ? Number(r.billedBaseAmt) : null,
          billedFuelAmt: r.billedFuelAmt ? Number(r.billedFuelAmt) : null,
          billedRemoteAmt: r.billedRemoteAmt ? Number(r.billedRemoteAmt) : null,
          billedGstAmt: r.billedGstAmt ? Number(r.billedGstAmt) : null,
          roundOffAmt: r.roundOffAmt ? Number(r.roundOffAmt) : null,
        }))
      );
      setResults(r.results);
      // Match by position, not by query text — bulkAssignFreightAwbs
      // returns results in the same order it received rows, so this is
      // exact even when the same PO/AWB was pasted twice (a text match
      // would incorrectly drop BOTH duplicate rows the moment either one
      // succeeded).
      setRows((prev) => prev.filter((_, i) => !r.results[i]?.ok));
    });
  }

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
      <label className={labelClass}>Paste PO/RF/RG or AWB numbers — one per line (or comma-separated)</label>
      <textarea value={raw} onChange={(e) => setRaw(e.target.value)} rows={3} className={inputClass} placeholder={"PO-0001\nPO-0002\nAWB123456"} />
      <button
        type="button"
        onClick={handleParse}
        className="mt-2 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-700"
      >
        Look Up All
      </button>

      {results && (
        <div className="mt-2 space-y-1">
          {results.map((r, i) => (
            <p key={i} className={r.ok ? "text-green-700" : "text-red-700"}>
              {r.ok ? "✓" : "✗"} {r.refNo ?? r.query} — {r.ok ? "assigned" : r.error}
            </p>
          ))}
        </div>
      )}

      {rows.length > 0 && (
        <div className="mt-3 space-y-2">
          {rows.map((r, i) => (
            <div key={r.query + i} className="rounded border border-slate-200 bg-white p-1.5">
            <div className="grid grid-cols-2 items-end gap-1.5 sm:grid-cols-3 lg:grid-cols-5">
              <div className="col-span-1 font-medium text-slate-800">{r.query}</div>
              <input
                value={r.billWeightKg}
                onChange={(e) => updateRow(i, { billWeightKg: e.target.value })}
                placeholder="Bill kg"
                className={inputClass}
              />
              <input
                value={r.dimensionalWeightKg}
                onChange={(e) => updateRow(i, { dimensionalWeightKg: e.target.value })}
                placeholder="Dim. kg"
                className={inputClass}
              />
              <input
                value={r.differenceAmt}
                onChange={(e) => updateRow(i, { differenceAmt: e.target.value })}
                placeholder="Diff ₹"
                className={inputClass}
              />
              <input value={r.remark} onChange={(e) => updateRow(i, { remark: e.target.value })} placeholder="Remark" className={inputClass} />
            </div>
            {/* 2026-09-21: per-AWB billed charge breakup — see
                db/2026-09-21-freight-awb-billed-charge-breakup.sql. */}
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3 sm:grid-cols-5">
              <input
                value={r.billedFreightAmt}
                onChange={(e) => updateRow(i, { billedFreightAmt: e.target.value })}
                placeholder="Billed ₹"
                className={inputClass}
              />
              <input
                value={r.billedBaseAmt}
                onChange={(e) => updateRow(i, { billedBaseAmt: e.target.value })}
                placeholder="Base ₹"
                className={inputClass}
              />
              <input
                value={r.billedFuelAmt}
                onChange={(e) => updateRow(i, { billedFuelAmt: e.target.value })}
                placeholder="Fuel ₹"
                className={inputClass}
              />
              <input
                value={r.billedRemoteAmt}
                onChange={(e) => updateRow(i, { billedRemoteAmt: e.target.value })}
                placeholder="Remote ₹"
                className={inputClass}
              />
              <input
                value={r.billedGstAmt}
                onChange={(e) => updateRow(i, { billedGstAmt: e.target.value })}
                placeholder="GST ₹"
                className={inputClass}
              />
              {/* 2026-10-28e — per-AWB round-off (blank = 0). */}
              <input
                value={r.roundOffAmt}
                onChange={(e) => updateRow(i, { roundOffAmt: e.target.value })}
                placeholder="Round off ±₹"
                title="This AWB's round-off: + increases the payable, − reduces it"
                className={inputClass}
              />
            </div>
            </div>
          ))}
          <button
            type="button"
            disabled={isPending}
            onClick={handleAssignAll}
            className="w-full rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-600 disabled:opacity-50"
          >
            {isPending ? "Assigning..." : `Assign All (${rows.length})`}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * 2026-10-28e — the explicit repair for a bill whose round-off was entered
 * (or changed) after it had already gone to Finance, i.e. before the ledger
 * sync existed. Recomputes the bill's CURRENT amount — gross + every AWB's
 * round-off + the bill header's round-off — and writes it, together with the
 * bill's own Credit Note, to the existing ledger row. Only this button ever
 * overwrites the reviewed amount; ordinary edits keep using deltas.
 *
 * 2026-11-02 — "credit note ka amount debit kyu nahi hua isme": the CN is
 * written to bill_pass_register.credit_note_amt (its own Debit line) instead
 * of being netted into the total, so this button is also the one-click repair
 * for a bill whose total was posted before its CN. Net payable is the same
 * either way — balance_due is generated as total − CN − adj_amt − paid.
 */
export function ResyncFinanceAmountButton({ billId, kind }: { billId: string; kind: "freight" | "duty" }) {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState("");

  return (
    <span className="mt-1 flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            const r =
              kind === "freight"
                ? await resyncFreightBillFinanceAmount(billId)
                : await resyncDutyBillFinanceAmount(billId);
            setMessage(r.error ?? "✓ Finance amount updated");
          })
        }
        title="Post this bill's amount (gross + AWB round-off + bill round-off) and its Credit Note separately to the Finance ledger"
        className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
      >
        {pending ? "Updating..." : "↻ Re-sync Finance amount"}
      </button>
      {message && <span className={message.startsWith("✓") ? "text-green-700" : "text-red-600"}>{message}</span>}
    </span>
  );
}

function AssignmentRow({ assignment }: { assignment: FreightBillAssignment }) {
  const [deleteError, setDeleteError] = useState("");
  const [noteMode, setNoteMode] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [noteState, noteAction, notePending] = useActionState(updateFreightAwbAssignmentNotes, initialSimple);

  useEffect(() => {
    if (noteState.success) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setNoteMode(false);
    }
  }, [noteState.success]);

  function handleDelete() {
    if (!window.confirm(`Remove AWB "${assignment.order_ref_no}" from this bill?`)) return;
    setDeleteError("");
    startTransition(async () => {
      const result = await deleteFreightAwbAssignment(assignment.id);
      if (result.error) setDeleteError(result.error);
    });
  }

  return (
    <div className="rounded border border-slate-100 bg-slate-50 px-2 py-1.5">
      <div className="flex items-center justify-between">
        <div>
          <span className="font-medium text-slate-900">{assignment.order_ref_no}</span>
          <span className="ml-2 text-slate-400">
            Bill {assignment.bill_weight_kg ?? "—"} kg
            {assignment.dimensional_weight_kg != null && ` · Dim ${assignment.dimensional_weight_kg} kg`} · Diff ₹{assignment.difference_amt ?? 0}
            {Number(assignment.round_off_amt ?? 0) !== 0 && ` · Round off ${Number(assignment.round_off_amt) > 0 ? "+" : "−"}₹${Math.abs(Number(assignment.round_off_amt)).toFixed(2)}`}
          </span>
          {assignment.remark && <span className="ml-2 text-slate-400">· {assignment.remark}</span>}
          {assignment.booked_freight_amt != null && (
            <span
              className={`ml-2 rounded px-1.5 py-0.5 ${
                assignment.billed_freight_amt != null && Math.abs(assignment.billed_freight_amt - assignment.booked_freight_amt) > 1
                  ? "bg-amber-100 text-amber-800"
                  : "text-slate-400"
              }`}
            >
              Booked {assignment.booked_currency} {assignment.booked_freight_amt.toFixed(2)}
              {assignment.booked_amount_source === "rate_card_estimate" ? " (est.)" : assignment.booked_amount_source === "manual" ? " (manual)" : ""}
              {assignment.billed_freight_amt != null &&
                ` · Billed ${assignment.booked_currency} ${assignment.billed_freight_amt.toFixed(2)} · Diff ${(
                  assignment.billed_freight_amt - assignment.booked_freight_amt
                ).toFixed(2)}`}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <p className="text-red-600">{deleteError}</p>
          <button type="button" onClick={() => setNoteMode((v) => !v)} className="rounded border border-slate-300 bg-white px-2 py-0.5 font-medium text-slate-600 hover:bg-slate-50">
            {noteMode ? "Cancel" : "+ Note"}
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={handleDelete}
            className="rounded border border-red-200 bg-red-50 px-2 py-0.5 font-medium text-red-600 hover:bg-red-100 disabled:opacity-50"
          >
            Remove
          </button>
        </div>
      </div>
      {/* 2026-10-24b — this AWB's own charge breakup + GST + total. GST is the
          billed figure when the courier itemised it, else 18% of the pre-tax
          charges, so a row always shows what that parcel actually cost. */}
      {(() => {
        const base = Number(assignment.billed_base_amt ?? 0);
        const fuel = Number(assignment.billed_fuel_amt ?? 0);
        const remote = Number(assignment.billed_remote_amt ?? 0);
        const other = Number(assignment.billed_other_amt ?? 0);
        const breakup = base + fuel + remote + other;
        const preTax = breakup > 0 ? breakup : Number(assignment.billed_freight_amt ?? 0);
        if (preTax <= 0) return null;
        const gstAuto = assignment.billed_gst_amt == null;
        const gst = gstAuto ? Math.round(preTax * 18) / 100 : Number(assignment.billed_gst_amt);
        return (
          <div className="mt-1 text-[11px] text-slate-500">
            Base ₹{base.toFixed(2)} + Fuel ₹{fuel.toFixed(2)} + Remote/Other ₹{(remote + other).toFixed(2)} · GST{gstAuto ? " 18%" : ""} ₹
            {gst.toFixed(2)}
            {/* 2026-10-28e — this AWB's own round-off is part of the parcel's cost. */}
            {Number(assignment.round_off_amt ?? 0) !== 0 &&
              ` · Round off ${Number(assignment.round_off_amt) > 0 ? "+" : "−"}₹${Math.abs(Number(assignment.round_off_amt)).toFixed(2)}`}{" · "}
            <strong className="text-slate-800">
              AWB total ₹{(preTax + gst + Number(assignment.round_off_amt ?? 0)).toFixed(2)}
            </strong>
          </div>
        );
      })()}
      {(assignment.credit_note_no || assignment.debit_note_no) && (
        <div className="mt-1 space-x-3 text-purple-700">
          {assignment.credit_note_no && <span>CN {assignment.credit_note_no} · −₹{assignment.credit_note_amt ?? 0}</span>}
          {assignment.debit_note_no && <span>DN {assignment.debit_note_no} · +₹{assignment.debit_note_amt ?? 0}</span>}
        </div>
      )}
      {noteMode && (
        <form action={noteAction} className="mt-2 space-y-1.5 rounded border border-purple-200 bg-purple-50 p-2">
          <input type="hidden" name="id" value={assignment.id} />
          {noteState.error && <p className="rounded bg-red-50 px-2 py-1 text-red-800">{noteState.error}</p>}
          <p className="font-medium text-purple-800">Credit / Debit Note — against this AWB specifically</p>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
            <input name="credit_note_no" defaultValue={assignment.credit_note_no ?? ""} placeholder="Credit Note No." className={inputClass} />
            <input name="credit_note_date" type="date" defaultValue={assignment.credit_note_date ?? ""} className={inputClass} />
            <input name="credit_note_amt" type="number" step="0.01" defaultValue={assignment.credit_note_amt ?? ""} placeholder="Amt" className={inputClass} />
          </div>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
            <input name="debit_note_no" defaultValue={assignment.debit_note_no ?? ""} placeholder="Debit Note No." className={inputClass} />
            <input name="debit_note_date" type="date" defaultValue={assignment.debit_note_date ?? ""} className={inputClass} />
            <input name="debit_note_amt" type="number" step="0.01" defaultValue={assignment.debit_note_amt ?? ""} placeholder="Amt" className={inputClass} />
          </div>
          {/* 2026-10-28e — this AWB's round-off can be corrected here at any
              time; the change flows to the bill's Finance row straight away. */}
          <RoundOffField
            id={`fb_awb_round_edit_${assignment.id}`}
            label="Round Off (this AWB/order)"
            baseAmount={(() => {
              const breakup =
                Number(assignment.billed_base_amt ?? 0) +
                Number(assignment.billed_fuel_amt ?? 0) +
                Number(assignment.billed_remote_amt ?? 0) +
                Number(assignment.billed_other_amt ?? 0);
              return breakup > 0 ? breakup : Number(assignment.billed_freight_amt ?? 0);
            })()}
            gstAmount={(() => {
              const breakup =
                Number(assignment.billed_base_amt ?? 0) +
                Number(assignment.billed_fuel_amt ?? 0) +
                Number(assignment.billed_remote_amt ?? 0) +
                Number(assignment.billed_other_amt ?? 0);
              const preTax = breakup > 0 ? breakup : Number(assignment.billed_freight_amt ?? 0);
              return assignment.billed_gst_amt == null ? Math.round(preTax * 18) / 100 : Number(assignment.billed_gst_amt);
            })()}
            gstLabel={assignment.billed_gst_amt == null ? "GST 18% (auto)" : "GST (as billed)"}
            defaultValue={Number(assignment.round_off_amt ?? 0)}
          />
          <button type="submit" disabled={notePending} className="rounded bg-purple-600 px-2 py-1 font-semibold text-white hover:bg-purple-700 disabled:opacity-50">
            {notePending ? "Saving..." : "Save Note"}
          </button>
        </form>
      )}
    </div>
  );
}
