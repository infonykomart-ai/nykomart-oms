"use client";

import { useActionState, useEffect, useState } from "react";
import { updatePurchaseBill, type DocEditState } from "./actions";
import { groupPartyOptions, type PartyOption } from "./party-options";
import { PurchaseQtyUnitSelect } from "@/components/purchase-qty-unit-select";
import { areaToSqFt, type LengthUnit, type PurchaseQtyUnit } from "@/lib/length-units";
import { GstSelect, type GstType } from "@/components/gst-select";
import { PurchaseBillRateHelper } from "@/components/purchase-bill-rate-helper";
import { PurchaseDimensionFields } from "@/components/purchase-dimension-fields";
import {
  AREA_UNIT_LABEL,
  formatMeasurement,
  isRoundingMode,
  type AreaUnit,
  type LengthUnit as MeasurementLengthUnit,
  type RoundingMode,
} from "@/lib/measurement";
import {
  derivePurchaseMeasurement,
  type PurchaseDimensionState,
} from "@/lib/purchase-measurement";
import { RoundOffField } from "./round-off-field";

const initialState: DocEditState = { error: null, success: false };
const inputClass =
  "w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500";
const labelClass = "mb-1 block text-xs font-medium text-slate-500";

export type EditablePurchaseBill = {
  id: string;
  vendor_party_id: string;
  vendor_invoice_no: string;
  vendor_invoice_date: string | null;
  qty: number;
  sq_feet: number;
  qty_unit: string | null;
  work_description: string | null;
  unit_rate: number;
  gst_rate_pct: number | null;
  gst_type: string | null;
  round_off_amt: number;
  /** 2026-10-24b — 'area' (default) or 'as_billed'; absent on pre-migration rows. */
  size_mode?: string | null;
  /** 2026-11-05 — original dimensions, when the row was entered with them. */
  length_value?: number | null;
  length_unit?: string | null;
  width_value?: number | null;
  width_unit?: string | null;
  area_value?: number | null;
  area_display_unit?: string | null;
  rate_input_value?: number | null;
  rate_input_unit?: string | null;
  measurement_precision?: number | null;
  measurement_rounding?: string | null;
};

