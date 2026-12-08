"use server";

import { requireCapability, type AuthedEmployee } from "@/lib/auth/require-capability";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { originDeclarationFor } from "@/lib/invoices/origin-declaration";
import { computeDepartmentReferenceNo, isFedEx } from "@/lib/invoices/department-reference";
import {
  computeValueBreakdownAt,
  normalizeValueBasisPercent,
  valuePercentForStore,
} from "@/lib/invoices/value-breakdown";
import { amountInWords } from "@/lib/invoices/number-to-words";
import { dutyPayableByForShipmentTerm } from "@/lib/invoices/duty-payable";
import { computeCurrencyConversion } from "@/lib/orders/currency";
import { composeBuyerNameAndAddress } from "@/lib/compose-buyer-address";
import type { Json } from "@/types/database";
import { logEntryError } from "@/lib/error-log/log-entry-error";
import { logInvoiceGenerate } from "@/lib/work-report/client";
import { setOrderStatus } from "@/lib/orders/set-order-status";
import { revalidatePath } from "next/cache";

export type InvoiceFormState = {
  error: string | null;
  success: {
    invoiceId: string;
    invoiceNo: string;
    // 2026-11-27 (audit 3.4, remainder) — "3 of 12 orders could not be marked
    // Dispatched": the invoice itself was created successfully, so this is a
    // warning on the SUCCESS state, not an error.
    warning?: string;
  } | null;
};

/** generateInvoiceCore's result; `failedDispatchOrderIds` exists only on the
 * success path where some of the invoice's orders could not be moved to
 * Dispatched. Facts only — each caller words it for its own screen. */
type GenerateInvoiceCoreResult = {
  error: string | null;
  invoice: { id: string; invoice_no: string } | null;
  failedDispatchOrderIds?: string[];
};

