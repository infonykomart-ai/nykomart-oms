"use client";

// 2026-08-26 — "agar purchase me ek se jyada item ho — item name Plain rug
// 3*90 ft qty 1 price/unit 7155.00 GST 357.75 amount 7512.75, item name
// Plain rug 3*50 ft qty 1 price/unit .............." — one vendor invoice
// commonly lists several DIFFERENT items, each its own size and its own
// price (so its own rate/sq ft — a 3X50 roll won't price the same per sq
// ft as a 3X90 one). This is deliberately a separate mode from "Multiple
// Orders, One Invoice" (purchase-bill-multi-form.tsx): that one shares ONE
// rate across every line on purpose (many orders billed at the same
// per-unit rate); here every item can have a completely different rate,
// so each item gets its own Sq. Feet + Unit Rate — only Vendor/Invoice
// No./Date/GST are shared. Not order-linked (general-stock purchase, same
// as leaving the order lookup blank on the Single Order form) — each item
// becomes its own purchase_bills row with order_id NULL.
import { useEffect, useMemo, useRef, useState } from "react";
import { useActionState } from "react";
import { savePurchaseBillMultiItems, type PurchaseBillMultiItemsState } from "./actions";
import { groupPartyOptions, type PartyOption } from "./party-options";
import { PurchaseQtyUnitSelect } from "@/components/purchase-qty-unit-select";
import type { PurchaseQtyUnit } from "@/lib/length-units";
import { GstSelect, type GstType } from "@/components/gst-select";
import { RoundOffField } from "./round-off-field";
import { PurchaseBillRateHelper } from "@/components/purchase-bill-rate-helper";
import { PurchaseDimensionFields } from "@/components/purchase-dimension-fields";
import { isRoundingMode, type RoundingMode } from "@/lib/measurement";
import { AREA_UNIT_LABEL, formatMeasurement } from "@/lib/measurement";
import {
  derivePurchaseMeasurement,
  purchaseDimensionDefaults,
  purchaseMeasurementPayload,
  type PurchaseDimensionState,
  type PurchaseMeasurementDefaults,
  type PurchaseMeasurementDerived,
} from "@/lib/purchase-measurement";

const inputClass =
  "w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500";
const labelClass = "mb-1 block text-xs font-medium text-slate-500";
const initialState: PurchaseBillMultiItemsState = { error: null, results: null };

let nextClientId = 1;

type ItemLine = {
  clientId: number;
  workDescription: string;
  qty: string;
  sqFeetUnit: PurchaseQtyUnit;
  sqFeetInput: string;
  unitRateInput: string;
  /** 2026-11-05 — optional length × width panel (mixed units allowed). */
  dimensions: PurchaseDimensionState;
};

function newItemLine(defaults?: PurchaseDimensionState): ItemLine {
  return {
    clientId: nextClientId++,
    workDescription: "",
    qty: "1",
    sqFeetUnit: "FT",
    sqFeetInput: "",
    unitRateInput: "",
    dimensions: defaults ?? purchaseDimensionDefaults(),
  };
}

