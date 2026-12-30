"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { PrintArea } from "@/components/print-view";
import { updateInvoiceFields, deleteInvoice, refreshInvoiceTotals, attachPendingPoOrders } from "../actions";
import { UploadToFedexButton } from "./upload-to-fedex-button";
import { originDeclarationFor } from "@/lib/invoices/origin-declaration";
import { computeValueBreakdownAt, distributeItemCosts, itemCostForOrder, valueBasisOptions } from "@/lib/invoices/value-breakdown";
import {
  isEuDestination,
  merchantProductId,
  nonStandardisedManufacturerProductId,
  standardisedManufacturerProductId,
} from "@/lib/invoices/pid";

type Invoice = {
  id: string;
  company_id: string;
  store_id: string;
  invoice_no: string;
  master_invoice_no: string;
  invoice_date: string;
  shipment_term: string;
  csb_type: string;
  courier_company: string;
  department_reference_no: string | null;
  destination_country: string | null;
  origin_declaration: string | null;
  ioss_number: string | null;
  weight_kg: number | null;
  length_cm: number | null;
  width_cm: number | null;
  height_cm: number | null;
  buyer_name_address: string;
  remark: string | null;
  // 2026-08-10 additions — see db/2026-08-10-invoice-value-breakdown.sql
  value_percent: number | null;
  invoice_value_usd: number | null;
  item_cost_total: number | null;
  insurance_total: number | null;
  freight_total: number | null;
  invoice_currency: string | null;
  taxable_value_inr: number | null;
  declared_value_words: string | null;
  awb_no: string | null;
  vessel_flight_no: string | null;
  port_of_discharge: string | null;
  marks_and_nos: string | null;
  no_of_packages: number | null;
  buyer_email: string | null;
  buyer_phone: string | null;
  other_than_consignee: string | null;
  vat_number: string | null;
  eori_number: string | null;
  // 2026-08-11 additions — see db/2026-08-11-invoice-broker-duty.sql.
  broker_name: string | null;
  broker_tel: string | null;
  broker_contact: string | null;
  duty_payable_by: string | null;
  duty_payable_other_specify: string | null;
};

type Item = {
  id: string;
  ref_no: string;
  ref_no_base: string | null;
  sku_label: string | null;
  size_label: string | null;
  qty: number;
  item_category_name: string;
  hsn_code: string;
  harmonized_tariff_number: string;
  order_value_original: number;
  order_currency: string;
  order_value_usd: number | null;
  order_value_inr: number | null;
  exchange_rate_source: string | null;
  colour: string | null;
};

type Company = { id: string; name: string; logo_url: string | null } | null;
type Profile = {
  address: string | null;
  phone: string | null;
  whatsapp: string | null;
  email: string | null;
  iec: string | null;
  gstin: string | null;
  bank_name: string | null;
  account_no: string | null;
  ifsc_code: string | null;
  ad_code: string | null;
} | null;

const inputClass =
  "w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500";
const labelClass = "mb-1 block text-xs font-medium text-slate-500";

type RelatedNote = { id: string; no: string; amount: number; refNo: string };

/**
 * 2026-11-23 — the figures a recalculation replaced, read back from audit_log
 * (recalculateInvoiceBreakdownCore writes them BEFORE it rewrites the invoice,
 * because a customs invoice may already be printed/uploaded).
 */
export type TotalsHistoryEntry = {
  id: string;
  employeeName: string;
  createdAt: string;
  previousPercent: number | null;
  previousTotal: number | null;
  previousItemCost: number | null;
  previousInsurance: number | null;
  previousFreight: number | null;
  nextPercent: number | null;
  nextTotal: number | null;
  currency: string | null;
};