function str(formData: FormData, key: string): string {
  return String(formData.get(key) ?? "").trim();
}
function strOrNull(formData: FormData, key: string): string | null {
  const v = str(formData, key);
  return v ? v : null;
}
function numOrNull(formData: FormData, key: string): number | null {
  const v = str(formData, key);
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// Mirrors fy_label() in db/schema.sql exactly (April = start of Indian FY)
// — kept in sync deliberately rather than round-tripping an RPC call for
// something this cheap; see reserve_next_number()'s own RPC call below for
// the part that genuinely needs to be atomic/server-side.
function fyLabel(dateStr: string): string {
  const d = new Date(dateStr + "T00:00:00Z");
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1; // 1-12
  const startYear = month < 4 ? year - 1 : year;
  const endYear = month < 4 ? year : year + 1;
  return `${String(startYear).slice(2)}-${String(endYear).slice(2)}`;
}

function formatInvoiceNo(prefix: string, fy: string, num: number): string {
  return `${prefix}-${fy}-${String(num).padStart(3, "0")}`;
}

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

type GenerateInvoiceParams = {
  orderIds: string[];
  shipmentTerm: string;
  csbType: string;
  courierCompany: string;
  destinationCountry: string | null;
  iossNumber: string | null;
  weightKg: number | null;
  lengthCm: number | null;
  widthCm: number | null;
  heightCm: number | null;
  remark: string | null;
  buyerNameAddressOverride: string | null;
  invoiceDate: string;
  // 2026-08-10 additions — see db/2026-08-10-invoice-value-breakdown.sql's
  // header comment. awbNo/buyerEmail/buyerPhone default from
  // dispatch_invoices when left blank (auto-pull, still editable
  // afterward, same pattern as buyer_name_address).
  awbNo: string | null;
  vesselFlightNo: string | null;
  portOfDischarge: string | null;
  marksAndNos: string | null;
  noOfPackages: number | null;
  buyerEmail: string | null;
  buyerPhone: string | null;
  otherThanConsignee: string | null;
  vatNumber: string | null;
  eoriNumber: string | null;
  // CSB-IV only ("csv-4 me manual rakho value kitni rakhnai hai") — manual
  // value-breakdown entry, ignored entirely for CSB-V (which always
  // auto-computes these from the 60% marketplace formula instead).
  // 2026-11-23 — CSB-V value basis: 60 (standard marketplace value) or 100
  // ("kisi PO ka 100% value par invoice"). Omitted/null keeps the old
  // behaviour exactly — the store's own percentage.
  valueBasisPercent?: number | null;
  manualInvoiceValueUsd: number | null;
  manualItemCostTotal: number | null;
  manualInsuranceTotal: number | null;
  manualFreightTotal: number | null;
  // 2026-08-11 additions — see db/2026-08-11-invoice-broker-duty.sql.
  // duty_payable_by is NOT a form input here — it's always auto-derived
  // from shipmentTerm inside generateInvoiceCore, then editable afterward.
  brokerName: string | null;
  brokerTel: string | null;
  brokerContact: string | null;
  // 2026-09-11 — set only by courier-booking/actions.ts's
  // resolveFedexLabelReferences (FedEx only, today): when the Invoice No/
  // Master Invoice No/Department Reference No were already reserved BEFORE
  // booking (so they could be printed on the courier's own label), this
  // carries those exact same numbers through so the sales_invoices row
  // created here matches the label byte-for-byte instead of a second,
  // independently-reserved set. Left null/omitted for every other caller
  // (the manual Generate Invoice screen, bulk CSV upload, every other
  // courier's auto-invoice hook), which reserves fresh numbers here exactly
  // as before this round — see reserveCsbVReferenceNumbers below.
  reservedReferenceNumbers?: { invoiceNo: string; masterInvoiceNo: string; departmentReferenceNo: string | null } | null;
  // 2026-09-13 (#7) — "jo invoice fourmula hai apna automaticly ka lekin
  // usme ek option ye bhi chahiuye ki agar manual invoice add karna chahe
  // to kese karenge. kyu ki ye jo function hai 1 april se properly chalega.
  // lekin jab abhi bich me se kar rahe hai to manual option hona chahiye
  // jese order page me aata hai po no manual add karne ka": type the
  // invoice numbers by hand for backdated/mid-year entries instead of
  // consuming the next FY-sequential reserve_next_number() values. Both
  // must be provided together (master_invoice_no is NOT NULL on
  // sales_invoices); the UNIQUE (company_id, invoice_no) constraint is the
  // duplicate guard — a collision surfaces as a clear "already exists"
  // error rather than a raw constraint message. Department Reference No
  // still auto-derives for FedEx (fully deterministic formula, see
  // department-reference.ts), but the typed manual invoice no. wins if the
  // employee overrode that too.
  manualInvoiceNo?: string | null;
  manualMasterInvoiceNo?: string | null;
  manualDepartmentReferenceNo?: string | null;
};

/**
 * Reserves the real Invoice No / Master Invoice No / Department Reference
 * No a CSB-V invoice for this company+store+date would get — pulled out of
 * generateInvoiceCore (2026-09-11) so courier-booking/actions.ts can call
 * this SAME reservation BEFORE a FedEx booking (to print the real numbers
 * on the label itself), then hand the result back to generateInvoiceCore
 * via its reservedReferenceNumbers param so both places end up with the
 * IDENTICAL numbers. See department-reference.ts for why Department
 * Reference No needs no reservation at all (fully deterministic) while
 * Invoice No/Master Invoice No do (sequential, via reserve_next_number).
 */
export async function reserveCsbVReferenceNumbers(
  supabase: ServiceClient,
  args: { companyId: string; storeId: string; invoiceDate: string; csbType: "CSB-V" | "CSB-IV"; shipmentTerm: string; courierCompany: string }
): Promise<{ error: string | null; result: { invoiceNo: string; masterInvoiceNo: string; departmentReferenceNo: string | null } | null }> {
  const [{ data: store }, { data: company }] = await Promise.all([
    supabase.from("stores").select("invoice_ref_prefix").eq("id", args.storeId).single(),
    supabase.from("companies").select("master_invoice_prefix").eq("id", args.companyId).single(),
  ]);
  if (!store?.invoice_ref_prefix) {
    return { error: "This store's invoice prefix is not set — ask an Admin to set it (Company & Items).", result: null };
  }
  if (!company?.master_invoice_prefix) {
    return { error: "This company's master invoice prefix is not set — ask an Admin to set it.", result: null };
  }

  const fy = fyLabel(args.invoiceDate);
  const { data: num, error: numError } = await supabase.rpc("reserve_next_number", {
    p_company_id: args.companyId,
    p_scope: `INVOICE_${store.invoice_ref_prefix}`,
    p_use_fy: true,
    p_as_of_date: args.invoiceDate,
  });
  if (numError || num == null) return { error: "Failed to reserve invoice number — please try again.", result: null };

  const { data: mnum, error: mnumError } = await supabase.rpc("reserve_next_number", {
    p_company_id: args.companyId,
    p_scope: "MASTER_INVOICE",
    p_use_fy: true,
    p_as_of_date: args.invoiceDate,
  });
  if (mnumError || mnum == null) return { error: "Failed to reserve master invoice number — please try again.", result: null };

  return {
    error: null,
    result: {
      invoiceNo: formatInvoiceNo(store.invoice_ref_prefix, fy, num),
      masterInvoiceNo: formatInvoiceNo(company.master_invoice_prefix, fy, mnum),
      departmentReferenceNo: isFedEx(args.courierCompany) ? computeDepartmentReferenceNo(args.csbType, args.shipmentTerm, args.invoiceDate) : null,
    },
  };
}

/**
 * The actual invoice-generation logic — pulled out of generateInvoice() so
 * bulkGenerateInvoices() (CSV upload, below) can run the EXACT same
 * numbering/validation/dispatch-marking for every batch in an uploaded
 * file, same "core function, thin per-caller wrapper" pattern as
 * createOrderCore() in orders/new/actions.ts. See claude/invoice-origin-
 * declarations-and-numbering.md for the full spec this implements.
 *
 * 2026-09-04 — exported (was module-private) so courier-booking/actions.ts's
 * auto-invoice-on-booking hook can call it directly with a synthesized
 * CSB-V params object, reusing every bit of its auto-derivation/numbering/
 * dispatch-marking logic rather than re-implementing any of it. Note this
 * bypasses the `invoicing` capability check on purpose — that check lives on
 * generateInvoice()'s wrapper below, not here, and an auto-generation
 * triggered by a successful booking is a system action, not something the
 * booking employee is themselves invoking — same reasoning bulkGenerateInvoices()
 * already relies on (it too calls this Core directly, after its OWN
 * `invoicing` capability check, not a second one per row).
 */
export async function generateInvoiceCore(
  employee: AuthedEmployee,
  supabase: ServiceClient,
  params: GenerateInvoiceParams
): Promise<GenerateInvoiceCoreResult> {
  const {
    orderIds,
    shipmentTerm,
    csbType,
    courierCompany,
    destinationCountry,
    iossNumber,
    weightKg,
    lengthCm,
    widthCm,
    heightCm,
    remark,
    buyerNameAddressOverride,
    invoiceDate,
    awbNo,
    vesselFlightNo,
    portOfDischarge,
    marksAndNos,
    noOfPackages,
    buyerEmail,
    buyerPhone,
    otherThanConsignee,
    vatNumber,
    eoriNumber,
    manualInvoiceValueUsd,
    manualItemCostTotal,
    manualInsuranceTotal,
    manualFreightTotal,
    brokerName,
    brokerTel,
    brokerContact,
  } = params;

  if (orderIds.length === 0) return { error: "Select at least one order.", invoice: null };
  if (!shipmentTerm) return { error: "Shipment Term is required.", invoice: null };
  if (csbType !== "CSB-V" && csbType !== "CSB-IV") return { error: "CSB type must be CSB-V or CSB-IV.", invoice: null };
  if (!courierCompany) return { error: "Courier Company is required.", invoice: null };

  const { data: orders, error: ordersError } = await supabase
    .from("orders")
    .select(
      "id, company_id, store_id, buyer_name_address, buyer_address1, buyer_address2, buyer_address3, buyer_city, buyer_state, buyer_postal_code, order_value_usd, order_value_original, order_currency, invoice_id, status, vat_number, eori_number, ioss_number, destination_country, contact_no, email_id"
    )
    .in("id", orderIds);
  if (ordersError || !orders || orders.length !== orderIds.length) {
    return { error: "Failed to load selected orders — please try again.", invoice: null };
  }
  if (orders.some((o) => o.invoice_id)) {
    return { error: "One or more of these orders are already used in an invoice.", invoice: null };
  }
  // Pending item 2 (2026-08-08) — defense in depth alongside page.tsx's
  // query filter: a Hold order is blocked from further action, a Cancelled
  // order should never be invoiced.
  if (orders.some((o) => o.status === "Hold" || o.status === "Cancelled")) {
    return { error: "One or more of these orders are on Hold or Cancelled — take them off Hold, or deselect the Cancelled order(s), first.", invoice: null };
  }
  const companyId = orders[0].company_id;
  const storeId = orders[0].store_id;
  if (orders.some((o) => o.company_id !== companyId || o.store_id !== storeId)) {
    return { error: "All selected orders must belong to the same company and store.", invoice: null };
  }
  if (!employee.companyIds.includes(companyId)) {
    return { error: "You don't have access to this company.", invoice: null };
  }
  // 2026-08-11: CSB-V's value breakdown sums order_value_original across
  // the batch and treats the result as being IN that shared currency (see
  // value-breakdown.ts) — mixing currencies in one sum would be
  // nonsensical, so require them to match, same principle as the
  // company/store check above.
  const orderCurrency = orders[0].order_currency;
  if (csbType === "CSB-V" && orders.some((o) => o.order_currency !== orderCurrency)) {
    return { error: "All orders in this invoice must be in the same currency to compute a single value breakdown.", invoice: null };
  }

  const [{ data: store }, { data: company }] = await Promise.all([
    supabase.from("stores").select("id, name, invoice_ref_prefix").eq("id", storeId).single(),
    supabase.from("companies").select("id, master_invoice_prefix").eq("id", companyId).single(),
  ]);
  if (!store?.invoice_ref_prefix) {
    return { error: "This store's invoice prefix is not set — ask an Admin to set it (Company & Items).", invoice: null };
  }
  if (!company?.master_invoice_prefix) {
    return { error: "This company's master invoice prefix is not set — ask an Admin to set it.", invoice: null };
  }

  // 2026-08-10 value breakdown — CSB-V auto-computes from the marketplace
  // %, CSB-IV stays fully manual (see value-breakdown.ts + the SQL
  // migration's header comment for the formula and why).
  // 2026-08-11: CSB-V now sums order_value_original (the order's OWN
  // currency), not order_value_usd — "Use the order's original currency"
  // — so invoiceCurrency below is that shared currency, not always "USD".
  // For a USD order this is a no-op (order_value_original ===
  // order_value_usd), so every previously-verified USD invoice is
  // unaffected.
  let valuePercent: number | null = null;
  let invoiceValueUsd: number | null = null;
  let itemCostTotal: number | null = null;
  let insuranceTotal: number | null = null;
  let freightTotal: number | null = null;
  let invoiceCurrency: string | null = null;
  if (csbType === "CSB-V") {
    const orderValueSum = orders.reduce((sum, o) => sum + Number(o.order_value_original || 0), 0);
    // 2026-11-23 — "AGAR KISI PO KA 100% VALUE PAR INVOICE BANA PADE": the
    // value basis is now chosen on the generate form (60% standard / 100%
    // full order value). Blank or anything unusable keeps the store's own
    // rule, so every existing caller behaves exactly as before.
    const basisPercent = normalizeValueBasisPercent(
      params.valueBasisPercent,
      valuePercentForStore(store.name)
    );
    const breakdown = computeValueBreakdownAt(orderValueSum, basisPercent);
    valuePercent = breakdown.valuePercent;
    invoiceValueUsd = breakdown.invoiceValueUsd;
    itemCostTotal = breakdown.itemCostTotal;
    insuranceTotal = breakdown.insuranceTotal;
    freightTotal = breakdown.freightTotal;
    invoiceCurrency = orderCurrency;
  } else {
    // CSB-IV manual entry is explicitly labeled "(USD)" on the generate
    // form (see invoice-generate-form.tsx) — unaffected by the CSB-V
    // currency-follow change above, still always USD.
    invoiceValueUsd = manualInvoiceValueUsd;
    itemCostTotal = manualItemCostTotal;
    insuranceTotal = manualInsuranceTotal;
    freightTotal = manualFreightTotal;
    invoiceCurrency = "USD";
  }

  let taxableValueInr: number | null = null;
  let declaredValueWords: string | null = null;
  if (invoiceValueUsd != null) {
    // 2026-08-11: convert from invoiceCurrency (the order's own currency
    // for CSB-V, USD for CSB-IV) instead of always assuming USD — "taxable
    // value kis value se conversation kar rahi hai jis bhi courancy me
    // invoice ho uske according dikhaye".
    const conversion = await computeCurrencyConversion(supabase, invoiceCurrency ?? "USD", invoiceDate, invoiceValueUsd);
    taxableValueInr = conversion.inr;
    declaredValueWords = amountInWords(invoiceValueUsd, invoiceCurrency ?? "USD");
  }

  // 2026-08-11 fix: "buyer ki email contact no ... kyu nahi aara" — this
  // previously ONLY checked dispatch_invoices (a comment here incorrectly
  // claimed "orders itself has no email/phone field" — it does:
  // orders.email_id/orders.contact_no, filled in right at order entry, see
  // order-form.tsx). Since a dispatch_invoices row often doesn't exist yet
  // at invoice time (dispatch is a separate later step), the auto-pull was
  // silently failing for most orders. Now tries the order's own fields
  // FIRST (earliest, most reliably filled in), then dispatch_invoices as a
  // supplementary fallback, then AWB from dispatch (orders has no AWB
  // field — that genuinely is dispatch/logistics-only data). Never
  // overwrites an explicit value typed on the generate form.
  let resolvedAwbNo = awbNo;
  let resolvedBuyerEmail = buyerEmail || orders[0].email_id || null;
  let resolvedBuyerPhone = buyerPhone || orders[0].contact_no || null;
  if (!resolvedAwbNo || !resolvedBuyerEmail || !resolvedBuyerPhone) {
    const { data: dispatchRows } = await supabase
      .from("dispatch_invoices")
      .select("awb_no, buyer_mail, buyer_contact")
      .in("order_id", orderIds)
      .not("awb_no", "is", null)
      .limit(1);
    const d = dispatchRows?.[0];
    resolvedAwbNo = resolvedAwbNo || d?.awb_no || null;
    resolvedBuyerEmail = resolvedBuyerEmail || d?.buyer_mail || null;
    resolvedBuyerPhone = resolvedBuyerPhone || d?.buyer_contact || null;
  }

  // 2026-08-11: "EORI NO, VAT No, IOSS no order entry me pahle se mojud
  // hota hai automatic aane chahiye lekin edit mode me rahe" + "destination
  // country bhi buyer addresh me hoti hai fill kyu karva rahe" — auto-pull
  // from the order(s) (orders[0], same "first row wins" convention as
  // buyer_name_address below) when not explicitly typed on the generate
  // form. Never overwrites an explicit value with a blank auto-pull.
  const resolvedDestinationCountry = destinationCountry || orders[0].destination_country || null;
  const resolvedIossNumber = iossNumber || orders[0].ioss_number || null;
  const resolvedVatNumber = vatNumber || orders[0].vat_number || null;
  const resolvedEoriNumber = eoriNumber || orders[0].eori_number || null;

  // 2026-08-11: "ddp karenge to exporter vala checkbox automatic mark ho
  // jayega, ddu karenge to consignee vala" — see duty-payable.ts.
  const dutyPayableBy = dutyPayableByForShipmentTerm(shipmentTerm);

  let invoiceNo: string;
  let masterInvoiceNo: string;
  let departmentReferenceNo: string | null;
  if (params.manualInvoiceNo || params.manualMasterInvoiceNo) {
    // 2026-09-13 (#7) — manual numbering path. Both numbers required (see
    // the GenerateInvoiceParams doc comment); no reserve_next_number call
    // at all, so the automatic sequence is NOT consumed by this invoice —
    // the next automatically-generated invoice continues from wherever the
    // FY sequence actually is, exactly what a mid-year manual entry needs.
    const manualNo = (params.manualInvoiceNo ?? "").trim();
    const manualMaster = (params.manualMasterInvoiceNo ?? "").trim();
    if (!manualNo || !manualMaster) {
      return { error: "Manual invoice number requires BOTH the Invoice No. and the Master Invoice No. — fill both, or leave both blank for automatic numbering.", invoice: null };
    }
    invoiceNo = manualNo;
    masterInvoiceNo = manualMaster;
    departmentReferenceNo = params.manualDepartmentReferenceNo?.trim()
      ? params.manualDepartmentReferenceNo.trim()
      : isFedEx(courierCompany)
        ? computeDepartmentReferenceNo(csbType as "CSB-V" | "CSB-IV", shipmentTerm, invoiceDate)
        : null;
  } else if (params.reservedReferenceNumbers) {
    // 2026-09-11: courier-booking/actions.ts pre-reserved these BEFORE
    // calling the courier's API (see reserveCsbVReferenceNumbers above) so
    // the exact same numbers printed on a FedEx label land in this row too.
    ({ invoiceNo, masterInvoiceNo, departmentReferenceNo } = params.reservedReferenceNumbers);
  } else {
    const fy = fyLabel(invoiceDate);
    const { data: num, error: numError } = await supabase.rpc("reserve_next_number", {
      p_company_id: companyId,
      p_scope: `INVOICE_${store.invoice_ref_prefix}`,
      p_use_fy: true,
      p_as_of_date: invoiceDate,
    });
    if (numError || num == null) return { error: "Failed to reserve invoice number — please try again.", invoice: null };

    const { data: mnum, error: mnumError } = await supabase.rpc("reserve_next_number", {
      p_company_id: companyId,
      p_scope: "MASTER_INVOICE",
      p_use_fy: true,
      p_as_of_date: invoiceDate,
    });
    if (mnumError || mnum == null) return { error: "Failed to reserve master invoice number — please try again.", invoice: null };

    invoiceNo = formatInvoiceNo(store.invoice_ref_prefix, fy, num);
    masterInvoiceNo = formatInvoiceNo(company.master_invoice_prefix, fy, mnum);
    departmentReferenceNo = isFedEx(courierCompany)
      ? computeDepartmentReferenceNo(csbType as "CSB-V" | "CSB-IV", shipmentTerm, invoiceDate)
      : null;
  }

  const { data: invoice, error: insertError } = await supabase
    .from("sales_invoices")
    .insert({
      company_id: companyId,
      store_id: storeId,
      invoice_no: invoiceNo,
      master_invoice_no: masterInvoiceNo,
      invoice_date: invoiceDate,
      shipment_term: shipmentTerm,
      csb_type: csbType,
      courier_company: courierCompany,
      department_reference_no: departmentReferenceNo,
      destination_country: resolvedDestinationCountry,
      origin_declaration: originDeclarationFor(resolvedDestinationCountry),
      ioss_number: resolvedIossNumber,
      weight_kg: weightKg,
      length_cm: lengthCm,
      width_cm: widthCm,
      height_cm: heightCm,
      // 2026-09-08 (follow-up): orders.buyer_name_address is now name-only
      // for orders entered after that change (see order-form.tsx) — compose
      // the full printable name+address block from it plus the structured
      // fields for the CSB-V export invoice, which needs the complete
      // address for customs. Falls back to the raw field unchanged for
      // older orders that still hold the full blob there. An explicit
      // override typed on the Generate Invoice form still wins either way.
      buyer_name_address: buyerNameAddressOverride || composeBuyerNameAndAddress(orders[0]) || "",
      remark,
      value_percent: valuePercent,
      invoice_value_usd: invoiceValueUsd,
      item_cost_total: itemCostTotal,
      insurance_total: insuranceTotal,
      freight_total: freightTotal,
      invoice_currency: invoiceCurrency,
      taxable_value_inr: taxableValueInr,
      declared_value_words: declaredValueWords,
      awb_no: resolvedAwbNo,
      vessel_flight_no: vesselFlightNo,
      port_of_discharge: portOfDischarge,
      marks_and_nos: marksAndNos,
      no_of_packages: noOfPackages,
      buyer_email: resolvedBuyerEmail,
      buyer_phone: resolvedBuyerPhone,
      other_than_consignee: otherThanConsignee,
      vat_number: resolvedVatNumber,
      eori_number: resolvedEoriNumber,
      broker_name: brokerName,
      broker_tel: brokerTel,
      broker_contact: brokerContact,
      duty_payable_by: dutyPayableBy,
      created_by_employee_id: employee.id,
    })
    .select("id, invoice_no")
    .single();

  if (insertError || !invoice) {
    // 2026-09-13 (#7) — the manual-numbering path relies on the table's
    // UNIQUE (company_id, invoice_no) constraint as its duplicate guard;
    // translate that raw message into something the form can show as-is.
    // 2026-09-19 (audit fix, item B2) — master_invoice_no now has its own
    // real UNIQUE (company_id, master_invoice_no) constraint too (it had
    // none before — see db/2026-09-19-sales-invoices-master-invoice-no-
    // unique.sql). Check which constraint actually fired so the message
    // names the RIGHT field instead of always blaming invoice_no.
    if (insertError?.message.toLowerCase().includes("duplicate key")) {
      if (insertError.message.includes("master_invoice_no")) {
        return { error: `A Master Invoice No. "${masterInvoiceNo}" already exists for this company — manual master invoice numbers must be unique.`, invoice: null };
      }
      return { error: `An invoice with the number "${invoiceNo}" already exists for this company — manual invoice numbers must be unique.`, invoice: null };
    }
    return { error: `Failed to save invoice: ${insertError?.message ?? "unknown error"}`, invoice: null };
  }

  const { error: linkError } = await supabase.from("orders").update({ invoice_id: invoice.id }).in("id", orderIds);
  if (linkError) {
    return { error: `Invoice created (${invoice.invoice_no}) but an error occurred while linking the orders — please inform an Admin.`, invoice: null };
  }

  // 2026-08-08: "SABHI ORDER LIST INVOICE VALE SECTION ME DIKHE... JESE HI
  // INVOICE SUBMIT KARE TO USKA AUTOMATIC DISPATCH MARK HO JAYE SABHI JAGH"
  // — the Invoices page no longer requires an order to already be
  // Dispatched/Delivered before it's selectable (see page.tsx), which
  // removes the old manual "edit status first, then come invoice"
  // two-step. In exchange, generating the invoice now marks these orders
  // Dispatched itself, in the same request — status lives on `orders` as a
  // single column read everywhere else (Orders hub, Late Orders filter,
  // WhatsApp button, etc.), so updating it here is enough to reflect
  // "sabhi jagh" without touching any other table. Already-Delivered
  // orders are left alone (never downgraded back to Dispatched); an
  // existing dispatch_date is preserved, only orders that never had one
  // get it defaulted to the invoice date.
  const { data: notYetDispatched } = await supabase
    .from("orders")
    .select("id, dispatch_date")
    .in("id", orderIds)
    .not("status", "in", "(Dispatched,Delivered)");

  let failedDispatchOrderIds: string[] | undefined;
  if (notYetDispatched && notYetDispatched.length > 0) {
    // 2026-11-26 — audit 3.8: these updates were fire-and-forget inside
    // Promise.all, so an order that failed to move to Dispatched left the
    // invoice created with no record of why the order still showed its old
    // status. 2026-11-27 — they now go through setOrderStatus(), the same
    // writer every other status change uses, and every failure is logged.
    const dispatchResults = await Promise.all(
      notYetDispatched.map(async (o) => ({
        orderId: o.id,
        result: await setOrderStatus(supabase, {
          orderId: o.id,
          toStatus: "Dispatched",
          patch: { dispatch_date: o.dispatch_date ?? invoiceDate },
          actorEmployeeId: employee.id,
        }),
      }))
    );
    const failedDispatches = dispatchResults.filter(({ result }) => result.error);
    for (const { orderId, result } of failedDispatches) {
      await logEntryError(supabase, {
        companyId: employee.currentCompanyId,
        source: "system",
        reason: `Invoice ${invoice.invoice_no} was created but this order could not be marked Dispatched: ${result.error}`,
        referenceType: "order",
        referenceId: orderId,
        referenceLabel: invoice.invoice_no,
        raisedByEmployeeId: employee.id,
        raisedByName: employee.name,
      });
    }

    // 2026-11-27 (audit 3.4) — the invoice and its order links are already
    // saved, so this is not an `error`. Return WHICH orders failed and let the
    // caller word it: the single form shows "N of M", the CSV upload shows it
    // on the failed order's own row.
    if (failedDispatches.length > 0) {
      failedDispatchOrderIds = failedDispatches.map(({ orderId }) => orderId);
    }
  }

  revalidatePath("/dashboard/invoices");
  revalidatePath("/dashboard/orders");
  revalidatePath("/dashboard/orders/new");
  return { error: null, invoice: { id: invoice.id, invoice_no: invoice.invoice_no }, failedDispatchOrderIds };
}

/**
 * Thin FormData wrapper around generateInvoiceCore — the single-batch
 * generation form (invoice-generate-form.tsx) still calls this exactly as
 * before; only the internals moved.
 */
export async function generateInvoice(_prev: InvoiceFormState, formData: FormData): Promise<InvoiceFormState> {
  const employee = await requireCapability("invoicing");
  const supabase = createServiceRoleClient();

  const orderIds = formData.getAll("order_ids").map(String).filter(Boolean);
  const result = await generateInvoiceCore(employee, supabase, {
    orderIds,
    shipmentTerm: str(formData, "shipment_term"),
    csbType: str(formData, "csb_type"),
    courierCompany: str(formData, "courier_company"),
    destinationCountry: strOrNull(formData, "destination_country"),
    iossNumber: strOrNull(formData, "ioss_number"),
    // 2026-08-08: "WEIGHT OR DIMENSION KYU NAHI MANG RAHA" — typed in AT
    // invoice time for customs declaration; deliberately a value of its
    // own on sales_invoices, not a read of dispatch_invoices' freight-
    // billing weight/dimensions (filled in separately, later, and can
    // legitimately differ) — see schema.sql's comment on these columns.
    weightKg: numOrNull(formData, "weight_kg"),
    lengthCm: numOrNull(formData, "length_cm"),
    widthCm: numOrNull(formData, "width_cm"),
    heightCm: numOrNull(formData, "height_cm"),
    remark: strOrNull(formData, "remark"),
    buyerNameAddressOverride: strOrNull(formData, "buyer_name_address"),
    invoiceDate: str(formData, "invoice_date") || new Date().toISOString().slice(0, 10),
    awbNo: strOrNull(formData, "awb_no"),
    vesselFlightNo: strOrNull(formData, "vessel_flight_no"),
    portOfDischarge: strOrNull(formData, "port_of_discharge"),
    marksAndNos: strOrNull(formData, "marks_and_nos"),
    noOfPackages: numOrNull(formData, "no_of_packages"),
    buyerEmail: strOrNull(formData, "buyer_email"),
    buyerPhone: strOrNull(formData, "buyer_phone"),
    otherThanConsignee: strOrNull(formData, "other_than_consignee"),
    vatNumber: strOrNull(formData, "vat_number"),
    eoriNumber: strOrNull(formData, "eori_number"),
    manualInvoiceValueUsd: numOrNull(formData, "manual_invoice_value_usd"),
    manualItemCostTotal: numOrNull(formData, "manual_item_cost_total"),
    manualInsuranceTotal: numOrNull(formData, "manual_insurance_total"),
    manualFreightTotal: numOrNull(formData, "manual_freight_total"),
    brokerName: strOrNull(formData, "broker_name"),
    brokerTel: strOrNull(formData, "broker_tel"),
    brokerContact: strOrNull(formData, "broker_contact"),
    // 2026-09-13 (#7) — manual numbering option (see
    // GenerateInvoiceParams.manualInvoiceNo). Blank = automatic, unchanged.
    // 2026-11-23 — 60 (standard) or 100 (full order value); see GenerateInvoiceParams.
    valueBasisPercent: numOrNull(formData, "value_basis_percent"),
    manualInvoiceNo: strOrNull(formData, "manual_invoice_no"),
    manualMasterInvoiceNo: strOrNull(formData, "manual_master_invoice_no"),
    manualDepartmentReferenceNo: strOrNull(formData, "manual_department_reference_no"),
  });

  if (result.error || !result.invoice) return { error: result.error, success: null };
    const failed = result.failedDispatchOrderIds?.length ?? 0;
  // 2026-12-05e — Log Employee Work Report for invoice generation
  if (!result.error && result.invoice) {
    await logInvoiceGenerate(
      employee.id,
      employee.name,
      (result.invoice as { order_id?: string | null }).order_id ?? null,
      result.invoice.id
    );
  }
  return {
    error: null,
    success: {
      invoiceId: result.invoice.id,
      invoiceNo: result.invoice.invoice_no,
      warning: failed
        ? `${failed} of ${orderIds.length} order${orderIds.length === 1 ? "" : "s"} could not be marked Dispatched — ` +
          `set the status from the Orders page (the reason is in the error log).`
        : undefined,
    },
  };
}

// ============================================================================
// Bulk Invoice Generation via CSV (2026-08-08 — "INVOICE DATA PADA HAI MERE
// PASS JIS JIS ORDER KA BANEGA TO CSV UPLOD OR TAMPLATE DOWNOLAD KA OPTION
// DO"). One CSV row = one order to include in an invoice; rows are grouped
// into batches by the order's (company_id, store_id, ref_no_base) — the
// exact same buyer-batch unit the single-invoice screen already groups by
// (see page.tsx) — and each batch runs through generateInvoiceCore exactly
// once, so a multi-order invoice needs one CSV row per order, all sharing
// the same PO/RF/RG base number. Invoice-level fields (date/term/csb/
// courier/etc.) are read from the FIRST row encountered for each batch —
// if they're repeated identically on every row of that batch (simplest for
// whoever prepares the CSV) that's harmless, only the first is used.
// ============================================================================

function normalizeHeader(h: string): string {
  return h.replace(/\*/g, "").trim().toLowerCase();
}
function cellStr(row: Record<string, unknown>, byHeader: Map<string, string>, label: string): string {
  const key = byHeader.get(normalizeHeader(label));
  if (!key) return "";
  const v = row[key];
  return v === null || v === undefined ? "" : String(v).trim();
}

const MAX_BULK_INVOICE_ROWS = 500;

export type BulkInvoiceResult = {
  row: number;
  refNo: string;
  invoiceNo: string | null;
  error: string | null;
  /** 2026-11-27 — set only when this order's invoice was created but the order
   * itself could not be marked Dispatched (shown on this row, so the CSV row
   * and the PO/RF/RG number point at the exact order that needs fixing). */
  warning?: string;
};
export type BulkInvoiceState = { error: string | null; results: BulkInvoiceResult[] | null };

export async function bulkGenerateInvoices(_prev: BulkInvoiceState, formData: FormData): Promise<BulkInvoiceState> {
  const employee = await requireCapability("invoicing");
  const supabase = createServiceRoleClient();

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return { error: "Choose a CSV or Excel file first.", results: null };
  }

  let rows: Record<string, unknown>[];
  let headerKeys: string[];
  try {
    const XLSX = await import("xlsx");
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: "array" });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    rows = XLSX.utils.sheet_to_json(sheet, { defval: "", raw: false }) as Record<string, unknown>[];
    const headerRow = (XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false }) as string[][])[0];
    headerKeys = headerRow ?? (rows.length ? Object.keys(rows[0]) : []);
  } catch {
    return {
      error: "Could not read that file — make sure it's the CSV/Excel template, unmodified in structure.",
      results: null,
    };
  }

  if (!rows.length) return { error: "No data rows found in the file.", results: null };
  if (rows.length > MAX_BULK_INVOICE_ROWS) {
    return { error: `${rows.length} rows — please upload ${MAX_BULK_INVOICE_ROWS} or fewer at a time.`, results: null };
  }

  const byHeader = new Map<string, string>();
  for (const k of headerKeys) byHeader.set(normalizeHeader(k), k);

  // Resolve every row's order FIRST (read-only), so a bad PO/RF/RG number
  // fails just that row without touching the database — only rows that
  // resolve get grouped into batches and actually processed below.
  type ResolvedRow = {
    rowNum: number;
    refNo: string;
    orderId: string;
    companyId: string;
    storeId: string;
    refNoBase: string;
    fields: GenerateInvoiceParams;
  };
  const resolved: ResolvedRow[] = [];
  const rowErrors: BulkInvoiceResult[] = [];

  for (let i = 0; i < rows.length; i++) {
    const rowNum = i + 2; // header is row 1
    const raw = rows[i];
    const refNo = cellStr(raw, byHeader, "PO/RF/RG No.");
    if (!refNo) {
      rowErrors.push({ row: rowNum, refNo: "", invoiceNo: null, error: "PO/RF/RG No. is required." });
      continue;
    }

    const { data: order } = await supabase
      .from("orders")
      .select("id, company_id, store_id, ref_no_base, buyer_name_address, invoice_id, status")
      .ilike("ref_no", refNo)
      .in("company_id", employee.companyIds)
      .maybeSingle();

    if (!order) {
      rowErrors.push({ row: rowNum, refNo, invoiceNo: null, error: `No order found for "${refNo}".` });
      continue;
    }
    if (order.invoice_id) {
      rowErrors.push({ row: rowNum, refNo, invoiceNo: null, error: "This order already has an invoice." });
      continue;
    }
    if (order.status === "Hold" || order.status === "Cancelled") {
      rowErrors.push({ row: rowNum, refNo, invoiceNo: null, error: `Order is ${order.status} — cannot invoice.` });
      continue;
    }

    const csbType = cellStr(raw, byHeader, "CSB Type");
    // 2026-11-23 — the bulk upload can bill at 100% too, not just the screen.
    // Blank keeps the standard store basis exactly as every existing CSV did;
    // a value outside 1..100 fails THIS row instead of quietly billing 60%.
    const basisCell = cellStr(raw, byHeader, "Invoice Value Basis (60 or 100)");
    let valueBasisPercent: number | null = null;
    if (basisCell) {
      const parsedBasis = Number(basisCell);
      if (!Number.isFinite(parsedBasis) || parsedBasis <= 0 || parsedBasis > 100) {
        rowErrors.push({
          row: rowNum,
          refNo,
          invoiceNo: null,
          error: `Invoice Value Basis "${basisCell}" must be a percentage between 1 and 100 (normally 60 or 100).`,
        });
        continue;
      }
      valueBasisPercent = Math.round(parsedBasis);
    }
    resolved.push({
      rowNum,
      refNo,
      orderId: order.id,
      companyId: order.company_id,
      storeId: order.store_id,
      refNoBase: order.ref_no_base ?? refNo,
      fields: {
        orderIds: [],
        shipmentTerm: cellStr(raw, byHeader, "Shipment Term"),
        csbType,
        valueBasisPercent,
        courierCompany: cellStr(raw, byHeader, "Courier Company"),
        destinationCountry: cellStr(raw, byHeader, "Destination Country") || null,
        iossNumber: cellStr(raw, byHeader, "IOSS Number") || null,
        weightKg: cellStr(raw, byHeader, "Weight (kg)") ? Number(cellStr(raw, byHeader, "Weight (kg)")) : null,
        lengthCm: cellStr(raw, byHeader, "Length (cm)") ? Number(cellStr(raw, byHeader, "Length (cm)")) : null,
        widthCm: cellStr(raw, byHeader, "Width (cm)") ? Number(cellStr(raw, byHeader, "Width (cm)")) : null,
        heightCm: cellStr(raw, byHeader, "Height (cm)") ? Number(cellStr(raw, byHeader, "Height (cm)")) : null,
        remark: cellStr(raw, byHeader, "Remark") || null,
        buyerNameAddressOverride: cellStr(raw, byHeader, "Buyer Name & Address Override") || null,
        invoiceDate: cellStr(raw, byHeader, "Invoice Date") || new Date().toISOString().slice(0, 10),
        // 2026-08-10 additions — all optional columns; blank/missing in the
        // CSV is fine (AWB/buyer email/phone auto-pull from
        // dispatch_invoices, value breakdown auto-computes for CSB-V —
        // see generateInvoiceCore). Existing CSV templates without these
        // columns keep working unchanged.
        awbNo: cellStr(raw, byHeader, "AWB No.") || null,
        vesselFlightNo: cellStr(raw, byHeader, "Vessel/Flight No.") || null,
        portOfDischarge: cellStr(raw, byHeader, "Port of Discharge") || null,
        marksAndNos: cellStr(raw, byHeader, "Marks & Nos.") || null,
        noOfPackages: cellStr(raw, byHeader, "No. of Packages") ? Number(cellStr(raw, byHeader, "No. of Packages")) : null,
        buyerEmail: cellStr(raw, byHeader, "Buyer Email") || null,
        buyerPhone: cellStr(raw, byHeader, "Buyer Phone") || null,
        otherThanConsignee: cellStr(raw, byHeader, "Other Than Consignee") || null,
        vatNumber: cellStr(raw, byHeader, "VAT Number") || null,
        eoriNumber: cellStr(raw, byHeader, "EORI Number") || null,
        manualInvoiceValueUsd: cellStr(raw, byHeader, "Manual Invoice Value (USD, CSB-IV only)")
          ? Number(cellStr(raw, byHeader, "Manual Invoice Value (USD, CSB-IV only)"))
          : null,
        manualItemCostTotal: cellStr(raw, byHeader, "Manual Item Cost (USD, CSB-IV only)")
          ? Number(cellStr(raw, byHeader, "Manual Item Cost (USD, CSB-IV only)"))
          : null,
        manualInsuranceTotal: cellStr(raw, byHeader, "Manual Insurance (USD, CSB-IV only)")
          ? Number(cellStr(raw, byHeader, "Manual Insurance (USD, CSB-IV only)"))
          : null,
        manualFreightTotal: cellStr(raw, byHeader, "Manual Freight (USD, CSB-IV only)")
          ? Number(cellStr(raw, byHeader, "Manual Freight (USD, CSB-IV only)"))
          : null,
        brokerName: cellStr(raw, byHeader, "Broker Name") || null,
        brokerTel: cellStr(raw, byHeader, "Broker Tel No.") || null,
        brokerContact: cellStr(raw, byHeader, "Broker Contact Name") || null,
      },
    });
  }

  // Group resolved rows into batches — same company+store+ref_no_base,
  // exactly what the single-invoice screen groups by. Field values come
  // from the first row seen for each batch key.
  const batchOrder: string[] = [];
  const batches = new Map<string, ResolvedRow[]>();
  for (const r of resolved) {
    const key = `${r.companyId}|${r.storeId}|${r.refNoBase}`;
    if (!batches.has(key)) {
      batches.set(key, []);
      batchOrder.push(key);
    }
    batches.get(key)!.push(r);
  }

  // Sequential — reserve_next_number() must reserve in a stable order, same
  // reasoning as bulkCreateOrders() in orders/new/actions.ts.
  const results: BulkInvoiceResult[] = [...rowErrors];
  for (const key of batchOrder) {
    const groupRows = batches.get(key)!;
    const first = groupRows[0];
    const result = await generateInvoiceCore(employee, supabase, {
      ...first.fields,
      orderIds: groupRows.map((r) => r.orderId),
    });
    const failedOrderIds = result.failedDispatchOrderIds ?? [];
    for (const r of groupRows) {
      results.push({
        row: r.rowNum,
        refNo: r.refNo,
        invoiceNo: result.invoice?.invoice_no ?? null,
        error: result.error,
        // The row already shows the invoice number in green; the warning only
        // has to say that THIS order needs its status fixed. A failed batch
        // returns no ids, so this can never appear next to an error.
        warning: failedOrderIds.includes(r.orderId)
          ? "This order could not be marked Dispatched — set its status from the Orders page (the reason is in the error log)."
          : undefined,
      });
    }
  }

  results.sort((a, b) => a.row - b.row);
  return { error: null, results };
}