export function PurchaseBillMultiItemsForm({
  parties,
  measurementDefaults,
  measurementPrecision = 2,
  measurementRounding = "HALF_UP",
}: {
  parties: PartyOption[];
  measurementDefaults?: PurchaseMeasurementDefaults | null;
  measurementPrecision?: number;
  measurementRounding?: string;
}) {
  const rounding: RoundingMode = isRoundingMode(measurementRounding) ? measurementRounding : "HALF_UP";
  const partyGroups = groupPartyOptions(parties);
  const [state, formAction, pending] = useActionState(savePurchaseBillMultiItems, initialState);
  // Depend on the primitive values, not the object identity — the parent
  // rebuilds the defaults object every render.
  const defaultDimensionUnit = measurementDefaults?.dimensionUnit;
  const defaultAreaUnit = measurementDefaults?.areaUnit;
  const defaultRateUnit = measurementDefaults?.rateUnit;
  const defaultsForNewLine = useMemo(
    () =>
      purchaseDimensionDefaults({
        dimensionUnit: defaultDimensionUnit,
        areaUnit: defaultAreaUnit,
        rateUnit: defaultRateUnit,
      }),
    [defaultDimensionUnit, defaultAreaUnit, defaultRateUnit]
  );
  const [items, setItems] = useState<ItemLine[]>(() => [newItemLine(defaultsForNewLine)]);
  const formRef = useRef<HTMLFormElement>(null);

  function measurementFor(item: ItemLine): PurchaseMeasurementDerived {
    return derivePurchaseMeasurement(
      item.dimensions,
      Number(item.qty) || 0,
      item.unitRateInput,
      measurementPrecision,
      rounding
    );
  }

  /** Area/rate actually used for the amount — derived when the size is given. */
  function effectiveLine(item: ItemLine) {
    const m = measurementFor(item);
    const measured = m.active && !m.error ? m : null;
    return {
      m,
      measured,
      area: measured ? measured.area : Number(item.sqFeetInput) || 0,
      qtyUnit: measured ? measured.qtyUnit : item.sqFeetUnit,
      rate: measured ? measured.unitRate : Number(item.unitRateInput) || 0,
    };
  }

  const [gstRatePct, setGstRatePct] = useState<number | null>(null);
  const [gstType, setGstType] = useState<GstType>("CGST_SGST");

  // 2026-08-27 — "jab entry compleate ho jaye to entry save hokar entry
  // form clear ho jaye": this form used to stay filled after a successful
  // save (state.results just rendered a results list alongside the still-
  // populated items). Once every result comes back ok, clear everything —
  // formRef.reset() clears the uncontrolled fields (vendor party/invoice
  // no./date), and the item lines + GST selection (React-controlled state)
  // are reset alongside it. A save with any failed item is deliberately
  // left filled, so the user can fix and retry without re-entering
  // everything.
  useEffect(() => {
    if (!state.results || state.results.length === 0 || !state.results.every((r) => r.ok)) return;
    // setTimeout defers these off the synchronous effect body — same
    // pattern bill-payment-list.tsx already uses for its own post-success
    // reset — avoiding react-hooks/set-state-in-effect's cascading-render
    // warning for a direct setState call inside an effect.
    const t = setTimeout(() => {
      formRef.current?.reset();
      setItems([newItemLine(defaultsForNewLine)]);
      setGstRatePct(null);
      setGstType("CGST_SGST");
    }, 0);
    return () => clearTimeout(t);
  }, [state.results, defaultsForNewLine]);

  function updateItem(clientId: number, patch: Partial<ItemLine>) {
    setItems((prev) => prev.map((it) => (it.clientId === clientId ? { ...it, ...patch } : it)));
  }

  function addItem() {
    setItems((prev) => [...prev, newItemLine(defaultsForNewLine)]);
  }

  function removeItem(clientId: number) {
    setItems((prev) => (prev.length > 1 ? prev.filter((it) => it.clientId !== clientId) : prev));
  }

  // 2026-10-29 — live invoice total for the round-off control below. A null
  // GST pick is "No GST" (saved as 0%), so the preview equals the stored total.
  const invoiceGstPct = gstRatePct == null ? 0 : gstType === "IGST" ? gstRatePct : gstRatePct * 2;
  // 2026-12-19 — per-row rounding identical to purchase_bills'
  // generated total_amount / g_total_plus_gst, so the live invoice total and
  // round-off preview equal the saved rows (no paisa drift).
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const lineMoney = (rawAmount: number, pct: number) => {
    const base = r2(rawAmount);
    const total = r2(rawAmount + (rawAmount * pct) / 100);
    return { amount: base, gst: r2(total - base), total };
  };
  const invoicePreRoundTotal = items.reduce((sum, it) => {
    const eff = effectiveLine(it);
    const area = eff.qtyUnit === "PCS" ? 1 : eff.area;
    const raw = (Number(it.qty) || 0) * area * eff.rate;
    return r2(sum + lineMoney(raw, invoiceGstPct).total);
  }, 0);
  // 2026-10-31 — same split as the Multiple-Orders form, for the round-off
  // control's full working (Amount without GST / GST / Total / Round off / Net).
  const invoicePreRoundBase = items.reduce((sum, it) => {
    const eff = effectiveLine(it);
    const area = eff.qtyUnit === "PCS" ? 1 : eff.area;
    const raw = (Number(it.qty) || 0) * area * eff.rate;
    return r2(sum + lineMoney(raw, invoiceGstPct).amount);
  }, 0);

  const itemsJson = JSON.stringify(
    items.map((it) => {
      const eff = effectiveLine(it);
      return {
        workDescription: it.workDescription || null,
        qty: Number(it.qty) || 1,
        // 2026-08-27 — PCS items always send sq_feet = 1 (piece count, not a
        // size) so the existing total_amount formula (qty * sq_feet *
        // unit_rate) collapses to qty * rate-per-piece — see
        // db/2026-08-27-purchase-bills-pcs-unit.sql.
        sqFeet: eff.qtyUnit === "PCS" ? 1 : eff.measured ? eff.measured.storedArea : Number(it.sqFeetInput) || 0,
        qtyUnit: eff.qtyUnit,
        unitRate: eff.rate,
        // Server re-runs the engine on these raw numbers (authoritative area,
        // unit and rate); the values above are only the pending-migration
        // fallback.
        measurement: purchaseMeasurementPayload(it.dimensions, Number(it.qty) || 0, it.unitRateInput, measurementPrecision, rounding),
      };
    })
  );

  return (
    <form ref={formRef} action={formAction} className="space-y-3">
      {state.error && <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">{state.error}</p>}
      {state.results && (
        <div className="space-y-1 rounded-lg bg-slate-50 p-2 text-xs">
          {state.results.map((r, i) => (
            <p key={i} className={r.ok ? "text-green-700" : "text-red-700"}>
              {r.ok ? "✓" : "✗"} {r.label} — {r.ok ? r.docNo : r.error}
            </p>
          ))}
        </div>
      )}

      <input type="hidden" name="items_json" value={itemsJson} />

      <div className="space-y-2">
        {items.map((it, idx) => (
          <div key={it.clientId} className="rounded-lg border border-slate-200 bg-white p-2.5 text-xs">
            <div className="mb-1.5 flex items-center justify-between">
              <p className="font-semibold text-slate-900">Item {idx + 1}</p>
              {items.length > 1 && (
                <button type="button" onClick={() => removeItem(it.clientId)} className="text-red-500 hover:underline">
                  Remove
                </button>
              )}
            </div>
            <div>
              <label className="mb-0.5 block text-[11px] text-slate-400">Item / Work Description</label>
              <input
                value={it.workDescription}
                onChange={(e) => updateItem(it.clientId, { workDescription: e.target.value })}
                placeholder="e.g. Plain rug"
                className={inputClass}
              />
            </div>

            {(() => {
              const eff = effectiveLine(it);
              const isPcs = eff.qtyUnit === "PCS";
              return (
                <>
                  <PurchaseDimensionFields
                    value={it.dimensions}
                    onChange={(dimensions) => updateItem(it.clientId, { dimensions })}
                    derived={eff.m}
                    qty={Number(it.qty) || 0}
                    rateInput={it.unitRateInput}
                    precision={measurementPrecision}
                    idPrefix={`pbmi_${it.clientId}`}
                    enabledLengthUnits={measurementDefaults?.enabledLengthUnits}
                    enabledAreaUnits={measurementDefaults?.enabledAreaUnits}
                  />

                  {/* 2026-08-27 — hidden for PCS items and whenever the size
                      panel is driving the area: the vendor bill already states
                      a rate-per-piece, and the area is already calculated. */}
                  {!isPcs && !eff.measured && (
                    <div className="mt-1.5">
                      <PurchaseBillRateHelper
                        qty={Number(it.qty) || 0}
                        unitIsFt={it.sqFeetUnit === "FT"}
                        onApply={(sqFeet, unitRate) =>
                          updateItem(it.clientId, { sqFeetInput: String(sqFeet), unitRateInput: String(unitRate) })
                        }
                        idPrefix={`pbmi_${it.clientId}`}
                      />
                    </div>
                  )}

                  <div className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    <div>
                      <label className="mb-0.5 block text-[11px] text-slate-400">Qty {isPcs && "(Pcs)"}</label>
                      <input
                        type="number"
                        value={it.qty}
                        onChange={(e) => updateItem(it.clientId, { qty: e.target.value })}
                        className={inputClass}
                      />
                    </div>
                    <div>
                      <label className="mb-0.5 block text-[11px] text-slate-400">
                        {eff.measured
                          ? `Area (${AREA_UNIT_LABEL[it.dimensions.areaUnit]})`
                          : isPcs
                            ? "Unit"
                            : "Sq. Feet"}
                      </label>
                      <div className="flex gap-1">
                        {!isPcs && (
                          <input
                            type="number"
                            step="any"
                            readOnly={!!eff.measured}
                            value={eff.measured ? formatMeasurement(eff.measured.storedArea, 6) : it.sqFeetInput}
                            onChange={(e) => updateItem(it.clientId, { sqFeetInput: e.target.value })}
                            className={`${inputClass} ${eff.measured ? "bg-slate-50 text-slate-500" : ""}`}
                          />
                        )}
                        {eff.measured ? (
                          <span className="shrink-0 rounded-lg border border-slate-300 bg-slate-50 px-1.5 py-1.5 text-xs text-slate-600">
                            {AREA_UNIT_LABEL[it.dimensions.areaUnit]}
                          </span>
                        ) : (
                          <PurchaseQtyUnitSelect
                            value={it.sqFeetUnit}
                            onChange={(u) => updateItem(it.clientId, { sqFeetUnit: u })}
                            enabledAreaUnits={measurementDefaults?.enabledAreaUnits}
                            enabledQuantityUnits={measurementDefaults?.enabledQuantityUnits}
                          />
                        )}
                      </div>
                    </div>
                    <div>
                      <label className="mb-0.5 block text-[11px] text-slate-400">
                        {isPcs ? "Rate per Pcs" : "Unit Rate"}{" "}
                        {!isPcs && eff.qtyUnit !== "FT" && (
                          <span className="text-slate-400">
                            (per {eff.measured ? AREA_UNIT_LABEL[it.dimensions.rateUnit] : it.sqFeetUnit})
                          </span>
                        )}
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        value={it.unitRateInput}
                        onChange={(e) => updateItem(it.clientId, { unitRateInput: e.target.value })}
                        className={inputClass}
                      />
                    </div>
                  </div>
                </>
              );
            })()}
          </div>
        ))}
      </div>

      <button
        type="button"
        onClick={addItem}
        className="w-full rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100"
      >
        + Add another item
      </button>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelClass} htmlFor="pbmi_party">Vendor Party *</label>
          <select id="pbmi_party" name="vendor_party_id" required defaultValue="" className={inputClass}>
            <option value="" disabled>Select vendor</option>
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
          <label className={labelClass} htmlFor="pbmi_inv_no">Vendor Invoice No. * (shared across all items above)</label>
          <input id="pbmi_inv_no" name="vendor_invoice_no" required className={inputClass} />
        </div>
        <div>
          <label className={labelClass} htmlFor="pbmi_inv_date">Vendor Invoice Date</label>
          <input id="pbmi_inv_date" name="vendor_invoice_date" type="date" className={inputClass} />
        </div>
        <div className="col-span-2">
          <label className={labelClass} htmlFor="pbmi_gst_rate">GST (shared across all items above)</label>
          <GstSelect ratePct={gstRatePct} onRateChange={setGstRatePct} gstType={gstType} onTypeChange={setGstType} idPrefix="pbmi" />
          <input type="hidden" name="gst_rate_pct" value={gstRatePct ?? ""} />
          <input type="hidden" name="gst_type" value={gstRatePct != null ? gstType : ""} />
        </div>
      </div>

      {/* 2026-10-29 — same invoice-level round-off as the Multiple-Orders
          form: one adjustment for the whole invoice, stored on its first
          item row so every total that sums the invoice includes it once. */}
      {invoicePreRoundTotal > 0 && (
        <RoundOffField
          id="pbmi_round_off"
          payable={invoicePreRoundTotal}
          baseAmount={invoicePreRoundBase}
          gstAmount={Math.round((invoicePreRoundTotal - invoicePreRoundBase) * 100) / 100}
          gstLabel={gstRatePct == null ? "GST (0%)" : `GST ${invoiceGstPct}%${gstType === "IGST" ? " (IGST)" : " (CGST + SGST)"}`}
          label="Round Off (on the invoice total)"
          hint="Rounds the WHOLE invoice once — e.g. +0.40 makes the payable an even figure."
        />
      )}

      <button
        type="submit"
        disabled={pending || items.length === 0}
        className="w-full rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-white transition hover:bg-amber-600 disabled:opacity-50"
      >
        {pending ? "Saving..." : `Save Purchase Bill for ${items.length || 0} item(s)`}
      </button>
    </form>
  );
}