const DECLARATION_STATEMENT =
  "We declare that this invoice shows the actual price of the goods described and that all particulars are true and correct.";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function InvoiceView({
  invoice,
  items,
  company,
  profile,
  storeName,
  relatedNotes,
  liveOrderValueSum,
  pendingSamePo,
  totalsHistory,
}: {
  invoice: Invoice;
  items: Item[];
  company: Company;
  profile: Profile;
  storeName: string;
  relatedNotes?: { creditNotes: RelatedNote[]; debitNotes: RelatedNote[] };
  /** Sum of the linked orders' order_value_original, read live (2026-11-23). */
  liveOrderValueSum: number;
  /** Un-invoiced order rows sitting on the same PO/RF/RG number. */
  pendingSamePo: { refNo: string }[];
  /** Previous breakdowns saved before each recalculation (newest first). */
  totalsHistory: TotalsHistoryEntry[];
}) {
  const [destinationCountry, setDestinationCountry] = useState(invoice.destination_country ?? "");
  const [originDeclaration, setOriginDeclaration] = useState(invoice.origin_declaration ?? "");
  const [departmentRefNo, setDepartmentRefNo] = useState(invoice.department_reference_no ?? "");
  const [iossNumber, setIossNumber] = useState(invoice.ioss_number ?? "");
  const [vatNumber, setVatNumber] = useState(invoice.vat_number ?? "");
  const [eoriNumber, setEoriNumber] = useState(invoice.eori_number ?? "");
  const [weightKg, setWeightKg] = useState(invoice.weight_kg != null ? String(invoice.weight_kg) : "");
  const [lengthCm, setLengthCm] = useState(invoice.length_cm != null ? String(invoice.length_cm) : "");
  const [widthCm, setWidthCm] = useState(invoice.width_cm != null ? String(invoice.width_cm) : "");
  const [heightCm, setHeightCm] = useState(invoice.height_cm != null ? String(invoice.height_cm) : "");
  const [buyerNameAddress, setBuyerNameAddress] = useState(invoice.buyer_name_address);
  const [buyerEmail, setBuyerEmail] = useState(invoice.buyer_email ?? "");
  const [buyerPhone, setBuyerPhone] = useState(invoice.buyer_phone ?? "");
  const [otherThanConsignee, setOtherThanConsignee] = useState(invoice.other_than_consignee ?? "");
  const [awbNo, setAwbNo] = useState(invoice.awb_no ?? "");
  const [vesselFlightNo, setVesselFlightNo] = useState(invoice.vessel_flight_no ?? "");
  const [portOfDischarge, setPortOfDischarge] = useState(invoice.port_of_discharge ?? "");
  const [marksAndNos, setMarksAndNos] = useState(invoice.marks_and_nos ?? "");
  const [noOfPackages, setNoOfPackages] = useState(invoice.no_of_packages != null ? String(invoice.no_of_packages) : "1");
  const [itemCostTotal, setItemCostTotal] = useState(invoice.item_cost_total != null ? String(invoice.item_cost_total) : "");
  const [insuranceTotal, setInsuranceTotal] = useState(invoice.insurance_total != null ? String(invoice.insurance_total) : "");
  const [freightTotal, setFreightTotal] = useState(invoice.freight_total != null ? String(invoice.freight_total) : "");
  const [invoiceValueUsd, setInvoiceValueUsd] = useState(invoice.invoice_value_usd != null ? String(invoice.invoice_value_usd) : "");
  const [taxableValueInr, setTaxableValueInr] = useState(invoice.taxable_value_inr != null ? String(invoice.taxable_value_inr) : "");
  const [declaredValueWords, setDeclaredValueWords] = useState(invoice.declared_value_words ?? "");
  const [remark, setRemark] = useState(invoice.remark ?? "");
  const [brokerName, setBrokerName] = useState(invoice.broker_name ?? "");
  const [brokerTel, setBrokerTel] = useState(invoice.broker_tel ?? "");
  const [brokerContact, setBrokerContact] = useState(invoice.broker_contact ?? "");
  const [dutyPayableBy, setDutyPayableBy] = useState<string>(invoice.duty_payable_by ?? "");
  const [dutyPayableOtherSpecify, setDutyPayableOtherSpecify] = useState(invoice.duty_payable_other_specify ?? "");
  const [isSaving, startSave] = useTransition();
  const [isRefreshing, startRefresh] = useTransition();
  const [refreshMessage, setRefreshMessage] = useState<string | null>(null);
  const [isAttaching, startAttach] = useTransition();
  // 2026-11-23 — the basis this invoice is quoted at (60% standard / 100% of
  // the PO's full order value); recalculate applies whichever is selected.
  // Rounded to match the option values below — value_percent is numeric(5,2),
  // and a stray 59.6 must still land on a real option instead of blank.
  const [basisPercent, setBasisPercent] = useState(
    invoice.value_percent != null && Number.isFinite(Number(invoice.value_percent))
      ? String(Math.round(Number(invoice.value_percent)))
      : "60"
  );
  const [saved, setSaved] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [isDeleting, startDelete] = useTransition();
  const router = useRouter();

  const isCsbV = invoice.csb_type === "CSB-V";
  // 2026-08-11: CSB-V now follows the order's own currency instead of
  // always USD ("Use the order's original currency") — invoice_currency is
  // stored at generation time (see actions.ts). NULL means this invoice
  // was generated before that change, so fall back to the old behavior
  // exactly (USD for CSB-V) — never changes how an already-printed invoice
  // reads. Every item row's displayed Rate/Amount is its own
  // order_value_original's 30% share of the invoice value (value-
  // breakdown.ts), in that same currency.
  const displayCurrency = invoice.invoice_currency || (isCsbV ? "USD" : (items[0]?.order_currency ?? ""));
  // 2026-08-10: "sab chije according to buyer destination add honi hai" —
  // PIDs only apply to EU-destination shipments (see pid.ts's header
  // comment for the full rule + the deliberate simplification of always
  // including them for any EU destination, not just sub-€150 items).
  // Driven by the live destinationCountry state so it updates immediately
  // if the destination is edited before printing.
  const showPid = isEuDestination(destinationCountry);
  // 2026-08-11: "UK EORI NO VAT NO IOSS NO MANDETRY AS PER RULE" / "EUROPE
  // EORI NO VAT NO IOSS NO MANDETRY AS PER RULE" — surfaced as a visible
  // reminder rather than a hard block on generating/saving the invoice
  // (these numbers often aren't known yet at generation time, and every
  // field on this page stays editable afterward anyway — blocking would
  // just get in the way of that existing workflow).
  const destLower = destinationCountry.trim().toLowerCase();
  const isUkDestination = destLower === "uk" || destLower === "united kingdom";
  const needsUkEuCustomsIds = (isUkDestination || showPid) && !iossNumber && !vatNumber && !eoriNumber;
  // 2026-08-11: item table has 9 columns normally, +3 when the PID columns
  // are shown (EU only) — footer rows (COST/INSURANCE/FREIGHT/TOTAL) span
  // every column except the last one, so this has to track the real count
  // rather than a hardcoded colSpan.
  const itemTableColCount = 9 + (showPid ? 3 : 0);
  // 2026-12-30 — "manual kuch kar rahe hai to item cost alag aa ri hai":
  // the COST figure is the source of truth for the item rows. When it is
  // saved or typed by hand, spread it across rows in proportion to each
  // order's value so the rows add up to COST. The formula is only the
  // fallback when COST is blank.
  const orderValues = items.map((i) => Number(i.order_value_original || 0));
  const typedCost =
    itemCostTotal.trim() !== "" && Number.isFinite(Number(itemCostTotal)) ? Number(itemCostTotal) : null;
  const valuePercent = invoice.value_percent;
  const formulaAmounts =
    isCsbV && valuePercent != null ? orderValues.map((v) => itemCostForOrder(v, valuePercent)) : orderValues;
  const itemAmounts = typedCost != null ? distributeItemCosts(orderValues, typedCost) : formulaAmounts;
  const totalValue = itemAmounts.reduce((sum, v) => sum + v, 0);

  const costNum = Number(itemCostTotal || 0);
  const insuranceNum = Number(insuranceTotal || 0);
  const freightNum = Number(freightTotal || 0);
  const computedTotal = round2(costNum + insuranceNum + freightNum);

  function handleRefillDeclaration() {
    setOriginDeclaration(originDeclarationFor(destinationCountry));
  }

  // 2026-11-23 — the saved breakdown is a snapshot; the rows are live. Compare
  // the two so a value/qty edit made after generation is visible here instead
  // of silently disagreeing with the printed total. CSB-IV is excluded: its
  // figures were typed by hand and are supposed to differ.
  const savedBasis = invoice.value_percent != null ? Math.round(invoice.value_percent) : 60;
  // An invoice saved at a basis other than 60/100 (older store rule, bulk CSV,
  // hand-edited totals) keeps ITS OWN percentage selected instead of the
  // picker showing blank while the recalculation would silently drop back to 60%.
  const basisChoices = valueBasisOptions(invoice.value_percent);
  // 2026-11-23 — "vaha manual hona chahiye ki kitne % par banana hai": the
  // basis is typed, not picked from two fixed options (60/100 stay as
  // suggestions in the datalist). An invalid/blank entry keeps the invoice's
  // own basis, exactly like the server's normalizeValueBasisPercent.
  const typedBasis = Math.round(Number(basisPercent));
  const basisValid = Number.isFinite(typedBasis) && typedBasis >= 1 && typedBasis <= 100;
  const expectedBreakdown = isCsbV
    ? computeValueBreakdownAt(liveOrderValueSum, basisValid ? typedBasis : savedBasis)
    : null;
  const savedTotal = invoiceValueUsd ? Number(invoiceValueUsd) : null;
  const totalDrift = expectedBreakdown && savedTotal != null ? round2(expectedBreakdown.invoiceValueUsd - savedTotal) : 0;

  function handleRecalculate() {
    setRefreshMessage(null);
    if (!basisValid) {
      setRefreshMessage("Enter a value basis between 1 and 100 (e.g. 60 or 100).");
      return;
    }
    startRefresh(async () => {
      const result = await refreshInvoiceTotals(invoice.id, { valuePercent: typedBasis });
      if (result.error || !result.updated) {
        setRefreshMessage(`Error: ${result.error ?? "Recalculation failed."}`);
        return;
      }
      setInvoiceValueUsd(String(result.updated.invoiceValue));
      setItemCostTotal(String(result.updated.itemCostTotal));
      setInsuranceTotal(String(result.updated.insuranceTotal));
      setFreightTotal(String(result.updated.freightTotal));
      if (result.updated.taxableValueInr != null) setTaxableValueInr(String(result.updated.taxableValueInr));
      if (result.updated.declaredValueWords) setDeclaredValueWords(result.updated.declaredValueWords);
      setRefreshMessage(`Recalculated from the linked orders — total is now ${result.updated.invoiceValue.toFixed(2)} ${displayCurrency}.`);
    });
  }

  function handleAttachPending() {
    setRefreshMessage(null);
    startAttach(async () => {
      const result = await attachPendingPoOrders(invoice.id);
      if (result.error) {
        setRefreshMessage(`Error: ${result.error}`);
        return;
      }
      setRefreshMessage(
        `${result.attached.length} item${result.attached.length === 1 ? "" : "s"} added to this invoice: ${result.attached.join(", ")}.`
      );
      router.refresh();
    });
  }

  function handleSave() {
    setSaved(null);
    startSave(async () => {
      const result = await updateInvoiceFields(invoice.id, {
        buyer_name_address: buyerNameAddress,
        destination_country: destinationCountry || null,
        origin_declaration: originDeclaration || null,
        department_reference_no: departmentRefNo || null,
        ioss_number: iossNumber || null,
        vat_number: vatNumber || null,
        eori_number: eoriNumber || null,
        weight_kg: weightKg ? Number(weightKg) : null,
        length_cm: lengthCm ? Number(lengthCm) : null,
        width_cm: widthCm ? Number(widthCm) : null,
        height_cm: heightCm ? Number(heightCm) : null,
        awb_no: awbNo || null,
        vessel_flight_no: vesselFlightNo || null,
        port_of_discharge: portOfDischarge || null,
        marks_and_nos: marksAndNos || null,
        no_of_packages: noOfPackages ? Number(noOfPackages) : null,
        buyer_email: buyerEmail || null,
        buyer_phone: buyerPhone || null,
        other_than_consignee: otherThanConsignee || null,
        item_cost_total: itemCostTotal ? Number(itemCostTotal) : null,
        insurance_total: insuranceTotal ? Number(insuranceTotal) : null,
        freight_total: freightTotal ? Number(freightTotal) : null,
        invoice_value_usd: invoiceValueUsd ? Number(invoiceValueUsd) : null,
        taxable_value_inr: taxableValueInr ? Number(taxableValueInr) : null,
        declared_value_words: declaredValueWords || null,
        remark: remark || null,
        broker_name: brokerName || null,
        broker_tel: brokerTel || null,
        broker_contact: brokerContact || null,
        duty_payable_by: (["Exporter", "Consignee", "Other"] as const).includes(dutyPayableBy as never)
          ? (dutyPayableBy as "Exporter" | "Consignee" | "Other")
          : null,
        duty_payable_other_specify: dutyPayableOtherSpecify || null,
      });
      setSaved(result.error ? `Error: ${result.error}` : "Saved successfully.");
    });
  }

  function handleDelete() {
    if (!window.confirm(`Delete invoice "${invoice.invoice_no}"? Its orders will become available to invoice again. This cannot be undone.`)) return;
    setDeleteError(null);
    startDelete(async () => {
      const result = await deleteInvoice(invoice.id);
      if (result.error) setDeleteError(result.error);
      else router.push("/dashboard/orders");
    });
  }

  const packageLabels = Array.from({ length: Math.max(1, Number(noOfPackages) || 1) }, (_, idx) => `PACK-${idx + 1}`);

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-6 shadow-sm print:hidden">
        <h2 className="text-sm font-semibold text-slate-900">Edit before printing</h2>
        {saved && <p className="text-xs text-slate-500">{saved}</p>}

        <div>
          <label className={labelClass} htmlFor="buyer">Consignee — Buyer Name & Address</label>
          <textarea id="buyer" rows={2} className={inputClass} value={buyerNameAddress} onChange={(e) => setBuyerNameAddress(e.target.value)} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelClass} htmlFor="buyer_email">Buyer Email</label>
            <input id="buyer_email" className={inputClass} value={buyerEmail} onChange={(e) => setBuyerEmail(e.target.value)} />
          </div>
          <div>
            <label className={labelClass} htmlFor="buyer_phone">Buyer Phone</label>
            <input id="buyer_phone" className={inputClass} value={buyerPhone} onChange={(e) => setBuyerPhone(e.target.value)} />
          </div>
        </div>
        <div>
          <label className={labelClass} htmlFor="other_consignee">Other Than Consignee (usually blank)</label>
          <textarea id="other_consignee" rows={2} className={inputClass} value={otherThanConsignee} onChange={(e) => setOtherThanConsignee(e.target.value)} />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelClass} htmlFor="dest_country">Destination Country</label>
            <input id="dest_country" className={inputClass} value={destinationCountry} onChange={(e) => setDestinationCountry(e.target.value)} />
          </div>
          <div>
            <label className={labelClass} htmlFor="awb_no">AWB / Tracking No.</label>
            <input id="awb_no" className={inputClass} value={awbNo} onChange={(e) => setAwbNo(e.target.value)} />
          </div>
        </div>

        {/* 2026-08-10: "agar uk & europe ki shipment hai or agar usme
            IOSS, VAT, EORI no vagera aaya hua hai according to destination
            country guideline" — typed in manually, same as IOSS. */}
        {needsUkEuCustomsIds && (
          <p className="rounded-lg bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
            UK/EU shipments require VAT, EORI, and/or IOSS numbers per customs rules — none are filled in below.
          </p>
        )}
        <div className="grid grid-cols-3 gap-3">
          <div>
            <label className={labelClass} htmlFor="ioss">IOSS Number</label>
            <input id="ioss" className={inputClass} value={iossNumber} onChange={(e) => setIossNumber(e.target.value)} />
          </div>
          <div>
            <label className={labelClass} htmlFor="vat">VAT Number</label>
            <input id="vat" className={inputClass} value={vatNumber} onChange={(e) => setVatNumber(e.target.value)} />
          </div>
          <div>
            <label className={labelClass} htmlFor="eori">EORI Number</label>
            <input id="eori" className={inputClass} value={eoriNumber} onChange={(e) => setEoriNumber(e.target.value)} />
          </div>
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label className={labelClass} htmlFor="origin_decl">Origin Declaration</label>
            <button type="button" onClick={handleRefillDeclaration} className="text-xs text-amber-600 underline">
              Refill from Country
            </button>
          </div>
          <textarea id="origin_decl" rows={4} className={inputClass} value={originDeclaration} onChange={(e) => setOriginDeclaration(e.target.value)} />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelClass} htmlFor="dept_ref">Department Reference No.</label>
            <input id="dept_ref" className={inputClass} value={departmentRefNo} onChange={(e) => setDepartmentRefNo(e.target.value)} />
          </div>
          <div>
            <label className={labelClass} htmlFor="vessel_flight_no">Vessel/Flight No.</label>
            <input id="vessel_flight_no" className={inputClass} value={vesselFlightNo} onChange={(e) => setVesselFlightNo(e.target.value)} />
          </div>
          <div>
            <label className={labelClass} htmlFor="port_of_discharge">Port of Discharge</label>
            <input id="port_of_discharge" className={inputClass} value={portOfDischarge} onChange={(e) => setPortOfDischarge(e.target.value)} />
          </div>
          <div>
            <label className={labelClass} htmlFor="marks_and_nos">Marks & Nos./Container No.</label>
            <input id="marks_and_nos" className={inputClass} value={marksAndNos} onChange={(e) => setMarksAndNos(e.target.value)} />
          </div>
        </div>

        {/* 2026-08-10: value breakdown — Item Cost/Insurance/Freight/Total
            for CSB-V is auto-computed at generation time (currently 60% of
            order value, see value-breakdown.ts) but stays editable here
            like everything else; for CSB-IV it was entered manually on
            the generate form and is likewise editable here. */}
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
          <p className="mb-2 text-xs font-semibold text-slate-700">
            Value Breakdown {invoice.value_percent != null && `(${invoice.value_percent}% of order value — ${invoice.csb_type})`}
          </p>

          {/* 2026-11-23 — switch an existing invoice between the standard 60%
              and the PO's full 100% order value. Nothing changes until the
              button is pressed (and saved), so a printed invoice stays put. */}
          {isCsbV && (
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <label className="text-[11px] font-medium text-slate-500" htmlFor="basis_percent">
                Value basis
              </label>
              <input
                id="basis_percent"
                type="number"
                min={1}
                max={100}
                step={1}
                value={basisPercent}
                onChange={(e) => setBasisPercent(e.target.value)}
                list="basis_percent_suggestions"
                className="w-16 rounded-lg border border-slate-300 bg-white px-2 py-1 text-[11px] text-slate-800"
              />
              <datalist id="basis_percent_suggestions">
                {basisChoices.map((p) => (
                  <option key={p} value={String(p)} />
                ))}
              </datalist>
              <span className="text-[11px] text-slate-500">% of order value</span>
              {basisValid && typedBasis !== savedBasis && (
                <button
                  type="button"
                  onClick={handleRecalculate}
                  disabled={isRefreshing}
                  className="rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-[11px] font-medium text-amber-900 hover:bg-amber-50 disabled:opacity-50"
                >
                  {isRefreshing ? "Applying…" : `Apply ${typedBasis}% and recalculate`}
                </button>
              )}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <div>
              <label className={labelClass} htmlFor="item_cost_total">Item Cost ({displayCurrency})</label>
              <input id="item_cost_total" type="number" step="0.01" className={inputClass} value={itemCostTotal} onChange={(e) => setItemCostTotal(e.target.value)} />
            </div>
            <div>
              <label className={labelClass} htmlFor="insurance_total">Insurance ({displayCurrency})</label>
              <input id="insurance_total" type="number" step="0.01" className={inputClass} value={insuranceTotal} onChange={(e) => setInsuranceTotal(e.target.value)} />
            </div>
            <div>
              <label className={labelClass} htmlFor="freight_total">Freight ({displayCurrency})</label>
              <input id="freight_total" type="number" step="0.01" className={inputClass} value={freightTotal} onChange={(e) => setFreightTotal(e.target.value)} />
            </div>
            <div>
              <label className={labelClass} htmlFor="invoice_value_usd">Total ({displayCurrency})</label>
              <input id="invoice_value_usd" type="number" step="0.01" className={inputClass} value={invoiceValueUsd} onChange={(e) => setInvoiceValueUsd(e.target.value)} />
            </div>
          </div>
          {invoiceValueUsd && Math.abs(computedTotal - Number(invoiceValueUsd)) > 0.01 && (
            <p className="mt-2 text-[11px] text-amber-700">
              Note: Item Cost + Insurance + Freight = {computedTotal.toFixed(2)}, which doesn&apos;t match Total ({Number(invoiceValueUsd).toFixed(2)}) — a real
              customs invoice&apos;s line items should sum to the total.
            </p>
          )}

          {/* 2026-11-23 — the item rows below are read live from the orders,
              but these four figures were a snapshot. Show the gap and let the
              employee apply the recalculation — never silently. */}
          {isCsbV && expectedBreakdown && savedTotal != null && Math.abs(totalDrift) > 0.01 && (
            <div className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
              <p>
                The linked orders now total {liveOrderValueSum.toFixed(2)} {displayCurrency}, which makes this
                invoice&apos;s total {expectedBreakdown.invoiceValueUsd.toFixed(2)} — but the saved total is{" "}
                {savedTotal.toFixed(2)}. An order or item changed after this invoice was generated.
              </p>
              <button
                type="button"
                onClick={handleRecalculate}
                disabled={isRefreshing}
                className="mt-2 rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-[11px] font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
              >
                {isRefreshing ? "Recalculating…" : "Recalculate totals from the linked orders"}
              </button>
            </div>
          )}
          {isCsbV && expectedBreakdown && savedTotal != null && Math.abs(totalDrift) <= 0.01 && !refreshMessage && (
            <p className="mt-2 text-[11px] text-slate-400">
              Totals match the linked orders ({liveOrderValueSum.toFixed(2)} {displayCurrency}).
            </p>
          )}
          {refreshMessage && <p className="mt-2 text-[11px] text-slate-600">{refreshMessage}</p>}

          {/* 2026-11-23 — every recalculation saves the figures it replaced
              before rewriting the invoice; show them so an already-printed
              invoice can always be compared with what it now says. */}
          {totalsHistory.length > 0 && (
            <details className="mt-2 rounded-lg border border-slate-200 bg-white px-3 py-2">
              <summary className="cursor-pointer text-[11px] font-medium text-slate-600">
                Previous totals ({totalsHistory.length}) — saved before each recalculation
              </summary>
              <ul className="mt-1 space-y-1.5">
                {totalsHistory.map((h) => (
                  <li key={h.id} className="text-[11px] leading-snug text-slate-600">
                    <span className="font-medium text-slate-700">
                      {new Date(h.createdAt).toLocaleString()} · {h.employeeName}
                    </span>
                    <br />
                    Total {h.previousTotal != null ? h.previousTotal.toFixed(2) : "—"} {h.currency ?? displayCurrency}
                    {h.previousPercent != null && ` at ${h.previousPercent}%`} →{" "}
                    {h.nextTotal != null ? h.nextTotal.toFixed(2) : "—"} {h.currency ?? displayCurrency}
                    {h.nextPercent != null && ` at ${h.nextPercent}%`}
                    <br />
                    Old breakdown: Cost {h.previousItemCost != null ? h.previousItemCost.toFixed(2) : "—"} · Insurance{" "}
                    {h.previousInsurance != null ? h.previousInsurance.toFixed(2) : "—"} · Freight{" "}
                    {h.previousFreight != null ? h.previousFreight.toFixed(2) : "—"}
                  </li>
                ))}
              </ul>
            </details>
          )}

          {pendingSamePo.length > 0 && (
            <div className="mt-2 rounded-lg bg-slate-50 px-3 py-2 text-[11px] text-slate-700">
              <p className="font-medium text-slate-800">
                {pendingSamePo.length} more item{pendingSamePo.length === 1 ? "" : "s"} on the same PO number{" "}
                {pendingSamePo.length === 1 ? "is" : "are"} not in any invoice yet:{" "}
                {pendingSamePo.map((o) => o.refNo).join(", ")}
              </p>
              <p className="mt-0.5">
                Add {pendingSamePo.length === 1 ? "it" : "them"} to this invoice and the totals below are
                recalculated from every linked item — no second invoice, no deleting and re-creating this one. The
                added row(s) are marked Dispatched, exactly as generating an invoice does.
              </p>
              <button
                type="button"
                onClick={handleAttachPending}
                disabled={isAttaching}
                className="mt-2 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              >
                {isAttaching
                  ? "Adding…"
                  : `Add ${pendingSamePo.length} pending item${pendingSamePo.length === 1 ? "" : "s"} to this invoice`}
              </button>
            </div>
          )}
          <div className="mt-2 grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass} htmlFor="taxable_value_inr">Taxable Value (INR)</label>
              <input id="taxable_value_inr" type="number" step="0.01" className={inputClass} value={taxableValueInr} onChange={(e) => setTaxableValueInr(e.target.value)} />
            </div>
            <div>
              <label className={labelClass} htmlFor="no_of_packages">No. of Packages</label>
              <input id="no_of_packages" type="number" min={1} className={inputClass} value={noOfPackages} onChange={(e) => setNoOfPackages(e.target.value)} />
            </div>
          </div>
          <div className="mt-2">
            <label className={labelClass} htmlFor="declared_value_words">Declared Value in Words</label>
            <input id="declared_value_words" className={inputClass} value={declaredValueWords} onChange={(e) => setDeclaredValueWords(e.target.value)} />
          </div>
        </div>

        {/* 2026-08-08: "WEIGHT OR DIMENSION KYU NAHI MANG RAHA" — customs
            declaration fields, typed in here (separate from whatever
            Courier Bill/dispatch_invoices later records for freight
            billing — see actions.ts's comment). */}
        <div className="grid grid-cols-4 gap-3">
          <div>
            <label className={labelClass} htmlFor="weight_kg">Weight (kg)</label>
            <input id="weight_kg" type="number" step="0.001" className={inputClass} value={weightKg} onChange={(e) => setWeightKg(e.target.value)} />
          </div>
          <div>
            <label className={labelClass} htmlFor="length_cm">Length (cm)</label>
            <input id="length_cm" type="number" step="0.01" className={inputClass} value={lengthCm} onChange={(e) => setLengthCm(e.target.value)} />
          </div>
          <div>
            <label className={labelClass} htmlFor="width_cm">Width (cm)</label>
            <input id="width_cm" type="number" step="0.01" className={inputClass} value={widthCm} onChange={(e) => setWidthCm(e.target.value)} />
          </div>
          <div>
            <label className={labelClass} htmlFor="height_cm">Height (cm)</label>
            <input id="height_cm" type="number" step="0.01" className={inputClass} value={heightCm} onChange={(e) => setHeightCm(e.target.value)} />
          </div>
        </div>

        {/* 2026-08-11: "if there is a designated broker for this shipment,
            please provide contact information" + "Duty & Taxes payable by
            () Exporter () Consignee () Other" — dutyPayableBy defaults
            from Shipment Term at generation (DDP -> Exporter, DDU/DAP ->
            Consignee) but is freely correctable here. */}
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
          <p className="mb-2 text-xs font-semibold text-slate-700">Broker &amp; Duty Payable</p>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className={labelClass} htmlFor="broker_name">Name of Broker</label>
              <input id="broker_name" className={inputClass} value={brokerName} onChange={(e) => setBrokerName(e.target.value)} />
            </div>
            <div>
              <label className={labelClass} htmlFor="broker_tel">Broker Tel No.</label>
              <input id="broker_tel" className={inputClass} value={brokerTel} onChange={(e) => setBrokerTel(e.target.value)} />
            </div>
            <div>
              <label className={labelClass} htmlFor="broker_contact">Broker Contact Name</label>
              <input id="broker_contact" className={inputClass} value={brokerContact} onChange={(e) => setBrokerContact(e.target.value)} />
            </div>
          </div>
          <div className="mt-3">
            <label className={labelClass}>Duty &amp; Taxes Payable By</label>
            <div className="flex flex-wrap items-center gap-4 text-xs text-slate-700">
              {(["Exporter", "Consignee", "Other"] as const).map((opt) => (
                <label key={opt} className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="duty_payable_by"
                    checked={dutyPayableBy === opt}
                    onChange={() => setDutyPayableBy(opt)}
                  />
                  {opt}
                </label>
              ))}
              {dutyPayableBy && (
                <button type="button" onClick={() => setDutyPayableBy("")} className="text-[11px] text-amber-600 underline">
                  Clear
                </button>
              )}
            </div>
            {dutyPayableBy === "Other" && (
              <input
                className={`${inputClass} mt-2`}
                placeholder="Please specify"
                value={dutyPayableOtherSpecify}
                onChange={(e) => setDutyPayableOtherSpecify(e.target.value)}
              />
            )}
          </div>
        </div>

        <div>
          <label className={labelClass} htmlFor="remark">Remark</label>
          <input id="remark" className={inputClass} value={remark} onChange={(e) => setRemark(e.target.value)} />
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={handleSave}
            disabled={isSaving}
            className="flex-1 rounded-lg border border-amber-500 bg-amber-50 px-4 py-2 text-sm font-semibold text-amber-700 hover:bg-amber-100 disabled:opacity-50"
          >
            {isSaving ? "Saving..." : "Save Changes"}
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="flex-1 rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-600"
          >
            Print / Save as PDF
          </button>
        </div>

        {/* 2026-09-13 — "vaha par mujhe system vala invoice hi chahiye":
            re-sends the CURRENT saved invoice (all edits + company logo)
            to FedEx against the same AWB, so customs always has exactly
            what this system shows. */}
        <UploadToFedexButton invoiceId={invoice.id} />

        <div>
          <button
            type="button"
            onClick={handleDelete}
            disabled={isDeleting}
            className="w-full rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm font-semibold text-red-600 hover:bg-red-100 disabled:opacity-50"
          >
            {isDeleting ? "Deleting..." : "Delete Invoice"}
          </button>
          {deleteError && <p className="mt-1 text-xs text-red-600">{deleteError}</p>}
        </div>

        {relatedNotes && (relatedNotes.creditNotes.length > 0 || relatedNotes.debitNotes.length > 0) && (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <h3 className="mb-1 text-xs font-semibold text-slate-700">Related Credit/Debit Notes</h3>
            <p className="mb-2 text-[11px] text-slate-400">Documents already created against this invoice&apos;s orders (from Document Entry).</p>
            <div className="space-y-1 text-xs text-slate-600">
              {relatedNotes.creditNotes.map((n) => (
                <p key={n.id}>Credit Note <strong>{n.no}</strong> — ₹{n.amount} ({n.refNo})</p>
              ))}
              {relatedNotes.debitNotes.map((n) => (
                <p key={n.id}>Debit Note <strong>{n.no}</strong> — ₹{n.amount} ({n.refNo})</p>
              ))}
            </div>
          </div>
        )}

        {/* 2026-08-18 — "conversation rate are not showing": which exchange
            rate converted each item's foreign-currency order value into
            INR wasn't visible anywhere on this page. Reference only (not
            part of the printed customs invoice, which is correctly priced
            in the buyer's own currency) — helps whoever's finalizing the
            invoice sanity-check the INR figures before printing. */}
        {items.some((i) => i.order_currency && i.order_currency !== "INR") && (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <h3 className="mb-1 text-xs font-semibold text-slate-700">Currency Conversion (reference only)</h3>
            <p className="mb-2 text-[11px] text-slate-400">
              Rate used to convert each item&apos;s order value to INR — not printed on the invoice itself.
            </p>
            <table className="w-full text-[11px] text-slate-600">
              <thead>
                <tr className="text-left text-slate-400">
                  <th className="pb-1 pr-2 font-medium">Ref No.</th>
                  <th className="pb-1 pr-2 font-medium text-right">Order Value</th>
                  <th className="pb-1 pr-2 font-medium text-right">≈ INR</th>
                  <th className="pb-1 font-medium">Rate Source</th>
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id} className="border-t border-slate-200">
                    <td className="py-1 pr-2">{i.ref_no}</td>
                    <td className="py-1 pr-2 text-right">
                      {i.order_currency} {Number(i.order_value_original || 0).toFixed(2)}
                    </td>
                    <td className="py-1 pr-2 text-right">
                      {i.order_value_inr != null ? `₹${Number(i.order_value_inr).toFixed(2)}` : "—"}
                    </td>
                    <td className="py-1">{i.exchange_rate_source || (i.order_currency === "INR" ? "—" : "not recorded")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div>
        {/* 2026-11-22d — downloadable server-rendered PDFs (shared A4 layout:
            repeated letterhead + table head, "Page X of Y"). The HTML sheet
            below stays the on-screen/editable print view. */}
        <div className="mb-2 flex flex-wrap gap-2 print:hidden">
          {[
            { type: "invoice", label: "⬇ Invoice PDF" },
            { type: "tax-invoice", label: "⬇ Tax Invoice PDF" },
            { type: "packing-list", label: "⬇ Packing List PDF" },
          ].map((doc) => (
            <a
              key={doc.type}
              href={`/api/invoices/${invoice.id}/pdf?type=${doc.type}`}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
            >
              {doc.label}
            </a>
          ))}
        </div>
        <PrintArea id="invoice-print-area" companyName={company?.name} companyLogoUrl={company?.logo_url}>
        <div className="mx-auto min-h-[1100px] w-full bg-white p-8 text-xs text-slate-900" style={{ fontFamily: "Arial, sans-serif" }}>
          <div className="mb-2 flex items-center justify-between">
            <span className="text-sm font-bold tracking-wide">{invoice.csb_type} - INVOICE</span>
            <span className="rounded border border-slate-400 px-2 py-0.5 text-[10px] font-semibold">E-COM</span>
          </div>

          <div className="mb-4 flex items-start justify-between border-b-2 border-slate-800 pb-3">
            <div className="flex items-start gap-3">
              {company?.logo_url && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={company.logo_url} alt={company.name} className="h-12 w-12 object-contain" />
              )}
              <div>
                <div className="text-lg font-bold">{company?.name}</div>
                <div className="text-[11px] text-slate-600">{profile?.address}</div>
                <div className="text-[11px] text-slate-600">
                  {[profile?.phone && `Phone: ${profile.phone}`, profile?.whatsapp && `WhatsApp: ${profile.whatsapp}`].filter(Boolean).join(" | ")}
                </div>
                <div className="text-[11px] text-slate-600">Email: {profile?.email}</div>
              </div>
            </div>
            <div className="text-right text-[10px] leading-relaxed">
              <div>GSTIN: {profile?.gstin}</div>
              <div>I.E.C. No.: {profile?.iec}</div>
              <div>Bank AD Code: {profile?.ad_code}</div>
              <div>Bank A/C No.: {profile?.account_no}</div>
              <div>IFSC Code: {profile?.ifsc_code}</div>
              <div>Bank Name: {profile?.bank_name}</div>
              <div>Store: {storeName}</div>
            </div>
          </div>

          <div className="mb-3 grid grid-cols-2 gap-4 border-b border-slate-300 pb-3">
            <div>
              <div className="font-semibold">Invoice No. & Date</div>
              <div>{invoice.invoice_no} &middot; {invoice.invoice_date}</div>
              <div className="mt-1 text-[10px] text-slate-500">Master Invoice No.: {invoice.master_invoice_no}</div>
            </div>
            <div>
              <div className="font-semibold">Buyer&apos;s Order No. &amp; Date</div>
              {/* 2026-08-11: an invoice can now cover orders from more than
                  one PO/RF/RG batch (see the Orders page's
                  multi-row selection) — e.g. two orders from the same buyer placed
                  4 days apart, shipped together on the buyer's request. List
                  every distinct PO/RF/RG BASE number involved (ref_no_base
                  — e.g. "PO24-25-014"), not each line's own suffixed
                  ref_no (e.g. "PO24-25-014-1/2") — otherwise even an
                  ordinary single-PO invoice with 2+ line items would show
                  every suffixed sub-ref instead of just the one PO number,
                  same regression this comment is here to prevent. Falls
                  back to ref_no for any pre-existing order row that
                  predates ref_no_base (shouldn't happen going forward, but
                  keeps old invoices rendering instead of showing "—"). */}
              <div>{Array.from(new Set(items.map((i) => i.ref_no_base || i.ref_no))).join(", ") || "—"} &middot; {invoice.invoice_date}</div>
            </div>
          </div>

          <div className="mb-3 grid grid-cols-2 gap-4 border-b border-slate-300 pb-3">
            <div>
              <div className="font-semibold">CONSIGNEE —</div>
              <div className="whitespace-pre-wrap">{buyerNameAddress}</div>
              {buyerEmail && <div className="mt-1">Email: {buyerEmail}</div>}
              {buyerPhone && <div>Phone No.: {buyerPhone}</div>}
            </div>
            <div>
              <div className="font-semibold">OTHER THAN CONSIGNEE —</div>
              <div className="whitespace-pre-wrap text-slate-600">{otherThanConsignee || "—"}</div>
            </div>
          </div>

          <div className="mb-3 grid grid-cols-2 gap-4 border-b border-slate-300 pb-3">
            <div>
              <div className="font-semibold">Country of Origin of Goods</div>
              <div>INDIA</div>
            </div>
            <div>
              <div className="font-semibold">Country of Final Destination</div>
              <div>{destinationCountry || "—"}</div>
            </div>
          </div>

          {awbNo && (
            <div className="mb-3 border-b border-slate-300 pb-2 font-semibold">
              {invoice.courier_company?.toUpperCase()} TRACKING NO.: {awbNo}
            </div>
          )}

          <div className="mb-3 grid grid-cols-2 gap-4 border-b border-slate-300 pb-3">
            <div>
              <div className="font-semibold">Terms of Delivery &amp; Payment</div>
              <div>SHIPMENT TERM: {invoice.shipment_term}</div>
              {departmentRefNo && <div>DEPARTMENT REF. NO.: {departmentRefNo}</div>}
            </div>
            <div>
              <div>Pre-carriage by: By Road</div>
              {vesselFlightNo && <div>Vessel/Flight No.: {vesselFlightNo}</div>}
              <div>Port of Loading: NEW DELHI</div>
              {portOfDischarge && <div>Port of Discharge: {portOfDischarge}</div>}
            </div>
          </div>

          {/* 2026-08-11 fix: "dikh kyu nahi raha" — this was previously
              hidden entirely whenever broker fields were blank (the usual
              case), so it almost never printed. A real broker/duty-payable
              block ALWAYS appears on the form (blank lines when there's no
              broker), same as the reference sample shared — rebuilt as a
              bordered table matching that reference exactly, not
              conditional divs. */}
          <table className="mb-2 w-full border-collapse text-[10px]">
            <tbody>
              <tr>
                <td colSpan={3} className="border border-slate-300 px-2 py-1 font-semibold">
                  If there is a designated broker for this shipment, please provide contact information.
                </td>
              </tr>
              <tr>
                <td className="border border-slate-300 px-2 py-1">Name of Broker: {brokerName}</td>
                <td className="border border-slate-300 px-2 py-1">Tel. No.: {brokerTel}</td>
                <td className="border border-slate-300 px-2 py-1">Contact Name: {brokerContact}</td>
              </tr>
              <tr>
                <td colSpan={3} className="border border-slate-300 px-2 py-1">
                  <span className="font-semibold">Duties and Taxes Payable by</span>{" "}
                  {(["Exporter", "Consignee", "Other"] as const).map((opt) => (
                    <span key={opt} className="mr-4">
                      <span className="mr-1 inline-block h-3 w-3 border border-slate-500 text-center align-middle leading-3">
                        {dutyPayableBy === opt ? "X" : ""}
                      </span>
                      {opt}
                    </span>
                  ))}
                  <span>&nbsp;&nbsp;If Other, please specify {dutyPayableBy === "Other" ? dutyPayableOtherSpecify : ""}</span>
                </td>
              </tr>
            </tbody>
          </table>

          {marksAndNos && <div className="mb-1 text-[10px] text-slate-600">Marks &amp; Nos./Container No.: {marksAndNos}</div>}
          <div className="mb-2 text-[10px] text-slate-600">No. of Packages: {noOfPackages || "1"}</div>

          <table className="mb-2 w-full border-collapse text-[11px]">
            <thead>
              <tr className="border-b border-t border-slate-400 bg-slate-50">
                <th className="border border-slate-300 px-2 py-1 text-left">Reference No.</th>
                <th className="border border-slate-300 px-2 py-1 text-left">Item</th>
                <th className="border border-slate-300 px-2 py-1 text-left">HSN</th>
                <th className="border border-slate-300 px-2 py-1 text-left">Harmonized Tariff Number</th>
                <th className="border border-slate-300 px-2 py-1 text-left">Size</th>
                <th className="border border-slate-300 px-2 py-1 text-left">Origin</th>
                {showPid && (
                  <>
                    <th className="border border-slate-300 px-2 py-1 text-left">Merchant Product ID</th>
                    <th className="border border-slate-300 px-2 py-1 text-left">Non-Standardised Manufacturer Product ID</th>
                    <th className="border border-slate-300 px-2 py-1 text-left">Standardised Manufacturer Product ID</th>
                  </>
                )}
                <th className="border border-slate-300 px-2 py-1 text-right">Qty</th>
                <th className="border border-slate-300 px-2 py-1 text-right">Rate ({displayCurrency})</th>
                <th className="border border-slate-300 px-2 py-1 text-right">Amount ({displayCurrency})</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i, itemIndex) => {
                // 2026-08-11 fix: "agar quantity 2 hai or rate 22.75 hai to
                // ammount iska double ho jayga na" — `value` (= this order's
                // share of the invoice's COST, see itemAmounts above) is the
                // AMOUNT and must stay exactly as computed, so the column
                // sums to the COST row below. Rate is derived FROM it
                // (value / qty), so Rate * Qty = Amount always holds.
                const value = itemAmounts[itemIndex] ?? 0;
                const qty = i.qty || 1;
                const rate = value / qty;
                return (
                  <tr key={i.id}>
                    <td className="border border-slate-300 px-2 py-1">{i.ref_no}</td>
                    <td className="border border-slate-300 px-2 py-1">
                      {i.item_category_name}{i.colour ? ` (${i.colour})` : ""}
                      {i.sku_label && <div className="mt-0.5 text-[9px] text-slate-500">SKU: {i.sku_label}</div>}
                    </td>
                    <td className="border border-slate-300 px-2 py-1">{i.hsn_code}</td>
                    <td className="border border-slate-300 px-2 py-1">{i.harmonized_tariff_number}</td>
                    <td className="border border-slate-300 px-2 py-1">{i.size_label}</td>
                    <td className="border border-slate-300 px-2 py-1">INDIA</td>
                    {/* 2026-08-11: "Merchant Product ID Non-Standardised
                        Manufacturer Product ID Standardised Manufacturer
                        Product ID COLLOM IN INVOICE" — as their own
                        columns (was previously a text suffix under the
                        item description), EU destinations only. */}
                    {showPid && (
                      <>
                        <td className="border border-slate-300 px-2 py-1">{merchantProductId(i.sku_label)}</td>
                        <td className="border border-slate-300 px-2 py-1">{nonStandardisedManufacturerProductId(i.sku_label)}</td>
                        <td className="border border-slate-300 px-2 py-1">{standardisedManufacturerProductId()}</td>
                      </>
                    )}
                    <td className="border border-slate-300 px-2 py-1 text-right">{i.qty}</td>
                    <td className="border border-slate-300 px-2 py-1 text-right">{rate.toFixed(2)}</td>
                    <td className="border border-slate-300 px-2 py-1 text-right">{value.toFixed(2)}</td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <td className="border border-slate-300 px-2 py-1 text-right font-semibold" colSpan={itemTableColCount - 1}>COST</td>
                <td className="border border-slate-300 px-2 py-1 text-right">{itemCostTotal ? Number(itemCostTotal).toFixed(2) : totalValue.toFixed(2)}</td>
              </tr>
              <tr>
                <td className="border border-slate-300 px-2 py-1 text-right font-semibold" colSpan={itemTableColCount - 1}>INSURANCE</td>
                <td className="border border-slate-300 px-2 py-1 text-right">{insuranceTotal ? Number(insuranceTotal).toFixed(2) : "—"}</td>
              </tr>
              <tr>
                <td className="border border-slate-300 px-2 py-1 text-right font-semibold" colSpan={itemTableColCount - 1}>FREIGHT</td>
                <td className="border border-slate-300 px-2 py-1 text-right">{freightTotal ? Number(freightTotal).toFixed(2) : "—"}</td>
              </tr>
              <tr className="font-semibold">
                <td className="border border-slate-300 px-2 py-1 text-right" colSpan={itemTableColCount - 1}>TOTAL</td>
                <td className="border border-slate-300 px-2 py-1 text-right">
                  {invoiceValueUsd ? Number(invoiceValueUsd).toFixed(2) : totalValue.toFixed(2)} {displayCurrency}
                </td>
              </tr>
            </tfoot>
          </table>

          <table className="mb-3 w-full border-collapse text-[10px]">
            <thead>
              <tr className="border-b border-t border-slate-400 bg-slate-50">
                <th className="border border-slate-300 px-2 py-1 text-left">Package No.</th>
                <th className="border border-slate-300 px-2 py-1 text-right">Package Weight (kg)</th>
                <th className="border border-slate-300 px-2 py-1 text-right">L (cm)</th>
                <th className="border border-slate-300 px-2 py-1 text-right">W (cm)</th>
                <th className="border border-slate-300 px-2 py-1 text-right">H (cm)</th>
                <th className="border border-slate-300 px-2 py-1 text-right">Taxable Value (INR)</th>
              </tr>
            </thead>
            <tbody>
              {packageLabels.map((label, idx) => (
                <tr key={label}>
                  <td className="border border-slate-300 px-2 py-1">{label}</td>
                  <td className="border border-slate-300 px-2 py-1 text-right">{weightKg || "—"}</td>
                  <td className="border border-slate-300 px-2 py-1 text-right">{lengthCm || "—"}</td>
                  <td className="border border-slate-300 px-2 py-1 text-right">{widthCm || "—"}</td>
                  <td className="border border-slate-300 px-2 py-1 text-right">{heightCm || "—"}</td>
                  <td className="border border-slate-300 px-2 py-1 text-right">{idx === 0 ? taxableValueInr || "—" : ""}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="font-semibold">
                <td className="border border-slate-300 px-2 py-1">TOTAL WEIGHT</td>
                <td className="border border-slate-300 px-2 py-1 text-right" colSpan={5}>
                  {weightKg ? `${(Number(weightKg) * packageLabels.length).toFixed(3)} KG` : "—"}
                </td>
              </tr>
            </tfoot>
          </table>

          {(iossNumber || vatNumber || eoriNumber) && (
            <div className="mb-3 text-[10px] text-slate-600">
              {iossNumber && <div>IOSS Number: {iossNumber}</div>}
              {vatNumber && <div>VAT Number: {vatNumber}</div>}
              {eoriNumber && <div>EORI Number: {eoriNumber}</div>}
            </div>
          )}

          {declaredValueWords && (
            <div className="mb-2 font-semibold">Invoice Declared Value: {declaredValueWords}</div>
          )}

          <div className="mb-3 text-[10px] leading-relaxed text-slate-700">
            <div className="font-semibold">Declaration —</div>
            <div>{DECLARATION_STATEMENT}</div>
          </div>

          {originDeclaration && <div className="mb-4 text-[10px] leading-relaxed text-slate-600">{originDeclaration}</div>}

          <div className="mt-6 grid grid-cols-2 gap-4 border-t border-slate-300 pt-3 text-[10px] text-slate-600">
            <div>
              {remark && (
                <>
                  <div className="font-semibold text-slate-800">Remark</div>
                  <div>{remark}</div>
                </>
              )}
            </div>
            <div className="text-right">
              <div className="mt-8 border-t border-slate-400 pt-1">Signature &amp; Date</div>
            </div>
          </div>
        </div>
        </PrintArea>
      </div>
    </div>
  );
}