/**
 * Post-generation edits — invoice text (origin declaration, dept ref no.,
 * IOSS, buyer address, remark) stays editable after generation, same
 * "never auto-locked" principle as HR Letters/Certificates, but here it's
 * persisted (an invoice number is a real legal/tax document reference,
 * unlike a certificate — losing edits on refresh would be a real problem).
 */
export type SimpleResult = { error: string | null; success: boolean };

/**
 * 2026-08-07: "galat invoice ban gaya ya galat PO/RF/RG se ban gaya jiska
 * banna nahi tha uska bhi delete chahiye" — deleting a wrong/duplicate
 * invoice must ALSO free up the orders it was generated from, otherwise
 * they'd stay stuck showing as already-invoiced (orders.invoice_id set)
 * forever with no way to invoice them again. So: null out invoice_id on
 * every order pointing at this invoice FIRST (they reappear in "Ready to
 * invoice" on the Invoices page immediately), then delete the invoice row.
 * Nothing else references sales_invoices by a real foreign key — Credit
 * Notes/Debit Notes only store invoice_no as free text (a copy, not a
 * link, see db/schema.sql section 9) — so there's no other guard needed.
 */
/**
 * The actual unlink-then-delete logic, pulled out of deleteInvoice() so
 * courier-booking's cancelShipment() (2026-09-04 — auto-invoice teardown on
 * a cancelled shipment) can reuse it EXACTLY as-is, without also re-running
 * deleteInvoice()'s own `requireCapability("invoicing")` check — cancelling
 * a shipment is already authorized via `courier_booking_shipment` +
 * company-scoping in that file, and a member of staff without the separate
 * `invoicing` capability must still be able to cancel a shipment (the
 * invoice cleanup is a side effect of THAT action, not a new one of the
 * employee's own invoicing actions). Same "Core does the real work, a
 * capability-gated wrapper sits in front of it" split as
 * generateInvoiceCore/generateInvoice above.
 */