export function PurchaseBillEditForm({
  bill,
  parties,
  onDone,
  invoiceRoundOff,
  invoiceOtherBase = 0,
  invoiceOtherPreRound = 0,
  isInvoiceRoundOffOwner = true,
}: {
  bill: EditablePurchaseBill;
  parties: PartyOption[];
  onDone: () => void;
  /** 2026-12-19 — whole-invoice round-off (stored on ONE item row, not each). */
  invoiceRoundOff?: number;
  /** Sum of the OTHER items' taxable amounts (without GST, before round-off). */
  invoiceOtherBase?: number;
  /** Sum of the OTHER items' gross-before-round-off totals (incl. GST). */
  invoiceOtherPreRound?: number;
  /** False for a non-owner row of a multi-item invoice: its round-off stays 0. */
  isInvoiceRoundOffOwner?: boolean;
}) {
  const [state, formAction, pending] = useActionState(updatePurchaseBill, initialState);
  const partyGroups = groupPartyOptions(parties);

  // 2026-08-17 — same FT/MTR/INCH/YARD/CM unit picker as the New Purchase
  // Bill form (see src/lib/length-units.ts). bill.sq_feet is stored AS
  // ENTERED, in bill.qty_unit (not converted to feet — see
  // db/2026-08-17-purchase-bills-qty-unit.sql for why: Unit Rate is
  // per-that-unit), so this starts at the bill's own saved unit showing
  // its own saved value as-is, not re-interpreted as feet.
  const [sqFeetInput, setSqFeetInput] = useState(String(bill.sq_feet));
  const [sqFeetUnit, setSqFeetUnit] = useState<PurchaseQtyUnit>((bill.qty_unit as PurchaseQtyUnit) || "FT");
  // 2026-08-27 — see purchase-bill-form.tsx's identical comment: PCS is a
  // piece count, not a length, so there's no feet-equivalent to show.
  // 2026-10-24 — see that same comment for why this is areaToSqFt (squared
  // factor) and not toFeet: the entered number is an AREA in its unit.
  // 2026-10-24b — see purchase-bill-form.tsx: an area and a linear length are
  // different things, so the bill carries which one it is.
  const [sizeMode, setSizeMode] = useState<"area" | "as_billed">(bill.size_mode === "as_billed" ? "as_billed" : "area");
  // 2026-10-24b — see purchase-bill-form.tsx: round figure is one click, the
  // difference lands in round_off_amt.

  // 2026-08-26 — controlled (not defaultValue) so the rate-from-size helper
  // below can fill both in directly; still freely editable by hand same as
  // before. See purchase-bill-form.tsx for the same addition on the New
  // Purchase Bill form.
  const [qtyInput, setQtyInput] = useState(String(bill.qty));
  const [unitRateInput, setUnitRateInput] = useState(
    String(bill.rate_input_value != null ? bill.rate_input_value : bill.unit_rate)
  );

  // 2026-11-05 — a bill saved with raw dimensions reopens with them, so an
  // edit recalculates the area from the ORIGINAL size (and can change either
  // unit) instead of editing a pre-converted number. Bills entered before
  // this feature have no dimensions and keep the manual area field.
  const precision = bill.measurement_precision ?? 2;
  // Preserve the rounding rule the bill was originally calculated with; a
  // description-only edit must not silently re-round the saved area/rate.
  const rounding: RoundingMode = isRoundingMode(bill.measurement_rounding) ? bill.measurement_rounding : "HALF_UP";
  const [dimensions, setDimensions] = useState<PurchaseDimensionState>(() => {
    const areaUnit = (bill.area_display_unit as AreaUnit) || "SQ_FT";
    return {
      length: bill.length_value != null ? String(bill.length_value) : "",
      lengthUnit: (bill.length_unit as MeasurementLengthUnit) || "FT",
      width: bill.width_value != null ? String(bill.width_value) : "",
      widthUnit: (bill.width_unit as MeasurementLengthUnit) || "FT",
      areaUnit,
      rateUnit: (bill.rate_input_unit as AreaUnit) || areaUnit,
    };
  });
  const measurement = derivePurchaseMeasurement(
    dimensions,
    Number(qtyInput) || 0,
    unitRateInput,
    precision,
    rounding
  );
  const measured = measurement.active && !measurement.error ? measurement : null;
  const effectiveQtyUnit: PurchaseQtyUnit = measured ? measured.qtyUnit : sqFeetUnit;
  const effectiveRate = measured ? measured.unitRate : Number(unitRateInput) || 0;
  const isPcs = !measured && sqFeetUnit === "PCS";
  const sqFeetConverted =
    !measured && sqFeetInput && !isPcs
      ? areaToSqFt(Number(sqFeetInput) || 0, sqFeetUnit as LengthUnit)
      : 0;

  const [gstRatePct, setGstRatePct] = useState<number | null>(bill.gst_rate_pct);
  const [gstType, setGstType] = useState<GstType>((bill.gst_type as GstType) || "CGST_SGST");

  useEffect(() => {
    if (state.success) onDone();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.success]);

  // 2026-10-31 — "auto calculation show honi chahiye without gst with gst
  // roundoff sabhi": the same three numbers the save action derives, so the
  // edit form can show Amount (without GST) → GST → Total with GST → round
  // off → NET PAYABLE instead of one opaque "payable" figure.
  // 2026-12-19 — mirror the DB generated columns per row:
  //   total_amount     = round(qty × area × rate, 2)
  //   g_total_plus_gst = round(raw + raw × GST% + round_off, 2)
  // Round Off belongs to the WHOLE invoice for a multi-item invoice (it is
  // saved on the invoice's round-off owner row). The owner's control therefore
  // works on all items' totals, not just this row, and every other row keeps
  // round_off = 0 so the invoice is never rounded twice.
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const editRaw = (Number(qtyInput) || 0) * (measured ? measured.area : Number(sqFeetInput) || 0) * effectiveRate;
  const editBaseAmount = r2(editRaw);
  const editGstPct = gstRatePct == null ? 0 : gstType === "IGST" ? gstRatePct : gstRatePct * 2;
  const editPreRoundTotal = r2(editRaw + (editRaw * editGstPct) / 100);
  const editGstAmount = r2(editPreRoundTotal - editBaseAmount);
  const invoiceBase = r2(invoiceOtherBase + editBaseAmount);
  const invoicePreRound = r2(invoiceOtherPreRound + editPreRoundTotal);
  const invoiceGst = r2(invoicePreRound - invoiceBase);

  return (
    <form action={formAction} className="space-y-3 rounded-lg border border-amber-200 bg-amber-50/40 p-3">
      <input type="hidden" name="id" value={bill.id} />
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold text-slate-900">Editing {bill.vendor_invoice_no}</p>
        <button type="button" onClick={onDone} className="text-xs text-slate-400 underline">Cancel</button>
      </div>
      {state.error && <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">{state.error}</p>}

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelClass} htmlFor={`pb_party_${bill.id}`}>Vendor Party *</label>
          <select id={`pb_party_${bill.id}`} name="vendor_party_id" required defaultValue={bill.vendor_party_id} className={inputClass}>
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
          <label className={labelClass} htmlFor={`pb_inv_no_${bill.id}`}>Vendor Invoice No. *</label>
          <input id={`pb_inv_no_${bill.id}`} name="vendor_invoice_no" required defaultValue={bill.vendor_invoice_no} className={inputClass} />
        </div>
        <div>
          <label className={labelClass} htmlFor={`pb_inv_date_${bill.id}`}>Vendor Invoice Date</label>
          <input id={`pb_inv_date_${bill.id}`} name="vendor_invoice_date" type="date" defaultValue={bill.vendor_invoice_date ?? ""} className={inputClass} />
        </div>
        <div>
          <label className={labelClass} htmlFor={`pb_qty_${bill.id}`}>Qty {isPcs && <span className="text-slate-400">(Pcs)</span>}</label>
          <input
            id={`pb_qty_${bill.id}`}
            name="qty"
            type="number"
            value={qtyInput}
            onChange={(e) => setQtyInput(e.target.value)}
            className={inputClass}
          />
        </div>
        {!isPcs && !measured && (
          <PurchaseBillRateHelper
            qty={Number(qtyInput) || 0}
            unitIsFt={sqFeetUnit === "FT"}
            onApply={(sqFeet, unitRate) => {
              setSqFeetInput(String(sqFeet));
              setUnitRateInput(String(unitRate));
            }}
            idPrefix={`pb_edit_${bill.id}`}
          />
        )}
        <PurchaseDimensionFields
          value={dimensions}
          onChange={setDimensions}
          derived={measurement}
          qty={Number(qtyInput) || 0}
          rateInput={unitRateInput}
          precision={precision}
          idPrefix={`pb_edit_${bill.id}`}
        />
        <div>
          <label className={labelClass} htmlFor={`pb_sqfeet_${bill.id}`}>
            {measured ? `Area (${AREA_UNIT_LABEL[dimensions.areaUnit]})` : isPcs ? "Unit" : "Sq. Feet"}
          </label>
          <div className="flex gap-1.5">
            {!isPcs && (
              <input
                id={`pb_sqfeet_${bill.id}`}
                type="number"
                step="any"
                readOnly={!!measured}
                value={measured ? formatMeasurement(measured.storedArea, 6) : sqFeetInput}
                onChange={(e) => setSqFeetInput(e.target.value)}
                className={`${inputClass} ${measured ? "bg-slate-50 text-slate-500" : ""}`}
              />
            )}
            {measured ? (
              <span className="shrink-0 rounded-lg border border-slate-300 bg-slate-50 px-1.5 py-1.5 text-xs text-slate-600">
                {AREA_UNIT_LABEL[dimensions.areaUnit]}
              </span>
            ) : (
              <PurchaseQtyUnitSelect value={sqFeetUnit} onChange={setSqFeetUnit} />
            )}
          </div>
          {!measured && !isPcs && sqFeetUnit !== "FT" && sqFeetInput && sizeMode === "area" && (
            <p className="mt-0.5 text-[11px] text-slate-400">
              ≈ {sqFeetConverted.toFixed(2)} Sq. Ft (area) — reference only, saved as entered in {sqFeetUnit}
            </p>
          )}
          {!measured && !isPcs && sqFeetUnit !== "FT" && (
            <label className="mt-1 flex items-start gap-1.5 text-[11px] text-slate-500">
              <input
                type="checkbox"
                checked={sizeMode === "as_billed"}
                onChange={(e) => setSizeMode(e.target.checked ? "as_billed" : "area")}
                className="mt-0.5"
              />
              <span>
                Vendor billed a <strong>linear length</strong> — show it as billed, do not convert it to Sq Ft.
              </span>
            </label>
          )}
          <input type="hidden" name="size_mode" value={sizeMode} />
          {isPcs && (
            <p className="mt-0.5 text-[11px] text-slate-400">Purchased by piece count — Qty × Rate per Pcs is used directly, no size needed.</p>
          )}
          <input type="hidden" name="sq_feet" value={isPcs ? "1" : measured ? String(measured.storedArea) : sqFeetInput} />
          <input type="hidden" name="qty_unit" value={effectiveQtyUnit} />
          {measured && (
            <>
              <input type="hidden" name="length_value" value={dimensions.length} />
              <input type="hidden" name="length_unit" value={dimensions.lengthUnit} />
              <input type="hidden" name="width_value" value={dimensions.width} />
              <input type="hidden" name="width_unit" value={dimensions.widthUnit} />
              <input type="hidden" name="area_display_unit" value={dimensions.areaUnit} />
              <input type="hidden" name="rate_input_value" value={unitRateInput} />
              <input type="hidden" name="rate_input_unit" value={dimensions.rateUnit} />
              <input type="hidden" name="measurement_precision" value={precision} />
              <input type="hidden" name="measurement_rounding" value={rounding} />
            </>
          )}
        </div>
        <div>
          <label className={labelClass} htmlFor={`pb_rate_${bill.id}`}>
            {isPcs ? "Rate per Pcs" : "Unit Rate"}{" "}
            {!isPcs && effectiveQtyUnit !== "FT" && (
              <span className="text-slate-400">(per {measured ? AREA_UNIT_LABEL[dimensions.rateUnit] : sqFeetUnit})</span>
            )}
          </label>
          <input
            id={`pb_rate_${bill.id}`}
            type="number"
            step="0.01"
            value={unitRateInput}
            onChange={(e) => setUnitRateInput(e.target.value)}
            className={inputClass}
          />
          <input type="hidden" name="unit_rate" value={measured ? effectiveRate : unitRateInput} />
        </div>
        <div className="col-span-2">
          <label className={labelClass} htmlFor={`pb_desc_${bill.id}`}>Work Description</label>
          <input id={`pb_desc_${bill.id}`} name="work_description" defaultValue={bill.work_description ?? ""} className={inputClass} />
        </div>
        <div className="col-span-2">
          <label className={labelClass} htmlFor={`pb_gst_rate_${bill.id}`}>GST</label>
          <GstSelect ratePct={gstRatePct} onRateChange={setGstRatePct} gstType={gstType} onTypeChange={setGstType} idPrefix={`pb_${bill.id}`} />
          <input type="hidden" name="gst_rate_pct" value={gstRatePct ?? ""} />
          <input type="hidden" name="gst_type" value={gstRatePct != null ? gstType : ""} />
        </div>
        {/* 2026-08-17: see purchase-bill-form.tsx's Round Off field comment.
            2026-10-28 — the shared +/− control. */}
        {isInvoiceRoundOffOwner ? (
          <RoundOffField
            id={`pb_round_off_${bill.id}`}
            payable={invoicePreRound}
            baseAmount={invoiceBase}
            gstAmount={invoiceGst}
            gstLabel={gstRatePct == null ? "GST (0%)" : `GST ${editGstPct}%${gstType === "IGST" ? " (IGST)" : " (CGST + SGST)"}`}
            defaultValue={invoiceRoundOff ?? Number(bill.round_off_amt ?? 0)}
            label={invoiceOtherBase > 0 || invoiceOtherPreRound > 0 ? "Round Off (on the invoice total)" : "Round Off"}
            hint={
              invoiceOtherBase > 0 || invoiceOtherPreRound > 0
                ? "Rounds the WHOLE invoice once — saved on this invoice item and reflected on the invoice card, view, sheet, reports and Finance."
                : undefined
            }
          />
        ) : (
          <input type="hidden" name="round_off_amt" value={Number(bill.round_off_amt ?? 0)} />
        )}
      </div>

      <button
        type="submit"
        disabled={pending}
        className="rounded-lg bg-amber-500 px-4 py-1.5 text-sm font-semibold text-white transition hover:bg-amber-600 disabled:opacity-50"
      >
        {pending ? "Saving..." : "Save Changes"}
      </button>
    </form>
  );
}