export async function deleteInvoiceCore(supabase: ServiceClient, invoiceId: string): Promise<SimpleResult> {
  const { error: unlinkError } = await supabase.from("orders").update({ invoice_id: null }).eq("invoice_id", invoiceId);
  if (unlinkError) return { error: `Could not unlink orders from this invoice: ${unlinkError.message}`, success: false };

  const { error } = await supabase.from("sales_invoices").delete().eq("id", invoiceId);
  if (error) return { error: error.message, success: false };

  revalidatePath("/dashboard/invoices");
  revalidatePath(`/dashboard/invoices/${invoiceId}`);
  return { error: null, success: true };
}

export async function deleteInvoice(invoiceId: string): Promise<SimpleResult> {
  const employee = await requireCapability("invoicing");
  const supabase = createServiceRoleClient();

  const { data: invoice } = await supabase.from("sales_invoices").select("id, company_id").eq("id", invoiceId).single();
  if (!invoice || !employee.companyIds.includes(invoice.company_id)) {
    return { error: "Invoice not found or you don't have access to this company.", success: false };
  }

  return deleteInvoiceCore(supabase, invoiceId);
}

export async function updateInvoiceFields(
  invoiceId: string,
  fields: {
    buyer_name_address?: string;
    destination_country?: string | null;
    origin_declaration?: string | null;
    department_reference_no?: string | null;
    ioss_number?: string | null;
    weight_kg?: number | null;
    length_cm?: number | null;
    width_cm?: number | null;
    height_cm?: number | null;
    remark?: string | null;
    // 2026-08-10 additions — all editable post-generation, same "generate
    // once into an editable field, never auto-resynced" convention as
    // everything else on this table.
    awb_no?: string | null;
    vessel_flight_no?: string | null;
    port_of_discharge?: string | null;
    marks_and_nos?: string | null;
    no_of_packages?: number | null;
    buyer_email?: string | null;
    buyer_phone?: string | null;
    other_than_consignee?: string | null;
    vat_number?: string | null;
    eori_number?: string | null;
    invoice_value_usd?: number | null;
    item_cost_total?: number | null;
    insurance_total?: number | null;
    freight_total?: number | null;
    invoice_currency?: string | null;
    taxable_value_inr?: number | null;
    declared_value_words?: string | null;
    // 2026-08-11 additions — see db/2026-08-11-invoice-broker-duty.sql.
    broker_name?: string | null;
    broker_tel?: string | null;
    broker_contact?: string | null;
    duty_payable_by?: "Exporter" | "Consignee" | "Other" | null; // sales_invoices CHECK union
    duty_payable_other_specify?: string | null;
  }
): Promise<{ error: string | null }> {
  const employee = await requireCapability("invoicing");
  const supabase = createServiceRoleClient();

  // 2026-08-17 security fix — every sibling write in this file (deleteInvoice)
  // re-verifies company access before writing; this one didn't, so an
  // employee with `invoicing` capability but access to fewer than all 3
  // companies could call this Server Action directly (bypassing the UI,
  // which itself filters correctly) with another company's invoiceId and
  // rewrite it. Same pattern as every other company-scoped write in this
  // codebase.
  const { data: invoice } = await supabase.from("sales_invoices").select("id, company_id").eq("id", invoiceId).single();
  if (!invoice || !employee.companyIds.includes(invoice.company_id)) {
    return { error: "Invoice not found or you don't have access to this company." };
  }

  const { error } = await supabase.from("sales_invoices").update(fields).eq("id", invoiceId);
  if (error) return { error: error.message };
  revalidatePath(`/dashboard/invoices/${invoiceId}`);
  return { error: null };
}

// ============================================================================
// Recalculate an invoice's value breakdown from its own linked orders
// (2026-11-23) — "AGAR INVOICE SE KUCH UPDATE HUA HAI TO NAHI": the invoice's
// item rows are read LIVE from the orders (orders.invoice_id), but the four
// value-breakdown figures were a snapshot taken at generation time and were
// never resynced. So editing a linked order's value/qty left the printed rows
// updated and the printed TOTAL stale.
//
// Deliberately a button, never automatic: a customs invoice that has already
// been printed/uploaded must not change number by itself. The page shows the
// difference and the employee decides when to apply it. CSB-IV is refused here
// because its breakdown was typed in by hand on purpose — recalculating it
// from the orders would overwrite a deliberate figure.
// ============================================================================
export type RefreshInvoiceTotalsResult = {
  error: string | null;
  updated: {
    invoiceValue: number;
    itemCostTotal: number;
    insuranceTotal: number;
    freightTotal: number;
    taxableValueInr: number | null;
    declaredValueWords: string | null;
  } | null;
};

async function recalculateInvoiceBreakdownCore(
  supabase: ServiceClient,
  invoiceId: string,
  valuePercentOverride: number | undefined,
  actor: { employeeId: string; employeeName: string }
): Promise<{
  error: string | null;
  updated: RefreshInvoiceTotalsResult["updated"];
  orderValueSum: number;
  orderCount: number;
}> {
  const { data: invoice } = await supabase
    .from("sales_invoices")
    .select(
      "id, company_id, store_id, invoice_no, csb_type, invoice_date, invoice_currency, value_percent, invoice_value_usd, item_cost_total, insurance_total, freight_total, taxable_value_inr, declared_value_words"
    )
    .eq("id", invoiceId)
    .single();
  if (!invoice) {
    return { error: "Invoice not found.", updated: null, orderValueSum: 0, orderCount: 0 };
  }
  if (invoice.csb_type !== "CSB-V") {
    return {
      error:
        "This is a CSB-IV invoice — its value breakdown was entered by hand and is never recalculated from the orders.",
      updated: null,
      orderValueSum: 0,
      orderCount: 0,
    };
  }

  const [{ data: orders }, { data: store }] = await Promise.all([
    supabase
      .from("orders")
      .select("id, order_value_original, order_currency")
      .eq("invoice_id", invoiceId),
    supabase.from("stores").select("id, name").eq("id", invoice.store_id).single(),
  ]);
  const rows = orders ?? [];
  if (rows.length === 0) {
    return {
      error: "This invoice has no linked orders left to recalculate from.",
      updated: null,
      orderValueSum: 0,
      orderCount: 0,
    };
  }

  // Same currency rule generateInvoiceCore enforces: one invoice, one sum.
  const currency = rows[0].order_currency;
  if (rows.some((o) => o.order_currency !== currency)) {
    return {
      error: "The linked orders are in different currencies — fix the orders before recalculating.",
      updated: null,
      orderValueSum: 0,
      orderCount: rows.length,
    };
  }

  const orderValueSum = rows.reduce((sum, o) => sum + Number(o.order_value_original || 0), 0);
  // The invoice's OWN saved percentage, not today's store rule — unless the
  // caller explicitly asks for another basis (60 -> 100 on the invoice page).
  const valuePercent = normalizeValueBasisPercent(
    valuePercentOverride,
    invoice.value_percent ?? valuePercentForStore(store?.name ?? "")
  );
  const breakdown = computeValueBreakdownAt(orderValueSum, valuePercent);
  const conversion = await computeCurrencyConversion(
    supabase,
    currency ?? "USD",
    invoice.invoice_date,
    breakdown.invoiceValueUsd
  );
  const declaredValueWords = amountInWords(breakdown.invoiceValueUsd, currency ?? "USD");

  // 2026-11-23 — keep the figures that are about to be replaced. The totals are
  // a snapshot on purpose (a customs invoice may already be printed/uploaded),
  // so the only acceptable way to rewrite them is to leave the old breakdown
  // verifiable in audit_log first — the invoice page lists these rows as
  // "Previous totals".
  // Deliberately REQUIRED, unlike logAudit()'s best-effort contract: if the
  // history cannot be written, the invoice is left exactly as it was rather
  // than silently losing its printed figures.
  const { error: historyError } = await supabase.from("audit_log").insert({
    company_id: invoice.company_id,
    employee_id: actor.employeeId,
    employee_name: actor.employeeName,
    action: "sales_invoice.value_breakdown_recalculated",
    entity_type: "sales_invoice",
    entity_id: invoiceId,
    entity_label: invoice.invoice_no,
    changes: {
      previous: {
        value_percent: invoice.value_percent,
        invoice_value_usd: invoice.invoice_value_usd,
        item_cost_total: invoice.item_cost_total,
        insurance_total: invoice.insurance_total,
        freight_total: invoice.freight_total,
        invoice_currency: invoice.invoice_currency,
        taxable_value_inr: invoice.taxable_value_inr,
        declared_value_words: invoice.declared_value_words,
      },
      next: {
        value_percent: breakdown.valuePercent,
        invoice_value_usd: breakdown.invoiceValueUsd,
        item_cost_total: breakdown.itemCostTotal,
        insurance_total: breakdown.insuranceTotal,
        freight_total: breakdown.freightTotal,
        invoice_currency: currency,
        taxable_value_inr: conversion.inr,
        declared_value_words: declaredValueWords,
      },
      order_value_sum: orderValueSum,
      order_count: rows.length,
    } as Json,
  });
  if (historyError) {
    const reason = /audit_log/i.test(historyError.message)
      ? "the audit_log table is missing — run db/2026-08-24-audit-log.sql, then try again"
      : historyError.message;
    return {
      error: `Could not save the previous totals as history (${reason}). This invoice was left unchanged.`,
      updated: null,
      orderValueSum,
      orderCount: rows.length,
    };
  }

  const { error } = await supabase
    .from("sales_invoices")
    .update({
      value_percent: breakdown.valuePercent,
      invoice_value_usd: breakdown.invoiceValueUsd,
      item_cost_total: breakdown.itemCostTotal,
      insurance_total: breakdown.insuranceTotal,
      freight_total: breakdown.freightTotal,
      invoice_currency: currency,
      taxable_value_inr: conversion.inr,
      declared_value_words: declaredValueWords,
    })
    .eq("id", invoiceId);
  if (error) {
    return {
      error: `Could not update the invoice: ${error.message}`,
      updated: null,
      orderValueSum,
      orderCount: rows.length,
    };
  }

  return {
    error: null,
    updated: {
      invoiceValue: breakdown.invoiceValueUsd,
      itemCostTotal: breakdown.itemCostTotal,
      insuranceTotal: breakdown.insuranceTotal,
      freightTotal: breakdown.freightTotal,
      taxableValueInr: conversion.inr,
      declaredValueWords,
    },
    orderValueSum,
    orderCount: rows.length,
  };
}

/**
 * Recompute this invoice's value breakdown from its linked orders.
 * `options.valuePercent` switches the basis (60 -> 100) at the same time.
 */
export async function refreshInvoiceTotals(
  invoiceId: string,
  options: { valuePercent?: number } = {}
): Promise<RefreshInvoiceTotalsResult> {
  const employee = await requireCapability("invoicing");
  const supabase = createServiceRoleClient();

  const { data: invoice } = await supabase
    .from("sales_invoices")
    .select("id, company_id")
    .eq("id", invoiceId)
    .single();
  if (!invoice || !employee.companyIds.includes(invoice.company_id)) {
    return { error: "Invoice not found or you don't have access to this company.", updated: null };
  }

  const result = await recalculateInvoiceBreakdownCore(supabase, invoiceId, options.valuePercent, {
    employeeId: employee.id,
    employeeName: employee.name,
  });
  if (result.error) return { error: result.error, updated: null };

  revalidatePath(`/dashboard/invoices/${invoiceId}`);
  revalidatePath("/dashboard/invoices");
  return { error: null, updated: result.updated };
}

// ============================================================================
// Add the PO's still-un-invoiced items to THIS invoice (2026-11-23)
// — "DUSARA JO PO ME ADD HO GAYA HAI USKO PURA UPDATE HOYE": a PO/RF/RG can gain
// another order row after its invoice was generated. Until now the invoice page
// could only warn about that row; there was no way to put it on the invoice.
//
// What this does, in one request: link every pending order row on the same PO
// number to this invoice, mark those rows Dispatched exactly as generation
// does, and recalculate the CSB-V breakdown. Rows on Hold/Cancelled are left
// alone (same rule as generation), and a row from a different store or
// currency is refused rather than silently mixed.
// ============================================================================
export type AttachPendingPoResult = RefreshInvoiceTotalsResult & { attached: string[] };

export async function attachPendingPoOrders(invoiceId: string): Promise<AttachPendingPoResult> {
  const employee = await requireCapability("invoicing");
  const supabase = createServiceRoleClient();

  const { data: invoice } = await supabase
    .from("sales_invoices")
    .select("id, company_id, store_id, csb_type, invoice_date, invoice_currency, invoice_no")
    .eq("id", invoiceId)
    .single();
  if (!invoice || !employee.companyIds.includes(invoice.company_id)) {
    return { error: "Invoice not found or you don't have access to this company.", updated: null, attached: [] };
  }

  const { data: linked } = await supabase
    .from("orders")
    .select("id, ref_no_base, order_currency")
    .eq("invoice_id", invoiceId);
  const refBases = Array.from(
    new Set((linked ?? []).map((o) => o.ref_no_base).filter((v): v is string => !!v))
  );
  if (refBases.length === 0) {
    return {
      error: "This invoice has no linked orders, so there is no PO number to look the pending items up by.",
      updated: null,
      attached: [],
    };
  }

  const { data: pending } = await supabase
    .from("orders")
    .select("id, ref_no, store_id, order_currency, status, dispatch_date")
    .eq("company_id", invoice.company_id)
    .in("ref_no_base", refBases)
    .is("invoice_id", null)
    .not("status", "in", "(Hold,Cancelled)");
  const rows = pending ?? [];
  if (rows.length === 0) {
    return { error: "There are no pending items on this PO number to add.", updated: null, attached: [] };
  }

  if (rows.some((o) => o.store_id !== invoice.store_id)) {
    return {
      error: "A pending item on this PO belongs to a different store — an invoice can only cover one store.",
      updated: null,
      attached: [],
    };
  }

  const invoiceCurrency = invoice.invoice_currency ?? linked?.[0]?.order_currency ?? null;
  if (
    invoice.csb_type === "CSB-V" &&
    invoiceCurrency &&
    rows.some((o) => o.order_currency && o.order_currency !== invoiceCurrency)
  ) {
    return {
      error: `A pending item is in a different currency than this invoice (${invoiceCurrency}) — fix the order first.`,
      updated: null,
      attached: [],
    };
  }

  const ids = rows.map((o) => o.id);
  const { error: linkError } = await supabase.from("orders").update({ invoice_id: invoiceId }).in("id", ids);
  if (linkError) {
    return { error: `Could not add the pending items: ${linkError.message}`, updated: null, attached: [] };
  }

  // Same dispatch rule as generateInvoiceCore: Dispatched, Delivered untouched.
  const notYetDispatched = rows.filter((o) => o.status !== "Dispatched" && o.status !== "Delivered");
  if (notYetDispatched.length > 0) {
    // 2026-11-27 — same setOrderStatus() writer as generation, so a failure
    // is visible on the error log instead of vanishing inside Promise.all.
    const dispatchResults = await Promise.all(
      notYetDispatched.map(async (o) => ({
        orderId: o.id,
        result: await setOrderStatus(supabase, {
          orderId: o.id,
          toStatus: "Dispatched",
          patch: { dispatch_date: o.dispatch_date ?? invoice.invoice_date },
          actorEmployeeId: employee.id,
        }),
      }))
    );
    for (const { orderId, result } of dispatchResults) {
      if (!result.error) continue;
      await logEntryError(supabase, {
        companyId: invoice.company_id,
        source: "system",
        reason: `Pending items were added to invoice ${invoice.invoice_no} but this order could not be marked Dispatched: ${result.error}`,
        referenceType: "order",
        referenceId: orderId,
        referenceLabel: invoice.invoice_no,
        raisedByEmployeeId: employee.id,
        raisedByName: employee.name,
      });
    }
  }

  const result =
    invoice.csb_type === "CSB-V"
      ? await recalculateInvoiceBreakdownCore(supabase, invoiceId, undefined, {
          employeeId: employee.id,
          employeeName: employee.name,
        })
      : { error: null, updated: null, orderValueSum: 0, orderCount: rows.length };

  revalidatePath(`/dashboard/invoices/${invoiceId}`);
  revalidatePath("/dashboard/invoices");
  revalidatePath("/dashboard/orders");
  return { error: result.error ?? null, updated: result.updated, attached: rows.map((o) => o.ref_no) };
}
