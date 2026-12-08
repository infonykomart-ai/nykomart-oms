"use server";

// Document Entry module (2026-08-07) — Credit Note / Debit Note / Washing
// Entry / Internal Invoice. Answers a direct user question: "order,
// invoice, credit note, debit note — ye ek dusre se connected hai kya?"
// At the DB level they always were (credit_notes.order_id / debit_notes.
// order_id / credit_notes.debit_note_id / orders.invoice_id — see
// db/schema.sql section 9) but there was NO UI to actually create a
// Credit/Debit Note or see that connection — the "Document Entry" tile on
// the dashboard has pointed at /dashboard/documents since the invoice
// round, and that route 404'd because this module was never built in the
// Next.js rewrite (it existed in the old Apps Script system — see
// claude/document-entry-and-pending-work-notes.md — but wasn't migrated).
// This file is the missing piece: lookupOrderForEntry surfaces the FULL
// chain (order -> its invoice, if any -> its existing credit/debit notes)
// the moment you type a PO/RF/RG number, and the save actions below write
// new Credit/Debit Notes / Washing Entries linked to that same order_id.
//
// 2026-08-07 (later round): Purchase Bill / Courier Bill / Duty & Tax Bill
// added — see the bottom of this file. Purchase Bill reuses the exact same
// flat-form + optional-order-lookup pattern as Washing Entry. Courier Bill
// (= `freight_bills`) and Duty & Tax Bill (= `duty_tax_bills`) are a
// genuinely different shape: ONE bill invoice covers MANY AWBs/orders, so
// each is a header row (freight-bill-form.tsx / duty-bill-form.tsx) plus a
// separate "assign an AWB to this bill" step (freight_bill_awb_assignments
// / duty_bill_awb_assignments, UNIQUE(order_id) — one AWB can only ever be
// billed under ONE freight/duty invoice, matching the physical reality:
// a shipment's courier charge is billed once). lookupOrderForReconciliation
// below is the shared AWB/PO lookup for that assignment step. Note these 3
// tables have NO company_id of their own (unlike credit/debit notes etc.)
// — a single courier invoice can genuinely cover shipments across all 3
// companies, so the bill header itself isn't company-scoped; only the
// AWB lookup re-checks employee.companyIds (via the order it resolves to).

import { requireCapability, requireAnyCapability, type AuthedEmployee } from "@/lib/auth/require-capability";
import { createServiceRoleClient } from "@/lib/supabase/server";
// 2026-12-05e — Employee Work Report RPC integration for credit/debit notes.
import { logCreditNote, logDebitNote } from "@/lib/work-report/client";
import { parseSizeToSqFt } from "@/lib/size-parser";
import { allocateTotal, debitNoteTotal, money2, resolveDebitNoteAdjustmentAmount } from "@/lib/notes/gst-allocation";
import {
  computePurchaseArea,
  isAreaUnit,
  isLengthUnit,
  isRoundingMode,
  measureDimensions,
  roundTo,
  type AreaUnit,
  type LengthUnit,
  type RoundingMode,
} from "@/lib/measurement";
import { resyncDispatchSummary } from "@/lib/order-packages/resync-dispatch-summary";
import { logAudit } from "@/lib/audit/log-audit";
import { groupBills } from "@/lib/bill-grouping";
import { round2 } from "@/lib/round-off";
import { apportionByWeight, nextGroupTotal } from "@/lib/ledger/apportion";
import { checkPostAmount } from "@/lib/ledger/post-amount";
// 2026-12-07 — party + exact invoice no. + required date, defined once.
import { resolveFinanceBillRows, resolvePurchaseInvoiceItemIds } from "@/lib/ledger/bill-finance-rows";
import { resolveOrderByReference, sanitizeSearchTerm } from "@/lib/orders/find-order";
// 2026-10-21 — the field-by-field diff written to the audit chain (pure, so it
// is testable outside this server-action module).
import { purchaseBillChanges } from "@/lib/purchase-bill-audit";
import { validateDateFields } from "@/lib/fy-date";
// 2026-10-28 — shared human-date parser for bulk sheets (see sheetDate below).
import { parseDateCell } from "@/lib/attendance/punch-import";
import { saveOrderRefundCore } from "../orders/actions";
import { autoSettleWalletBills } from "@/lib/wallet/auto-settle";
import { isMissingSchemaPiece, tolerateMissingColumn } from "@/lib/db/missing-column";
import { revalidatePath } from "next/cache";

// =============================================================================
// 2026-10-28e — ROUND-OFF REACHES THE FINANCE LEDGER.
//
// "jo roundoff value entry ke time hi per order honi chahiye or abhi mene ki
// hai to vo report me ledger me kahi update nhi hori". Two things were true:
//
//  1. `round_off_amt` only existed on the bill HEADER — one adjustment for a
//     whole courier invoice that covers many orders/AWBs. It is now also
//     stored per AWB (`round_off_amt` on freight_bill_awb_assignments /
//     duty_bill_awb_assignments, see db/2026-10-28e-awb-round-off.sql) and
//     entered at assignment time.
//
//  2. Once a bill had been handed to Finance, editing its round-off changed
//     nothing on the ledger: sendFreightBillToFinance/sendDutyBillToFinance
//     freeze bill_pass_register.total_amt at the reviewed figure and the edit
//     actions only re-synced the credit note. So the very round-off the user
//     entered afterwards never appeared in Bill Payment / the Party Ledger.
//
// Same rule as the 2026-09-30 credit-note fix: only the CHANGE travels, never
// an overwrite, so a manual review adjustment made at send time survives.
// Every caller below passes a signed delta — + raises the payable, − lowers
// it — and a bill that is not in Finance yet produces no mirror row and is
// therefore simply a no-op (its amount is picked up at send time anyway).
// =============================================================================
async function applyBillLedgerDelta(
  supabase: ReturnType<typeof createServiceRoleClient>,
  source: "freight_bill" | "duty_tax_bill",
  sourceId: string,
  delta: number
): Promise<string | null> {
  if (!delta || !Number.isFinite(delta)) return null;
  const { data: mirror } = await supabase
    .from("bill_pass_register")
    .select("id, total_amt")
    .eq("source", source)
    .eq("source_id", sourceId)
    .maybeSingle();
  if (!mirror) return null;
  const next = Math.round((Number(mirror.total_amt) + delta) * 100) / 100;
  const { error } = await supabase.from("bill_pass_register").update({ total_amt: next }).eq("id", mirror.id);
  if (!error) {
    revalidatePath("/dashboard/bill-payment");
    revalidatePath("/dashboard/parties");
  }
  return error?.message ?? null;
}

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

function str(formData: FormData, key: string): string {
  return String(formData.get(key) ?? "").trim();
}
function strOrNull(formData: FormData, key: string): string | null {
  const v = str(formData, key);
  return v ? v : null;
}
function numOrNull(formData: FormData, key: string): number | null {
  const v = str(formData, key);
  return v ? Number(v) : null;
}
function numOrZero(formData: FormData, key: string): number {
  const v = str(formData, key);
  return v ? Number(v) : 0;
}

export type OrderLookup = {
  error: string | null;
  order: {
    id: string;
    ref_no: string;
    company_id: string;
    store_id: string;
    buyer_name_address: string | null;
    contact_no: string | null;
    order_value_original: number;
    order_currency: string;
    order_value_usd: number | null;
    order_value_inr: number | null;
    invoice_id: string | null;
    // 2026-08-20 — Gap 2 of the 5-gaps plan: the "planned" vendor set at
    // order-entry/edit time (orders.vendor_party_id), used by
    // purchase-bill-form.tsx to PRE-FILL (not lock) the Vendor Party
    // dropdown when this order is looked up — still just a planning note,
    // not a guarantee the bill will actually come from this party.
    vendor_party_id: string | null;
  } | null;
  invoice: { id: string; invoice_no: string; master_invoice_no: string } | null;
  debitNotes: { id: string; debit_note_no: string | null; debit_amount: number }[];
  creditNotes: { id: string; cn_no: string | null; refund_amount: number }[];
};

const EMPTY_LOOKUP: OrderLookup = { error: null, order: null, invoice: null, debitNotes: [], creditNotes: [] };

/**
 * The shared PO/RF/RG lookup every doc-entry form uses — same idea as the
 * old lookupOrderForEntry() in the Apps Script version, but now it ALSO
 * surfaces the order's invoice (if generated) and any credit/debit notes
 * already raised against it, so the connection between modules is visible
 * right where someone is working, not just enforced silently in the DB.
 */
export async function lookupOrderForEntry(refNo: string): Promise<OrderLookup> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const trimmed = refNo.trim();
  if (!trimmed) return { ...EMPTY_LOOKUP, error: "Enter a PO/RF/RG number." };

  // 2026-10-22 — same "order exists but is not found" fix as the other
  // pickers: exact ilike + maybeSingle() → resolveOrderByReference.
  const match = await resolveOrderByReference(supabase, trimmed, employee.companyIds);
  if (!match.ok) return { ...EMPTY_LOOKUP, error: match.error };

  const { data: order } = await supabase
    .from("orders")
    .select(
      "id, ref_no, company_id, store_id, buyer_name_address, contact_no, order_value_original, order_currency, order_value_usd, order_value_inr, invoice_id, vendor_party_id"
    )
    .eq("id", match.id)
    .maybeSingle();

  if (!order) return { ...EMPTY_LOOKUP, error: `No order found for "${trimmed}".` };

  const [{ data: invoice }, { data: debitNotes }, { data: creditNotes }] = await Promise.all([
    order.invoice_id
      ? supabase.from("sales_invoices").select("id, invoice_no, master_invoice_no").eq("id", order.invoice_id).single()
      : Promise.resolve({ data: null }),
    supabase.from("debit_notes").select("id, debit_note_no, debit_amount").eq("order_id", order.id),
    supabase.from("credit_notes").select("id, cn_no, refund_amount").eq("order_id", order.id),
  ]);

  return {
    error: null,
    order,
    invoice: invoice ?? null,
    debitNotes: (debitNotes ?? []).map((d) => ({ ...d, debit_amount: Number(d.debit_amount) })),
    creditNotes: (creditNotes ?? []).map((c) => ({ ...c, refund_amount: Number(c.refund_amount) })),
  };
}

export type DocFormState = { error: string | null; success: { id: string; docNo: string } | null };
const initialFail = (error: string): DocFormState => ({ error, success: null });

type CreditNoteParams = {
  companyId: string;
  storeId: string | null;
  creditNoteDate: string;
  orderId: string | null;
  itemId: string | null;
  buyerName: string | null;
  refundDate: string | null;
  itemName: string | null;
  itemPrice: number | null;
  invoiceNo: string | null;
  invoiceValueUsd: number | null;
  invoiceValueInr: number | null;
  refundAmount: number;
  /** 2026-10-29 — signed round-off, already folded into the stored refund_amount. */
  roundOffAmt?: number;
  refundAmtUsd: number | null;
  refundAmtInr: number | null;
  creditNoteStatus: string | null;
  refundType: string | null;
  debitNoteId: string | null;
  remark: string | null;
  // 2026-08-27 (later same day) — "esa hi credite note me karo esa hi
  // courior ke credit note debit note me karo": vendor-side link, mirroring
  // DebitNoteParams below. partyId is optional here (unlike Debit Note's
  // required partyId) since Credit Note is still ALSO used for the
  // original sales/buyer-refund flow, which has no vendor party at all.
  partyId: string | null;
  billPassRegisterId: string | null;
  adjustTargetBillPassRegisterId: string | null;
  adjustAmount: number | null;
  adjustRemark: string | null;
  // 2026-08-29 — "ab esa system credit note ke liye bhi banao": same Rate
  // Difference Calculator as Debit Note (see DebitNoteParams above /
  // db/2026-08-29-credit-note-rate-difference.sql), but ONLY for the
  // vendor-side ("Party") flow above — per the user's own scoping ("credit
  // note po ke against me rahega ye vala, lekin agar kisi party ko bhi
  // issue karna pad gaya to uske hisab se sahi se banao"), the original
  // PO/buyer-refund fields (orderId/buyerName/itemPrice/refundAmount) are
  // untouched. All three are nullable/optional so the buyer-refund flow
  // (and any existing row) is unaffected.
  qty: number | null;
  poRate: number | null;
  billedRate: number | null;
  // 2026-09-19 (audit fix, item C1) — the Rate Difference Calculator above
  // was computing (billedRate - poRate) * qty and silently auto-filling
  // that GST-EXCLUSIVE base straight into refund_amount, with no way to
  // add GST at all in this flow — unlike this table's OWN gst_rate_pct
  // column (already populated by the Bill Payment panel's separate CN
  // creation flow, src/app/dashboard/bill-payment/credit-note-actions.ts)
  // and unlike Debit Note's parallel calculator, whose debit_amount is
  // correctly base-only because debit_notes has GENERATED cgst/sgst/total
  // columns that add GST automatically — credit_notes has no such
  // generated columns, so a supplier-side CN made through THIS calculator
  // with no GST field always under-credited the vendor by the GST portion
  // whenever GST actually applied, matching the user's own original
  // scenario verbatim ("10 rupees+GST jyada liya hai"). Fixed by adding
  // the same optional gst_rate_pct the Bill Payment panel already uses
  // (see credit-note-kinds.ts's SUPPLIER_GST_OPTIONS) to this flow too,
  // and folding it into the calculator's suggested amount.
  gstRatePct: number | null;
  // 2026-09-13 — "BHAI 2 PARKAR KE CREDIT NOTE HONGE": which of the two
  // kinds this note is — 'buyer_refund' (we refund the buyer against an
  // order) or 'supplier' (against a bill we owe: purchase-party or
  // courier-issued CN). The form derives it from party selection;
  // nullable so legacy rows and any unmigrated caller stay valid.
  cnKind: string | null;
};

async function saveCreditNoteCore(
  employee: AuthedEmployee,
  supabase: ServiceClient,
  p: CreditNoteParams
): Promise<{ error: string | null; id: string | null; docNo: string | null }> {
  if (!p.companyId) return { error: "Select a company.", id: null, docNo: null };
  if (!employee.companyIds.includes(p.companyId)) return { error: "You do not have access to this company.", id: null, docNo: null };
  if (!p.creditNoteDate) return { error: "Credit Note Date is required.", id: null, docNo: null };
  // 2026-09-17 — FY-window validation on every document date.
  const cnDateError = validateDateFields([
    { value: p.creditNoteDate, label: "Credit note date" },
    { value: p.refundDate, label: "Refund date" },
  ]);
  if (cnDateError) return { error: cnDateError, id: null, docNo: null };
  if (p.adjustTargetBillPassRegisterId && (!p.adjustAmount || p.adjustAmount <= 0)) {
    return { error: "Enter a positive adjustment amount, or clear the target invoice.", id: null, docNo: null };
  }
  // 2026-09-19 (audit fix, item C1) — same validation the Bill Payment
  // panel's own CN dialog already applies to this column.
  if (p.gstRatePct != null && ![2.5, 3, 4, 6, 9].includes(p.gstRatePct)) {
    return { error: "GST rate must be one of 2.5, 3, 4, 6 or 9 (or leave blank for no GST).", id: null, docNo: null };
  }

  // 2026-10-29 — round_off_amt is a NEW column (db/2026-10-29-round-off-
  // all-documents.sql). Same rule as every optional column in this app: if
  // that file has not been run yet, the document must still save — the
  // round-off is simply dropped, never the whole entry.
  const payload = {
      company_id: p.companyId,
      store_id: p.storeId,
      credit_note_date: p.creditNoteDate,
      order_id: p.orderId,
      item_id: p.itemId,
      buyer_name: p.buyerName,
      refund_date: p.refundDate,
      item_name: p.itemName,
      item_price: p.itemPrice,
      invoice_no: p.invoiceNo,
      invoice_value_usd: p.invoiceValueUsd,
      invoice_value_inr: p.invoiceValueInr,
      // 2026-10-29 — refund_amount stores the ROUNDED net (base + round-off)
      // so every existing reader (register, A4 sheet, Bill Payment, ledger,
      // statement, reports) reflects the round-off with no extra arithmetic;
      // round_off_amt keeps the adjustment itself for display / edit.
      refund_amount: round2(p.refundAmount + (p.roundOffAmt ?? 0)),
      round_off_amt: p.roundOffAmt ?? 0,
      refund_amt_usd: p.refundAmtUsd,
      refund_amt_inr: p.refundAmtInr,
      credit_note_status: p.creditNoteStatus,
      refund_type: p.refundType as never,
      debit_note_id: p.debitNoteId,
      party_id: p.partyId,
      bill_pass_register_id: p.billPassRegisterId,
      qty: p.qty,
      po_rate: p.poRate,
      billed_rate: p.billedRate,
      gst_rate_pct: p.gstRatePct,
      cn_kind: (p.cnKind as "buyer_refund" | "supplier" | null) ?? null,
      created_by_employee_id: employee.id,
      remark: p.remark,
  };
  const { data, error } = await tolerateMissingColumn(payload, "round_off_amt", (row) =>
    supabase.from("credit_notes").insert(row).select("id, cn_no").single()
  );

  if (error || !data) return { error: `Failed to save Credit Note: ${error?.message ?? "unknown error"}`, id: null, docNo: null };

  if (p.adjustTargetBillPassRegisterId && p.adjustAmount) {
    const { error: adjError } = await supabase.from("bill_pass_register_adjustments").insert({
      bill_pass_register_id: p.adjustTargetBillPassRegisterId,
      credit_note_id: data.id,
      amount: p.adjustAmount,
      remark: p.adjustRemark,
      created_by_employee_id: employee.id,
    });
    if (adjError) {
      // Same "don't roll back what already succeeded" approach as
      // saveDebitNoteCore's own adjustment-insert failure handling.
      return {
        error: null,
        id: data.id,
        docNo: `${data.cn_no ?? ""} (saved, but the invoice adjustment failed: ${adjError.message} — apply it manually)`,
      };
    }
  }

  return { error: null, id: data.id, docNo: data.cn_no ?? "" };
}

export async function saveCreditNote(_prev: DocFormState, formData: FormData): Promise<DocFormState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const result = await saveCreditNoteCore(employee, supabase, {
    companyId: str(formData, "company_id"),
    storeId: strOrNull(formData, "store_id"),
    creditNoteDate: str(formData, "credit_note_date"),
    orderId: strOrNull(formData, "order_id"),
    itemId: strOrNull(formData, "item_id"),
    buyerName: strOrNull(formData, "buyer_name"),
    refundDate: strOrNull(formData, "refund_date"),
    itemName: strOrNull(formData, "item_name"),
    itemPrice: numOrNull(formData, "item_price"),
    invoiceNo: strOrNull(formData, "invoice_no"),
    invoiceValueUsd: numOrNull(formData, "invoice_value_usd"),
    invoiceValueInr: numOrNull(formData, "invoice_value_inr"),
    refundAmount: numOrZero(formData, "refund_amount"),
    roundOffAmt: numOrZero(formData, "round_off_amt"),
    refundAmtUsd: numOrNull(formData, "refund_amt_usd"),
    refundAmtInr: numOrNull(formData, "refund_amt_inr"),
    creditNoteStatus: strOrNull(formData, "credit_note_status"),
    refundType: strOrNull(formData, "refund_type"),
    debitNoteId: strOrNull(formData, "debit_note_id"),
    remark: strOrNull(formData, "remark"),
    partyId: strOrNull(formData, "party_id"),
    billPassRegisterId: strOrNull(formData, "bill_pass_register_id"),
    adjustTargetBillPassRegisterId: strOrNull(formData, "adjust_target_bill_pass_register_id"),
    adjustAmount: numOrNull(formData, "adjust_amount"),
    adjustRemark: strOrNull(formData, "adjust_remark"),
    qty: numOrNull(formData, "qty"),
    poRate: numOrNull(formData, "po_rate"),
    billedRate: numOrNull(formData, "billed_rate"),
    gstRatePct: strOrNull(formData, "gst_rate_pct") ? Number(str(formData, "gst_rate_pct")) : null,
    cnKind: strOrNull(formData, "cn_kind"),
  });

  // 2026-12-05e — Log Employee Work Report for credit note activity
  await logCreditNote(employee.id, employee.name, strOrNull(formData, "order_id") ?? "", strOrNull(formData, "credit_note_date") ?? "");
  // 2026-12-05e — Log Employee Work Report for debit note activity
  await logDebitNote(employee.id, employee.name, strOrNull(formData, "order_id") ?? "", strOrNull(formData, "debit_note_date") ?? "");

  if (result.error) return initialFail(result.error);
  revalidatePath("/dashboard/documents");
  revalidatePath("/dashboard/bill-payment");
  revalidatePath("/dashboard/approvals/l1");
  revalidatePath("/dashboard/approvals/l2");
  return { error: null, success: { id: result.id!, docNo: result.docNo ?? "" } };
}

// 2026-08-27 — "credite note ya debit note agar us invoice se related ho to
// vaha dikhna cahiye sath hi link bhi hona chahiye" + "dropdown-based bill
// selection (not free-text matching)" (user's confirmed choice via
// AskUserQuestion): the Debit Note form's old "Against Invoice/Bill No."
// was a free-text field with zero real link to the bill it was about. This
// is the search behind its replacement dropdown — searches
// bill_pass_register by vendor invoice no./invoice no./party name, scoped
// to the employee's accessible companies, and GROUPS results by invoice
// (see src/lib/bill-grouping.ts) so a multi-item Purchase Bill shows as
// ONE candidate, not N. `primaryBillId` is the specific bill_pass_register
// row a note/adjustment actually attaches to (the group's first member —
// see this file's own note on bill_pass_register_adjustments below for why
// picking just one member is safe: Bill Payment/Party Ledger/P&L all sum
// adj_amt across every row in a group, so it doesn't matter WHICH member
// carries it).
export type BillSearchHit = {
  primaryBillId: string;
  companyId: string;
  partyId: string | null;
  partyName: string | null;
  label: string;
  itemCount: number;
  totalAmt: number;
  balanceDue: number;
};

export async function searchBillsForNote(query: string): Promise<BillSearchHit[]> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const trimmed = query.trim();
  if (trimmed.length < 2) return [];

  const [{ data: byInvoice }, { data: parties }] = await Promise.all([
    supabase
      .from("bill_pass_register")
      .select("id, company_id, party_id, invoice_no, vendor_invoice_no, invoice_type, invoice_date, source, total_amt, balance_due")
      .in("company_id", employee.companyIds)
      .or(`vendor_invoice_no.ilike.%${trimmed}%,invoice_no.ilike.%${trimmed}%`)
      .order("created_at", { ascending: false })
      .limit(200),
    supabase.from("parties").select("id, name"),
  ]);

  const partyName = new Map((parties ?? []).map((p) => [p.id, p.name]));
  const groups = groupBills(byInvoice ?? []);

  return groups.slice(0, 15).map((g) => {
    const first = g.bills[0];
    const ref = first.vendor_invoice_no ?? first.invoice_no ?? "—";
    const partyLabel = first.party_id ? partyName.get(first.party_id) ?? "—" : "—";
    return {
      primaryBillId: first.id,
      companyId: first.company_id,
      partyId: first.party_id,
      partyName: partyLabel,
      label: `${ref} — ${partyLabel}${g.isGroup ? ` (${g.bills.length} items)` : ""} — ${first.invoice_type ?? ""}`.trim(),
      itemCount: g.bills.length,
      totalAmt: g.bills.reduce((sum, b) => sum + Number(b.total_amt), 0),
      balanceDue: g.bills.reduce((sum, b) => sum + Number(b.balance_due ?? 0), 0),
    };
  });
}

// 2026-08-27 (follow-up) — "party select karte hi uske invocie no drop
// down aajaye us invoice me kya itme hai ya kis item par debit lagana
// ahi": typing into searchBillsForNote's box was still an extra step —
// once Company + Party are picked on the form, their bills should just
// appear as a plain dropdown with no typing, AND for a multi-item invoice
// (grouped — see src/lib/bill-grouping.ts) show WHICH item the debit
// actually belongs to, not just the invoice as a whole, so it attaches to
// the correct bill_pass_register row (the specific item), not an
// arbitrary "first member" pick.
export type PartyBillItem = {
  billPassRegisterId: string;
  description: string;
  qty: number | null;
  qtyUnit: string | null;
  unitRate: number | null;
  amount: number;
  balanceDue: number;
  /** 2026-10-29 — the PO/RF/RG no. of the order this item's bill line came
   *  from (purchase_bills.order_id, or an AWB assignment's order_id for a
   *  Courier/Duty bill). "PO NUMBER TO KAHI SELECT KARNE KA OPTION NAHI HAI
   *  OR NA ISME KAHI LIKHA HAI KI YE IS PO ORDER KA HAI" — it is now shown
   *  on every row and filterable, so a note can be traced back to its PO. */
  poNo: string | null;
};

export type PartyBillOption = {
  key: string;
  label: string;
  totalAmt: number;
  balanceDue: number;
  isGroup: boolean;
  items: PartyBillItem[];
  /** Every distinct PO/RF/RG no. billed on this invoice (a multi-PO bill
   *  carries one per item). Empty when the bill has no linked order. */
  poNos: string[];
};

export async function listBillsForParty(companyId: string, partyId: string): Promise<PartyBillOption[]> {
  const employee = await requireCapability("doc_entry");
  if (!companyId || !partyId || !employee.companyIds.includes(companyId)) return [];
  const supabase = createServiceRoleClient();

  const { data: bills } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, party_id, invoice_no, vendor_invoice_no, invoice_type, invoice_date, source, source_id, total_amt, balance_due")
    .eq("company_id", companyId)
    .eq("party_id", partyId)
    .order("invoice_date", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false })
    .limit(200);

  const allBills = bills ?? [];
  const purchaseBillIds = allBills.filter((b) => b.source === "purchase_bill" && b.source_id).map((b) => b.source_id as string);
  const freightBillIds = allBills.filter((b) => b.source === "freight_bill" && b.source_id).map((b) => b.source_id as string);
  const dutyBillIds = allBills.filter((b) => b.source === "duty_tax_bill" && b.source_id).map((b) => b.source_id as string);
  const itemDetail = new Map<string, { work_description: string | null; qty: number; qty_unit: string; unit_rate: number; order_id: string | null }>();

  // 2026-10-29 — which ORDER (PO/RF/RG no.) each bill row was billed against.
  // A Purchase Bill line points straight at its order; a Courier/Duty bill
  // covers many AWBs, so its order list comes from the AWB assignments of
  // that bill. Keyed by `${source}:${source_id}` so both lookups share one map.
  const orderIdsBySource = new Map<string, string[]>();
  function addOrder(source: string, sourceId: string, orderId: string | null | undefined) {
    if (!orderId) return;
    const key = `${source}:${sourceId}`;
    const list = orderIdsBySource.get(key) ?? [];
    if (!list.includes(orderId)) list.push(orderId);
    orderIdsBySource.set(key, list);
  }

  const [purchaseRes, freightAwbRes, dutyAwbRes] = await Promise.all([
    purchaseBillIds.length > 0
      ? supabase.from("purchase_bills").select("id, work_description, qty, qty_unit, unit_rate, order_id").in("id", purchaseBillIds)
      : Promise.resolve({ data: [] as { id: string; work_description: string | null; qty: number; qty_unit: string; unit_rate: number; order_id: string | null }[] }),
    freightBillIds.length > 0
      ? supabase.from("freight_bill_awb_assignments").select("freight_bill_id, order_id").in("freight_bill_id", freightBillIds)
      : Promise.resolve({ data: [] as { freight_bill_id: string; order_id: string }[] }),
    dutyBillIds.length > 0
      ? supabase.from("duty_bill_awb_assignments").select("duty_tax_bill_id, order_id").in("duty_tax_bill_id", dutyBillIds)
      : Promise.resolve({ data: [] as { duty_tax_bill_id: string; order_id: string }[] }),
  ]);

  for (const pb of purchaseRes.data ?? []) {
    itemDetail.set(pb.id, {
      work_description: pb.work_description,
      qty: pb.qty,
      qty_unit: pb.qty_unit,
      unit_rate: Number(pb.unit_rate),
      order_id: pb.order_id,
    });
    addOrder("purchase_bill", pb.id, pb.order_id);
  }
  for (const a of freightAwbRes.data ?? []) addOrder("freight_bill", a.freight_bill_id, a.order_id);
  for (const a of dutyAwbRes.data ?? []) addOrder("duty_tax_bill", a.duty_tax_bill_id, a.order_id);

  const orderIds = Array.from(new Set(Array.from(orderIdsBySource.values()).flat()));
  const orderRefById = new Map<string, string>();
  if (orderIds.length > 0) {
    const { data: orders } = await supabase.from("orders").select("id, ref_no").in("id", orderIds);
    for (const o of orders ?? []) {
      if (o.ref_no) orderRefById.set(o.id, o.ref_no);
    }
  }
  function poNosFor(source: string | null, sourceId: string | null): string[] {
    if (!source || !sourceId) return [];
    return (orderIdsBySource.get(`${source}:${sourceId}`) ?? [])
      .map((oid) => orderRefById.get(oid))
      .filter((ref): ref is string => Boolean(ref));
  }

  return groupBills(allBills).map((g) => {
    const first = g.bills[0];
    const ref = first.vendor_invoice_no ?? first.invoice_no ?? "—";
    const items = g.bills.map((b) => {
      const detail = b.source === "purchase_bill" && b.source_id ? itemDetail.get(b.source_id) : undefined;
      return {
        billPassRegisterId: b.id,
        description: detail?.work_description || ref,
        qty: detail?.qty ?? null,
        qtyUnit: detail?.qty_unit ?? null,
        unitRate: detail?.unit_rate ?? null,
        amount: Number(b.total_amt),
        balanceDue: Number(b.balance_due ?? 0),
        poNo: poNosFor(b.source, b.source_id)[0] ?? null,
      };
    });
    const poNos = Array.from(new Set(items.flatMap((it) => (it.poNo ? [it.poNo] : []))));
    return {
      key: g.key,
      label: `${ref}${first.invoice_date ? ` · ${first.invoice_date}` : ""}${g.isGroup ? ` (${g.bills.length} items)` : ""} — ${first.invoice_type ?? ""}`.trim(),
      totalAmt: g.bills.reduce((sum, b) => sum + Number(b.total_amt), 0),
      balanceDue: g.bills.reduce((sum, b) => sum + Number(b.balance_due ?? 0), 0),
      isGroup: g.isGroup,
      items,
      poNos,
    };
  });
}

// 2026-08-27 (later same day) — "jese invoice ka preview hota hai vese hi
// credit note debit note show hone chahiye / purchase bill ho ya kisi bhi
// party ka bill ho agar apni trf se ho ya samne party ki traf se ho
// credite note ya debit note agar us invoice se related ho to vaha dikhna
// cahiye sath hi link bhi hona chahiye": one call covering a whole page's
// worth of bill_pass_register rows at once (never call this per-row — see
// every call site below, which always passes the full visible id list).
// A note is "related" to a bill two ways: RAISED_AGAINST (its own
// bill_pass_register_id link) or ADJUSTED_AGAINST (a
// bill_pass_register_adjustments row targeting it — see
// db/2026-08-27-note-linking-and-adjustments.sql). Both show, since both
// answer "is there a credit/debit note connected to this invoice."
export type RelatedNote = {
  billPassRegisterId: string;
  id: string;
  kind: "debit" | "credit";
  docNo: string | null;
  date: string | null;
  amount: number;
  relation: "raised_against" | "adjusted_against";
};

export async function listRelatedNotesForBills(billPassRegisterIds: string[]): Promise<RelatedNote[]> {
  // 2026-09-19 (audit fix) — this had no auth check at all. Both current
  // callers (documents/page.tsx, bill-payment/page.tsx) are already
  // capability-gated Server Components, so this was not yet a real leak —
  // but it's exactly the same "service-role client, no requireAnyCapability
  // call, arbitrary ids in" shape as the getGroupMembers bug fixed the same
  // day, one careless future client-component import away from becoming one
  // (this returns credit/debit-note amounts and doc numbers across every
  // company). Fixed defensively rather than waiting for that to happen.
  await requireAnyCapability("bill_payment", "doc_entry");
  const ids = Array.from(new Set(billPassRegisterIds.filter(Boolean)));
  if (ids.length === 0) return [];
  const supabase = createServiceRoleClient();

  const [{ data: dn }, { data: cn }, { data: adj }] = await Promise.all([
    supabase
      .from("debit_notes")
      .select("id, debit_note_no, debit_note_date, debit_amount, bill_pass_register_id")
      .in("bill_pass_register_id", ids),
    supabase
      .from("credit_notes")
      .select("id, cn_no, credit_note_date, refund_amount, bill_pass_register_id")
      .in("bill_pass_register_id", ids),
    supabase.from("bill_pass_register_adjustments").select("bill_pass_register_id, amount, debit_note_id, credit_note_id").in("bill_pass_register_id", ids),
  ]);

  const notes: RelatedNote[] = [
    ...(dn ?? []).map((d) => ({
      billPassRegisterId: d.bill_pass_register_id as string,
      id: d.id,
      kind: "debit" as const,
      docNo: d.debit_note_no,
      date: d.debit_note_date,
      amount: Number(d.debit_amount),
      relation: "raised_against" as const,
    })),
    ...(cn ?? []).map((c) => ({
      billPassRegisterId: c.bill_pass_register_id as string,
      id: c.id,
      kind: "credit" as const,
      docNo: c.cn_no,
      date: c.credit_note_date,
      amount: Number(c.refund_amount),
      relation: "raised_against" as const,
    })),
  ];

  const adjRows = adj ?? [];
  const adjDebitIds = Array.from(new Set(adjRows.filter((a) => a.debit_note_id).map((a) => a.debit_note_id as string)));
  const adjCreditIds = Array.from(new Set(adjRows.filter((a) => a.credit_note_id).map((a) => a.credit_note_id as string)));
  const [{ data: adjDebitNotes }, { data: adjCreditNotes }] = await Promise.all([
    adjDebitIds.length
      ? supabase.from("debit_notes").select("id, debit_note_no, debit_note_date").in("id", adjDebitIds)
      : Promise.resolve({ data: [] as { id: string; debit_note_no: string | null; debit_note_date: string }[] }),
    adjCreditIds.length
      ? supabase.from("credit_notes").select("id, cn_no, credit_note_date").in("id", adjCreditIds)
      : Promise.resolve({ data: [] as { id: string; cn_no: string | null; credit_note_date: string }[] }),
  ]);
  const debitById = new Map((adjDebitNotes ?? []).map((d) => [d.id, d]));
  const creditById = new Map((adjCreditNotes ?? []).map((c) => [c.id, c]));

  for (const a of adjRows) {
    if (a.debit_note_id) {
      const d = debitById.get(a.debit_note_id);
      notes.push({
        billPassRegisterId: a.bill_pass_register_id,
        id: a.debit_note_id,
        kind: "debit",
        docNo: d?.debit_note_no ?? null,
        date: d?.debit_note_date ?? null,
        amount: Number(a.amount),
        relation: "adjusted_against",
      });
    } else if (a.credit_note_id) {
      const c = creditById.get(a.credit_note_id);
      notes.push({
        billPassRegisterId: a.bill_pass_register_id,
        id: a.credit_note_id,
        kind: "credit",
        docNo: c?.cn_no ?? null,
        date: c?.credit_note_date ?? null,
        amount: Number(a.amount),
        relation: "adjusted_against",
      });
    }
  }

  return notes;
}

type DebitNoteParams = {
  companyId: string;
  debitNoteDate: string;
  againstInvoiceBillNo: string | null;
  billPassRegisterId: string | null;
  partyId: string;
  orderId: string | null;
  particulars: string | null;
  billNo: string | null;
  billDate: string | null;
  sqFt: number | null;
  qty: number | null;
  rate: number | null;
  // 2026-08-29 — "20 pcs liye 260 ki rate se lekin usne 270 ki rate se
  // lagaya hai" — rate-difference reference fields, see
  // db/2026-08-29-debit-note-rate-difference.sql. Purely informational
  // (not used to derive debit_amount server-side — the form computes and
  // fills debit_amount client-side so it's still one plain required number
  // here, matching every other Debit Note that has no per-unit rate at all).
  poRate: number | null;
  billedRate: number | null;
  debitAmount: number;
  /** 2026-10-29 — signed round-off; total_amount = debit_amount * 1.05 + this. */
  roundOffAmt?: number;
  remark: string | null;
  // 2026-08-27 — "kisi bill me agar credit debit adjust karna pade kisi
  // dusre invocie me to vo bhi hona chahiye": a note's amount can be
  // applied to REDUCE a DIFFERENT invoice's payable than the one it was
  // raised against (billPassRegisterId above) — see
  // bill_pass_register_adjustments / trg_bpr_adjustments_sync() in
  // db/2026-08-27-note-linking-and-adjustments.sql. Optional: a note can
  // be saved with no adjustment at all (just the "raised against" link),
  // and applied later from wherever the target bill is shown.
  adjustTargetBillPassRegisterId: string | null;
  adjustAmount: number | null;
  adjustRemark: string | null;
  /** 2026-10-29 — why the note exists, in plain words (see the form's picker). */
  reason?: string | null;
  /**
   * 2026-10-29 — multi-invoice Debit Note: one note against several of the
   * party's invoices (e.g. 4 POs billed on 4 invoices, all over-billed by the
   * same vendor). Each line carries the invoice's bill_pass_register row and
   * the amount being debited on it. When present the note's debit_amount is
   * the SUM of these lines (never a hand-typed total) and each line is posted
   * as a bill_pass_register_adjustments row, so every listed invoice's payable
   * drops by exactly its own amount.
   */
  billLines?: { billId: string; invoiceNo: string; amount: number }[];
};

async function saveDebitNoteCore(
  employee: AuthedEmployee,
  supabase: ServiceClient,
  p: DebitNoteParams
): Promise<{ error: string | null; id: string | null; docNo: string | null }> {
  if (!p.companyId) return { error: "Select a company.", id: null, docNo: null };
  if (!employee.companyIds.includes(p.companyId)) return { error: "You do not have access to this company.", id: null, docNo: null };
  if (!p.debitNoteDate) return { error: "Debit Note Date is required.", id: null, docNo: null };
  // 2026-09-17 — FY-window validation on every document date.
  const dnDateError = validateDateFields([
    { value: p.debitNoteDate, label: "Debit note date" },
    { value: p.billDate, label: "Bill date" },
  ]);
  if (dnDateError) return { error: dnDateError, id: null, docNo: null };
  if (!p.partyId) return { error: "Select a party.", id: null, docNo: null };
  // 2026-11-14 — a blank adjustment amount now means "the whole note", so it
  // defaults to the GST-inclusive total (see resolveDebitNoteAdjustmentAmount).
  // Only a negative figure is invalid.
  if (p.adjustTargetBillPassRegisterId && p.adjustAmount != null && p.adjustAmount < 0) {
    return { error: "The adjustment amount cannot be negative.", id: null, docNo: null };
  }

  // 2026-10-29 — multi-invoice support. Validated against the REAL ledger rows
  // (company + party must match) so a note can never be pointed at another
  // party's or another company's invoice. Any line without a positive amount
  // is ignored rather than silently adjusted by zero.
  const lines = (p.billLines ?? [])
    .filter((l) => l && typeof l.billId === "string" && l.billId.length > 0)
    .map((l) => ({ ...l, amount: Math.round((Number(l.amount) || 0) * 100) / 100 }))
    .filter((l) => l.amount > 0)
    .slice(0, 40);
  let againstNo = p.againstInvoiceBillNo;
  let primaryBillId = p.billPassRegisterId;
  let debitAmount = p.debitAmount;
  let lineInvoiceNo = new Map<string, string>();
  if (lines.length > 0) {
    const ids = Array.from(new Set(lines.map((l) => l.billId)));
    const { data: bills } = await supabase
      .from("bill_pass_register")
      .select("id, company_id, party_id, vendor_invoice_no, invoice_no")
      .in("id", ids);
    if (!bills || bills.length !== ids.length) {
      return { error: "One of the selected invoices no longer exists — refresh and pick again.", id: null, docNo: null };
    }
    for (const b of bills) {
      if (b.company_id !== p.companyId || b.party_id !== p.partyId) {
        return { error: "All invoices on one Debit Note must belong to the selected company and party.", id: null, docNo: null };
      }
    }
    lineInvoiceNo = new Map(bills.map((b) => [b.id, b.vendor_invoice_no ?? b.invoice_no ?? b.id]));
    debitAmount = Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
    againstNo = lines.map((l) => lineInvoiceNo.get(l.billId) ?? l.invoiceNo).join(", ");
    primaryBillId = lines[0].billId;
  }

  // "debit note kyu banaya ja raha hai" — the reason leads the Particulars so
  // it is the first thing anyone reads on the note and its printed sheet.
  const particulars = p.reason
    ? p.particulars && p.particulars.trim() && p.particulars.trim() !== p.reason.trim()
      ? `${p.reason.trim()} — ${p.particulars.trim()}`
      : p.reason.trim()
    : p.particulars;

  // 2026-10-29 — round_off_amt is a NEW column (db/2026-10-29-round-off-
  // all-documents.sql). Same rule as every optional column in this app: if
  // that file has not been run yet, the document must still save — the
  // round-off is simply dropped, never the whole entry.
  const payload = {
      company_id: p.companyId,
      debit_note_date: p.debitNoteDate,
      against_invoice_bill_no: againstNo,
      bill_pass_register_id: primaryBillId,
      party_id: p.partyId,
      order_id: p.orderId,
      particulars,
      bill_no: p.billNo,
      bill_date: p.billDate,
      sq_ft: p.sqFt,
      qty: p.qty,
      rate: p.rate,
      po_rate: p.poRate,
      billed_rate: p.billedRate,
      debit_amount: debitAmount,
      round_off_amt: p.roundOffAmt ?? 0,
      remark: p.remark,
  };
  const { data, error } = await tolerateMissingColumn(payload, "round_off_amt", (row) =>
    supabase.from("debit_notes").insert(row).select("id, debit_note_no, total_amount").single()
  );

  if (error || !data) return { error: `Failed to save Debit Note: ${error?.message ?? "unknown error"}`, id: null, docNo: null };

  // 2026-11-14 — what the note is actually WORTH, read back from the DB's
  // generated total_amount (base × 1.05 + round_off). Every adjustment below
  // must net to exactly this, or the vendor's bill is credited only the
  // pre-GST base and the GST stays payable forever (reported as
  // "debit note 4140 + 5% = 4347, but payment adjust shows 4140").
  const noteTotal = money2(
    Number((data as { total_amount?: number | string }).total_amount ?? debitNoteTotal(debitAmount, p.roundOffAmt ?? 0))
  );

  // Multi-invoice note: one adjustment row per listed invoice (the table is
  // built for exactly this — "one note can split across several target
  // bills", see db/2026-08-27-note-linking-and-adjustments.sql).
  if (lines.length > 0) {
    // Each invoice line was typed as a pre-GST amount; scale every line by the
    // note's own 5% GST and allocate the rounding + round-off so the rows sum
    // to EXACTLY noteTotal (same rule as the multi-AWB credit-note fix).
    const grossLines = allocateTotal(
      lines.map((l) => money2(l.amount * 1.05)),
      noteTotal
    );
    const adjRows = lines.map((l, idx) => ({
      bill_pass_register_id: l.billId,
      debit_note_id: data.id,
      amount: grossLines[idx],
      remark: `Debit Note ${data.debit_note_no ?? ""} against ${lineInvoiceNo.get(l.billId) ?? l.invoiceNo}`,
      created_by_employee_id: employee.id,
    }));
    const { error: adjError } = await supabase.from("bill_pass_register_adjustments").insert(adjRows);
    if (adjError) {
      return {
        error: null,
        id: data.id,
        docNo: `${data.debit_note_no ?? ""} (saved, but the invoice adjustments failed: ${adjError.message} — apply them manually)`,
      };
    }
    return { error: null, id: data.id, docNo: data.debit_note_no ?? "" };
  }

  if (p.adjustTargetBillPassRegisterId) {
    // A figure equal to the pre-GST Debit Amount shown on the form (the
    // reported 4140 case) is grossed up to noteTotal; any other figure is the
    // GST-inclusive adjustment the user deliberately entered.
    const adjustValue = resolveDebitNoteAdjustmentAmount({
      requested: p.adjustAmount,
      debitAmount,
      noteTotal,
    });
    const { error: adjError } = adjustValue > 0
      ? await supabase.from("bill_pass_register_adjustments").insert({
          bill_pass_register_id: p.adjustTargetBillPassRegisterId,
          debit_note_id: data.id,
          amount: adjustValue,
          remark: p.adjustRemark,
          created_by_employee_id: employee.id,
        })
      : { error: null };
    if (adjError) {
      // Debit Note itself is saved and valid — surface the adjustment
      // failure distinctly rather than losing the note behind a generic
      // error (same "don't roll back what already succeeded" approach as
      // savePurchaseBillCore's own Finance-mirror-insert failure handling).
      return {
        error: null,
        id: data.id,
        docNo: `${data.debit_note_no ?? ""} (saved, but the invoice adjustment failed: ${adjError.message} — apply it manually)`,
      };
    }
  }

  return { error: null, id: data.id, docNo: data.debit_note_no ?? "" };
}

export async function saveDebitNote(_prev: DocFormState, formData: FormData): Promise<DocFormState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const result = await saveDebitNoteCore(employee, supabase, {
    companyId: str(formData, "company_id"),
    debitNoteDate: str(formData, "debit_note_date"),
    againstInvoiceBillNo: strOrNull(formData, "against_invoice_bill_no"),
    billPassRegisterId: strOrNull(formData, "bill_pass_register_id"),
    partyId: str(formData, "party_id"),
    orderId: strOrNull(formData, "order_id"),
    particulars: strOrNull(formData, "particulars"),
    billNo: strOrNull(formData, "bill_no"),
    billDate: strOrNull(formData, "bill_date"),
    sqFt: numOrNull(formData, "sq_ft"),
    qty: numOrNull(formData, "qty"),
    rate: numOrNull(formData, "rate"),
    poRate: numOrNull(formData, "po_rate"),
    billedRate: numOrNull(formData, "billed_rate"),
    debitAmount: numOrZero(formData, "debit_amount"),
    roundOffAmt: numOrZero(formData, "round_off_amt"),
    remark: strOrNull(formData, "remark"),
    adjustTargetBillPassRegisterId: strOrNull(formData, "adjust_target_bill_pass_register_id"),
    adjustAmount: numOrNull(formData, "adjust_amount"),
    adjustRemark: strOrNull(formData, "adjust_remark"),
    reason: strOrNull(formData, "reason"),
    billLines: (() => {
      try {
        const parsed = JSON.parse(str(formData, "bill_lines") || "[]") as unknown;
        return Array.isArray(parsed)
          ? parsed
              .map((v) => (v ?? {}) as { billId?: unknown; invoiceNo?: unknown; amount?: unknown })
              .map((v) => ({ billId: String(v.billId ?? ""), invoiceNo: String(v.invoiceNo ?? ""), amount: Number(v.amount ?? 0) }))
          : [];
      } catch {
        return [];
      }
    })(),
  });

  // 2026-12-05e — Log Employee Work Report for credit note activity
  await logCreditNote(employee.id, employee.name, strOrNull(formData, "order_id") ?? "", strOrNull(formData, "credit_note_date") ?? "");
  // 2026-12-05e — Log Employee Work Report for debit note activity
  await logDebitNote(employee.id, employee.name, strOrNull(formData, "order_id") ?? "", strOrNull(formData, "debit_note_date") ?? "");

  if (result.error) return initialFail(result.error);
  revalidatePath("/dashboard/documents");
  revalidatePath("/dashboard/bill-payment");
  revalidatePath("/dashboard/approvals/l1");
  revalidatePath("/dashboard/approvals/l2");
  return { error: null, success: { id: result.id!, docNo: result.docNo ?? "" } };
}

type WashingEntryParams = {
  formData: FormData;
  companyId: string;
  partyId: string;
  chalanDate: string;
  orderId: string | null;
  itemSize: string | null;
  pcs: number | null;
  sqMtrFt: number | null;
  rate: number | null;
  debitCharges: number | null;
  storeId: string | null;
  /** 2026-10-24b — round-figure adjustment; payable = amount + this. */
  roundOffAmt?: number;
};

async function saveWashingEntryCore(
  employee: AuthedEmployee,
  supabase: ServiceClient,
  p: WashingEntryParams
): Promise<{ error: string | null; id: string | null; docNo: string | null }> {
  if (!p.companyId) return { error: "Select a company.", id: null, docNo: null };
  if (!employee.companyIds.includes(p.companyId)) return { error: "You do not have access to this company.", id: null, docNo: null };
  if (!p.partyId) return { error: "Select a party.", id: null, docNo: null };
  if (!p.chalanDate) return { error: "Chalan Date is required.", id: null, docNo: null };
  // 2026-09-17 — FY-window validation (washing chalan gets an FY-keyed doc no).
  const weDateError = validateDateFields([{ value: p.chalanDate, label: "Chalan date" }]);
  if (weDateError) return { error: weDateError, id: null, docNo: null };

  const measurement = washingMeasurementColumns(p.formData, p.pcs, p.rate);
  if (measurement.error) return { error: measurement.error, id: null, docNo: null };
  const effectiveQty = measurement.qty ?? p.sqMtrFt;
  const effectiveRate = measurement.unitRate ?? p.rate;

  const { data, error } = await supabase
    .from("washing_entries")
    .insert({
      company_id: p.companyId,
      party_id: p.partyId,
      chalan_date: p.chalanDate,
      order_id: p.orderId,
      item_size: p.itemSize,
      pcs: p.pcs,
      sq_mtr_ft: effectiveQty,
      rate: effectiveRate,
      debit_charges: p.debitCharges,
      store_id: p.storeId,
      round_off_amt: p.roundOffAmt ?? 0,
      ...measurement.columns,
    })
    .select("id, chalan_no")
    .single();

  if (error || !data) return { error: `Failed to save Washing Entry: ${error?.message ?? "unknown error"}`, id: null, docNo: null };
  return { error: null, id: data.id, docNo: data.chalan_no ?? "" };
}

export async function saveWashingEntry(_prev: DocFormState, formData: FormData): Promise<DocFormState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const result = await saveWashingEntryCore(employee, supabase, {
    formData,
    companyId: str(formData, "company_id"),
    partyId: str(formData, "party_id"),
    chalanDate: str(formData, "chalan_date"),
    orderId: strOrNull(formData, "order_id"),
    itemSize: strOrNull(formData, "item_size"),
    pcs: numOrNull(formData, "pcs"),
    sqMtrFt: numOrNull(formData, "sq_mtr_ft"),
    rate: numOrNull(formData, "rate"),
    debitCharges: numOrNull(formData, "debit_charges"),
    storeId: strOrNull(formData, "store_id"),
    roundOffAmt: numOrZero(formData, "round_off_amt"),
  });

  if (result.error) return initialFail(result.error);
  revalidatePath("/dashboard/documents");
  return { error: null, success: { id: result.id!, docNo: result.docNo ?? "" } };
}

export async function saveInternalInvoice(_prev: DocFormState, formData: FormData): Promise<DocFormState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const fromCompanyId = str(formData, "from_company_id");
  const toCompanyId = str(formData, "to_company_id");
  const invoiceDate = str(formData, "invoice_date");
  const description = str(formData, "description");
  const qty = numOrNull(formData, "qty");
  const rate = numOrNull(formData, "rate");

  if (!fromCompanyId || !toCompanyId) return initialFail("Select both the From and To companies.");
  if (fromCompanyId === toCompanyId) return initialFail("The From and To companies must be different.");
  if (!employee.companyIds.includes(fromCompanyId)) return initialFail("You do not have access to the From company.");
  if (!invoiceDate) return initialFail("Invoice Date is required.");
  // 2026-09-17 — FY-window validation (internal invoice numbers are FY-keyed).
  const iiDateError = validateDateFields([{ value: invoiceDate, label: "Invoice date" }]);
  if (iiDateError) return initialFail(iiDateError);
  if (!description) return initialFail("Description is required.");
  if (!qty || !rate) return initialFail("Qty and Rate are required.");

  // 2026-10-29 — round_off_amt is a NEW column (db/2026-10-29-round-off-
  // all-documents.sql). Same rule as every optional column in this app: if
  // that file has not been run yet, the document must still save — the
  // round-off is simply dropped, never the whole entry.
  const payload = {
      from_company_id: fromCompanyId,
      to_company_id: toCompanyId,
      invoice_date: invoiceDate,
      description,
      qty,
      rate,
      round_off_amt: numOrZero(formData, "round_off_amt"),
      prepared_by_employee_id: employee.id,
      remark: strOrNull(formData, "remark"),
  };
  const { data, error } = await tolerateMissingColumn(payload, "round_off_amt", (row) =>
    supabase.from("internal_invoices").insert(row as never).select("id, invoice_no").single()
  );

  if (error || !data) return initialFail(`Failed to save Internal Invoice: ${error?.message ?? "unknown error"}`);
  revalidatePath("/dashboard/documents");
  return { error: null, success: { id: data.id, docNo: data.invoice_no ?? "" } };
}

// 2026-08-07: "edit modify delet sabhi section me rahega" — extending the
// same edit/modify/delete pattern built for Orders to the 4 Document Entry
// types. Unlike Orders, none of these tables have a status/soft-delete
// concept, so the rule here is simpler: delete is a straightforward hard
// delete UNLESS another table still points at this row (bill_pass_register
// / refunds -> credit_notes, credit_notes -> debit_notes — see
// db/schema.sql sections 9/11/13), in which case it's blocked with a
// message telling the user to unlink it there first, exactly like Postgres
// itself would refuse the delete via the FK — just with a readable message
// instead of a raw constraint error. Doc numbers (cn_no/debit_note_no/
// chalan_no/invoice_no) and the order_id link are never editable, same
// reasoning as ref_no on Orders: they're assigned once and other rows
// (and the order <-> document chain this whole module exists to show)
// key off them.
export type DocEditState = { error: string | null; success: boolean };
// 2026-11-01 — `notice` carries a non-blocking message ("ho gaya, par dhyan
// rakho ye") so a caller can report why something was ALLOWED instead of
// pretending nothing was there.
export type SimpleResult = { error: string | null; success: boolean; notice?: string | null };

export async function updateCreditNote(_prev: DocEditState, formData: FormData): Promise<DocEditState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const id = str(formData, "id");
  if (!id) return { error: "Missing Credit Note.", success: false };
  const { data: existing } = await supabase.from("credit_notes").select("id, company_id").eq("id", id).single();
  if (!existing || !employee.companyIds.includes(existing.company_id)) {
    return { error: "Credit Note not found or you don't have access to this company.", success: false };
  }
  const creditNoteDate = str(formData, "credit_note_date");
  if (!creditNoteDate) return { error: "Credit Note Date is required.", success: false };

  const payload = {
      store_id: strOrNull(formData, "store_id"),
      credit_note_date: creditNoteDate,
      item_id: strOrNull(formData, "item_id"),
      buyer_name: strOrNull(formData, "buyer_name"),
      refund_date: strOrNull(formData, "refund_date"),
      item_name: strOrNull(formData, "item_name"),
      item_price: numOrNull(formData, "item_price"),
      invoice_no: strOrNull(formData, "invoice_no"),
      invoice_value_usd: numOrNull(formData, "invoice_value_usd"),
      invoice_value_inr: numOrNull(formData, "invoice_value_inr"),
      // Same rounded-net rule as the create path above — the form submits the
      // pre-round-off amount, the stored refund_amount includes the round-off.
      refund_amount: round2(numOrZero(formData, "refund_amount") + numOrZero(formData, "round_off_amt")),
      round_off_amt: numOrZero(formData, "round_off_amt"),
      refund_amt_usd: numOrNull(formData, "refund_amt_usd"),
      refund_amt_inr: numOrNull(formData, "refund_amt_inr"),
      credit_note_status: strOrNull(formData, "credit_note_status"),
      refund_type: strOrNull(formData, "refund_type") as never,
      remark: strOrNull(formData, "remark"),
      // 2026-08-29 — Rate Difference Calculator fields, edit-side (see
      // CreditNoteParams above): shown on the edit form as suggestion-only
      // for vendor-side notes, same convention as Debit Note's edit form —
      // never silently overwrites an already-typed Refund Amount.
      qty: numOrNull(formData, "qty"),
      po_rate: numOrNull(formData, "po_rate"),
      billed_rate: numOrNull(formData, "billed_rate"),
  };
  const { error } = await tolerateMissingColumn(payload, "round_off_amt", (row) =>
    supabase.from("credit_notes").update(row).eq("id", id)
  );

  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

export async function deleteCreditNote(id: string): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { data: existing } = await supabase.from("credit_notes").select("id, company_id").eq("id", id).single();
  if (!existing || !employee.companyIds.includes(existing.company_id)) {
    return { error: "Credit Note not found or you don't have access to this company.", success: false };
  }

  const [billPass, refund] = await Promise.all([
    supabase.from("bill_pass_register").select("id").eq("credit_note_id", id).limit(1).maybeSingle(),
    supabase.from("refunds").select("id").eq("credit_note_id", id).limit(1).maybeSingle(),
  ]);
  if (billPass.data || refund.data) {
    return { error: "This Credit Note is linked to a Bill Pass Register or Refund entry — remove that link first.", success: false };
  }

  const { error } = await supabase.from("credit_notes").delete().eq("id", id);
  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

export async function updateDebitNote(_prev: DocEditState, formData: FormData): Promise<DocEditState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const id = str(formData, "id");
  if (!id) return { error: "Missing Debit Note.", success: false };
  const { data: existing } = await supabase
    .from("debit_notes")
    .select("id, company_id, debit_amount, round_off_amt, total_amount")
    .eq("id", id)
    .single();
  if (!existing || !employee.companyIds.includes(existing.company_id)) {
    return { error: "Debit Note not found or you don't have access to this company.", success: false };
  }
  const debitNoteDate = str(formData, "debit_note_date");
  const partyId = str(formData, "party_id");
  if (!debitNoteDate) return { error: "Debit Note Date is required.", success: false };
  if (!partyId) return { error: "Select a party.", success: false };

  const payload = {
      debit_note_date: debitNoteDate,
      against_invoice_bill_no: strOrNull(formData, "against_invoice_bill_no"),
      party_id: partyId,
      particulars: strOrNull(formData, "particulars"),
      bill_no: strOrNull(formData, "bill_no"),
      bill_date: strOrNull(formData, "bill_date"),
      sq_ft: numOrNull(formData, "sq_ft"),
      qty: numOrNull(formData, "qty"),
      rate: numOrNull(formData, "rate"),
      po_rate: numOrNull(formData, "po_rate"),
      billed_rate: numOrNull(formData, "billed_rate"),
      debit_amount: numOrZero(formData, "debit_amount"),
      round_off_amt: numOrZero(formData, "round_off_amt"),
      remark: strOrNull(formData, "remark"),
  };
  const { error } = await tolerateMissingColumn(payload, "round_off_amt", (row) =>
    supabase.from("debit_notes").update(row).eq("id", id)
  );

  if (error) return { error: error.message, success: false };

  // 2026-11-14 — keep the bill adjustment in step with the edited note.
  //
  // The adjustment rows are what reduce the vendor's payable (adj_amt is the
  // trigger-maintained SUM of this table). Editing the note used to leave them
  // at the OLD figure — which is how a 4,347 note ended up crediting only
  // 4,140. Only rows that were mirroring this note's value are rescaled; a
  // deliberately partial adjustment is left exactly as the user set it.
  const { data: updated } = await supabase.from("debit_notes").select("total_amount").eq("id", id).single();
  const newTotal = money2(Number(updated?.total_amount ?? 0));
  const { data: adjustments } = await supabase
    .from("bill_pass_register_adjustments")
    .select("id, amount")
    .eq("debit_note_id", id)
    .order("created_at", { ascending: true });

  if (newTotal > 0 && adjustments && adjustments.length > 0) {
    const oldTotal = money2(
      Number(
        existing.total_amount ??
          Number(existing.debit_amount) * 1.05 + Number(existing.round_off_amt ?? 0)
      )
    );
    const adjustmentTotal = money2(adjustments.reduce((sum, a) => sum + Number(a.amount), 0));
    const mirrorsNote =
      Math.abs(adjustmentTotal - oldTotal) < 0.01 ||
      Math.abs(adjustmentTotal - Number(existing.debit_amount)) < 0.01;

    if (mirrorsNote && Math.abs(adjustmentTotal - newTotal) >= 0.01) {
      const shares = allocateTotal(
        adjustments.map((a) => Number(a.amount)),
        newTotal
      );
      for (let i = 0; i < adjustments.length; i++) {
        await supabase
          .from("bill_pass_register_adjustments")
          .update({ amount: shares[i] })
          .eq("id", adjustments[i].id);
      }
    }
  }

  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

export async function deleteDebitNote(id: string): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { data: existing } = await supabase.from("debit_notes").select("id, company_id").eq("id", id).single();
  if (!existing || !employee.companyIds.includes(existing.company_id)) {
    return { error: "Debit Note not found or you don't have access to this company.", success: false };
  }

  const { data: linkedCreditNote } = await supabase
    .from("credit_notes")
    .select("id")
    .eq("debit_note_id", id)
    .limit(1)
    .maybeSingle();
  if (linkedCreditNote) {
    return { error: "This Debit Note is linked to a Credit Note — unlink it there first.", success: false };
  }

  const { error } = await supabase.from("debit_notes").delete().eq("id", id);
  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

export async function updateWashingEntry(_prev: DocEditState, formData: FormData): Promise<DocEditState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const id = str(formData, "id");
  if (!id) return { error: "Missing Washing Entry.", success: false };
  const { data: existing } = await supabase.from("washing_entries").select("id, company_id").eq("id", id).single();
  if (!existing || !employee.companyIds.includes(existing.company_id)) {
    return { error: "Washing Entry not found or you don't have access to this company.", success: false };
  }
  const partyId = str(formData, "party_id");
  const chalanDate = str(formData, "chalan_date");
  if (!partyId) return { error: "Select a party.", success: false };
  if (!chalanDate) return { error: "Chalan Date is required.", success: false };

  const pcs = numOrNull(formData, "pcs");
  const rate = numOrNull(formData, "rate");
  const measurement = washingMeasurementColumns(formData, pcs, rate);
  if (measurement.error) return { error: measurement.error, success: false };

  const { error } = await supabase
    .from("washing_entries")
    .update({
      party_id: partyId,
      chalan_date: chalanDate,
      item_size: strOrNull(formData, "item_size"),
      pcs,
      sq_mtr_ft: measurement.qty ?? numOrNull(formData, "sq_mtr_ft"),
      rate: measurement.unitRate ?? rate,
      debit_charges: numOrNull(formData, "debit_charges"),
      store_id: strOrNull(formData, "store_id"),
      round_off_amt: numOrZero(formData, "round_off_amt"),
      ...measurement.columns,
    })
    .eq("id", id);

  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

export async function deleteWashingEntry(id: string): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { data: existing } = await supabase.from("washing_entries").select("id, company_id").eq("id", id).single();
  if (!existing || !employee.companyIds.includes(existing.company_id)) {
    return { error: "Washing Entry not found or you don't have access to this company.", success: false };
  }

  const { error } = await supabase.from("washing_entries").delete().eq("id", id);
  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

export async function updateInternalInvoice(_prev: DocEditState, formData: FormData): Promise<DocEditState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const id = str(formData, "id");
  if (!id) return { error: "Missing Internal Invoice.", success: false };
  const { data: existing } = await supabase.from("internal_invoices").select("id, company_id").eq("id", id).single();
  if (!existing || !employee.companyIds.includes(existing.company_id)) {
    return { error: "Internal Invoice not found or you don't have access to this company.", success: false };
  }
  const invoiceDate = str(formData, "invoice_date");
  const description = str(formData, "description");
  const qty = numOrNull(formData, "qty");
  const rate = numOrNull(formData, "rate");
  if (!invoiceDate) return { error: "Invoice Date is required.", success: false };
  if (!description) return { error: "Description is required.", success: false };
  if (!qty || !rate) return { error: "Qty and Rate are required.", success: false };

  const payload = {
      invoice_date: invoiceDate,
      description,
      qty,
      rate,
      round_off_amt: numOrZero(formData, "round_off_amt"),
      remark: strOrNull(formData, "remark"),
  };
  const { error } = await tolerateMissingColumn(payload, "round_off_amt", (row) =>
    supabase.from("internal_invoices").update(row as never).eq("id", id)
  );

  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

export async function deleteInternalInvoice(id: string): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { data: existing } = await supabase.from("internal_invoices").select("id, company_id").eq("id", id).single();
  if (!existing || !employee.companyIds.includes(existing.company_id)) {
    return { error: "Internal Invoice not found or you don't have access to this company.", success: false };
  }

  const { error } = await supabase.from("internal_invoices").delete().eq("id", id);
  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

// =============================================================================
// PURCHASE BILL — vendor raw-material purchase log. A party (vendor) is
// always required. 2026-08-08: "YE LINK HONA CHAHIYE... SABHI CHEJE LINK
// RAHEGI" made the order link REQUIRED — every purchase tied to the
// PO/RF/RG it was bought for, so "which party this order's item came from"
// is answerable from the order side (see the reverse lookup on the Orders
// hub). 2026-08-17: "KACHA MAAL... GENERAL STOCK KE LIYE — KOI FIXED PO
// NAHI" — raw-material vendor purchases (e.g. Aaradhya Fabrics) are bought
// as general stock, not for one specific order, so the order link is back
// to OPTIONAL — but purchase_bills has no company_id of its own; it was
// always derived from order_id -> orders.company_id. An orderless bill has
// no order to derive it from, so company_id is now a real column on
// purchase_bills: set from the linked order when there is one (unchanged
// behavior), or from the employee's currently-selected company
// (employee.currentCompanyId) when there isn't. See
// db/2026-08-17-purchase-bills-optional-order-company-id.sql.
// =============================================================================

// Narrowers — form fields arrive as free strings; the CHECK unions on
// purchase_bills.qty_unit / gst_type (see db/schema.sql) are enforced by the
// generated insert/update types, so coerce here (unknown -> documented default
// for units; invalid gst_type -> null = "no GST split recorded").
type PurchaseQtyUnitValue = "FT" | "MTR" | "INCH" | "YARD" | "CM" | "MM" | "PCS";

function qtyUnitUnion(v: string): PurchaseQtyUnitValue {
  return (["FT", "MTR", "INCH", "YARD", "CM", "MM", "PCS"] as const).includes(v as never)
    ? (v as PurchaseQtyUnitValue)
    : "FT";
}

/**
 * 2026-11-05 — reads the optional measurement block the purchase forms post.
 * Returns null when the form was filled the old way (area typed directly), so
 * every existing path keeps its exact behaviour. A partial entry (only one of
 * length/width) is returned as-is with 0 for the missing side — the engine
 * then rejects it, which is exactly what the user should see.
 */
function measurementFromForm(formData: FormData): PurchaseBillParams["measurement"] {
  const lengthRaw = strOrNull(formData, "length_value");
  const widthRaw = strOrNull(formData, "width_value");
  if (lengthRaw == null && widthRaw == null) return null;

  const lengthUnitRaw = str(formData, "length_unit") || "FT";
  const widthUnitRaw = str(formData, "width_unit") || lengthUnitRaw;
  const areaUnitRaw = str(formData, "area_display_unit") || "SQ_FT";
  const rateUnitRaw = str(formData, "rate_input_unit") || areaUnitRaw;
  const precisionRaw = Number(str(formData, "measurement_precision") || "2");
  const roundingRaw = str(formData, "measurement_rounding") || "HALF_UP";
  if (!isRoundingMode(roundingRaw)) return null;
  const rateRaw = strOrNull(formData, "rate_input_value");

  return {
    length: Number(lengthRaw ?? 0),
    lengthUnit: isLengthUnit(lengthUnitRaw) ? lengthUnitRaw : "FT",
    width: Number(widthRaw ?? 0),
    widthUnit: isLengthUnit(widthUnitRaw) ? widthUnitRaw : "FT",
    areaUnit: isAreaUnit(areaUnitRaw) ? areaUnitRaw : "SQ_FT",
    rateUnit: isAreaUnit(rateUnitRaw) ? rateUnitRaw : "SQ_FT",
    rate: rateRaw != null ? Number(rateRaw) : Number(str(formData, "unit_rate") || 0),
    precision: Number.isFinite(precisionRaw) ? Math.min(6, Math.max(0, precisionRaw)) : 2,
    rounding: roundingRaw as RoundingMode,
  };
}
function gstTypeUnion(v: string | null): "CGST_SGST" | "IGST" | null {
  return v === "CGST_SGST" || v === "IGST" ? v : null;
}

type PurchaseBillParams = {
  vendorPartyId: string;
  vendorInvoiceNo: string;
  vendorInvoiceDate: string | null;
  qty: number;
  sqFeet: number;
  // purchase_bills.qty_unit CHECK union — see schema.sql
  qtyUnit: PurchaseQtyUnitValue;
  workDescription: string | null;
  unitRate: number;
  orderId: string | null;
  gstRatePct: number | null;
  // purchase_bills.gst_type CHECK union — see schema.sql
  gstType: "CGST_SGST" | "IGST" | null;
  // 2026-08-17: manual round-off so the system total can match a vendor
  // invoice that itself rounds by a few paise (e.g. AF/145: -0.30). See
  // db/2026-08-17-purchase-bills-round-off.sql. Defaults to 0 (no-op) for
  // any caller that doesn't pass one — e.g. the multi-PO form, where one
  // shared invoice becomes several rows and a single round-off figure
  // can't be unambiguously split across them.
  roundOffAmt: number;
  // 2026-10-24b — printing job-work bill vs a normal purchase bill (same
  // table, same maths; see
  // db/2026-10-24b-round-figure-printing-bill-and-size-mode.sql).
  billKind?: "purchase" | "printing";
  // 2026-10-24b — 'area' (default) normalises sq_feet to Sq Ft on the sheet;
  // 'as_billed' is a linear length billed in MTR/CM and is never squared.
  sizeMode?: "area" | "as_billed";
  // 2026-11-05 — universal measurement engine. When present, the area/unit/
  // rate below are IGNORED and recalculated here from the raw dimensions, so
  // the browser can never post a wrong area for the dimensions it showed.
  measurement?: {
    length: number;
    lengthUnit: LengthUnit;
    width: number;
    widthUnit: LengthUnit;
    areaUnit: AreaUnit;
    rateUnit: AreaUnit;
    rate: number;
    precision: number;
    rounding: RoundingMode;
  } | null;
};

/**
 * 2026-11-05 — authoritative measurement calculation for one purchase-bill
 * line. Returns the exact column values; a bad dimension/unit stops the save
 * instead of silently writing a guessed area.
 */
type PurchaseMeasurementColumnsResult =
  | {
      error: string;
    }
  | {
      error: null;
      sqFeet: number;
      qtyUnit: PurchaseQtyUnitValue;
      unitRate: number;
      columns: {
        length_value: number;
        length_unit: LengthUnit;
        width_value: number;
        width_unit: LengthUnit;
        area_value: number;
        area_display_unit: AreaUnit;
        rate_input_value: number;
        rate_input_unit: AreaUnit;
        measurement_precision: number;
        measurement_rounding: RoundingMode;
      };
    };

/**
 * 2026-11-06 — Washing Entry bridge. Dimensions are optional (legacy manual
 * Sq. Mtr/Ft entry stays exactly as it was); when present, the server derives
 * the billable TOTAL area and the rate in the selected display unit, and
 * stores the original dimensions alongside them.
 */
function washingMeasurementColumns(
  formData: FormData,
  pcs: number | null,
  rate: number | null
):
  | {
      error: string | null;
      columns: Partial<{
        length_value: number;
        length_unit: LengthUnit;
        width_value: number;
        width_unit: LengthUnit;
        area_value: number;
        area_display_unit: AreaUnit;
        rate_input_value: number;
        rate_unit: AreaUnit;
        measurement_precision: number;
        measurement_rounding: string;
      }>;
      qty: number | null;
      unitRate: number | null;
    }
  | { error: string; columns?: never; qty?: never; unitRate?: never } {
  const rawLength = numOrNull(formData, "length_value");
  const rawWidth = numOrNull(formData, "width_value");
  if (rawLength == null && rawWidth == null) return { error: null, columns: {}, qty: null, unitRate: null };
  if (rawLength == null || rawWidth == null) return { error: "Enter BOTH Length and Width (or clear both)." };

  const lengthUnit = str(formData, "length_unit") || "FT";
  const widthUnit = str(formData, "width_unit") || lengthUnit;
  const areaUnit = str(formData, "area_unit") || "SQ_FT";
  const rateUnit = str(formData, "rate_unit") || areaUnit;
  const precision = Math.max(0, Math.min(6, numOrNull(formData, "measurement_precision") ?? 2));
  const roundingRaw = str(formData, "measurement_rounding") || "HALF_UP";
  const rounding: RoundingMode = isRoundingMode(roundingRaw) ? roundingRaw : "HALF_UP";
  if (!isLengthUnit(lengthUnit) || !isLengthUnit(widthUnit)) return { error: "Unknown length unit." };
  if (!isAreaUnit(areaUnit) || !isAreaUnit(rateUnit)) return { error: "Unknown area/rate unit." };
  if (!pcs || pcs <= 0) return { error: "Pcs must be greater than zero when dimensions are entered." };
  if (rate == null) return { error: "Rate is required when dimensions are entered." };

  const calc = computePurchaseArea({
    length: rawLength,
    lengthUnit,
    width: rawWidth,
    widthUnit,
    qty: pcs,
    outputUnit: areaUnit,
    precision,
    rate,
    rateUnit,
    rounding,
  });
  if (!calc.ok) return { error: calc.error };

  return {
    error: null,
    qty: roundTo(calc.result.totalArea, 6, rounding),
    unitRate: calc.result.unitRate,
    columns: {
      length_value: rawLength,
      length_unit: lengthUnit,
      width_value: rawWidth,
      width_unit: widthUnit,
      area_value: roundTo(calc.result.area, 6, rounding),
      area_display_unit: areaUnit,
      rate_input_value: rate,
      rate_unit: rateUnit,
      measurement_precision: precision,
      measurement_rounding: rounding,
    },
  };
}

function purchaseMeasurementColumns(
  m: NonNullable<PurchaseBillParams["measurement"]>,
  qty: number
): PurchaseMeasurementColumnsResult {
  const rounding: RoundingMode = isRoundingMode(m.rounding) ? m.rounding : "HALF_UP";
  const calc = computePurchaseArea({
    length: m.length,
    lengthUnit: m.lengthUnit,
    width: m.width,
    widthUnit: m.widthUnit,
    qty,
    outputUnit: m.areaUnit,
    precision: m.precision,
    rate: m.rate,
    rateUnit: m.rateUnit,
    rounding,
  });
  if (!calc.ok) return { error: calc.error };
  const r = calc.result;
  return {
    error: null,
    // sq_feet is the legacy 2dp column the old formula still reads; area_value
    // carries the precise engine result and the generated totals prefer it.
    sqFeet: roundTo(r.area, 2, rounding),
    qtyUnit: r.qtyUnit,
    unitRate: r.unitRate,
    columns: {
      length_value: m.length,
      length_unit: m.lengthUnit,
      width_value: m.width,
      width_unit: m.widthUnit,
      // Per-piece area: total_sq_feet/total_amount multiply this by qty, so
      // qty × area_value = Length × Width × Qty with no double count.
      area_value: roundTo(r.area, 6, rounding),
      area_display_unit: r.areaUnit,
      rate_input_value: r.rateInput,
      rate_input_unit: r.rateInputUnit,
      measurement_precision: m.precision,
      measurement_rounding: rounding,
    },
  };
}

/**
 * 2026-09-13 — "KISI INVIOCE KI DO BAAR ENTRY NAHI AAYEGI DUPLICATE
 * RESTICATION JARURI HAI": the app-level duplicate guard that pairs with
 * the DB's uq_bill_pass_manual_no_duplicates partial unique index (which
 * only covers source IS NULL rows). These sends ALWAYS insert with a
 * source (freight_bill/duty_tax_bill), so the index never fires for them —
 * but re-sending the SAME vendor invoice number under a DIFFERENT bill
 * row (the realistic double-entry: courier's invoice typed twice as two
 * freight_bills) would still post twice to Finance. This pre-check
 * catches that at the moment it matters: before a second Finance entry
 * exists. Scoped to the target company; case/whitespace-insensitive.
 */
// 2026-10-29 — the check is now CROSS-COMPANY (every company this login can
// reach), not just the company being posted to. A courier/duty invoice is one
// physical document: posting it a second time under a different company is the
// exact duplicate the user kept seeing in the Party Ledger ("Courier Bill
// (Freight)" and "FREIGHT INVOICE" for the same invoice number). Same-company
// duplicates are a subset of this check, so nothing was weakened.
// 2026-11-01 — "duplicate to tab bataye na jab amount date price same ho":
// an invoice NUMBER alone is not an identity. A vendor reuses numbers across
// financial years (76 of 2026-02-19 and 76 of 2026-10-19 are two different
// bills), so blocking on the number alone refused the legitimate second bill
// — exactly what happened when a this-year purchase bill was moved from
// Rugara to Nyko Mart and the old-year 76 was sitting there.
//
// A row is only a DUPLICATE when its invoice number, its invoice date AND its
// amount all agree (the same rule the merge key uses —
// src/lib/bill-merge-key.ts). The amount is compared as the SUM of every row
// carrying that (party, invoice number, date) in that company, because one
// Purchase/Printing invoice is stored one row per item.
//
// When either the date or the amount is unknown the old number-only check is
// kept, so nothing is weakened where the identity cannot be established.
async function findDuplicateFinanceEntry(
  supabase: ServiceClient,
  companyIds: string[],
  vendorInvoiceNo: string | null,
  identity?: {
    partyId?: string | null;
    invoiceDate?: string | null;
    totalAmt?: number | null;
    excludeIds?: string[];
  }
): Promise<{
  id: string;
  invoice_type: string | null;
  company_id: string;
  company_name: string | null;
  invoice_date: string | null;
  amount: number;
  /** Same number/date found but a different amount — allowed, worth a note. */
  sameNumberDifferentBill: boolean;
} | null> {
  const inv = (vendorInvoiceNo ?? '').trim();
  if (!inv || companyIds.length === 0) return null;
  const { data } = await supabase
    .from('bill_pass_register')
    .select('id, invoice_type, company_id, vendor_invoice_no, invoice_date, total_amt, party_id, companies(name)')
    .in('company_id', companyIds)
    .ilike('vendor_invoice_no', inv)
    .limit(200);

  const exclude = new Set(identity?.excludeIds ?? []);
  const sameNumber = (data ?? []).filter(
    (r) =>
      (r.vendor_invoice_no ?? '').trim().toLowerCase() === inv.toLowerCase() &&
      !exclude.has(r.id) &&
      // A legacy row with no party on file can't contradict the party — its
      // date/amount still have to match below.
      (!identity?.partyId || !r.party_id || r.party_id === identity.partyId)
  );
  if (sameNumber.length === 0) return null;

  const rel = (sameNumber[0] as { companies?: { name: string } | { name: string }[] | null }).companies;
  const companyName = Array.isArray(rel) ? rel[0]?.name ?? null : rel?.name ?? null;
  const sum = Math.round(sameNumber.reduce((s, r) => s + Number(r.total_amt ?? 0), 0) * 100) / 100;
  const base = {
    id: sameNumber[0].id,
    invoice_type: sameNumber[0].invoice_type,
    company_id: sameNumber[0].company_id,
    company_name: companyName,
  };

  const date = (identity?.invoiceDate ?? '').slice(0, 10);
  const total = identity?.totalAmt;
  if (!date || total == null) {
    return { ...base, invoice_date: sameNumber[0].invoice_date, amount: sum, sameNumberDifferentBill: false };
  }

  // Group by invoice date: a true duplicate is the rows OF THAT DATE adding up
  // to the same amount. Another date = another financial year = another bill.
  const sameDate = sameNumber.filter((r) => (r.invoice_date ?? '').slice(0, 10) === date);
  if (sameDate.length === 0) {
    return {
      ...base,
      invoice_date: sameNumber[0].invoice_date,
      amount: sum,
      sameNumberDifferentBill: true,
    };
  }
  const dateSum = Math.round(sameDate.reduce((s, r) => s + Number(r.total_amt ?? 0), 0) * 100) / 100;
  if (Math.abs(dateSum - total) > 0.5) {
    return { ...base, invoice_date: date, amount: dateSum, sameNumberDifferentBill: true };
  }
  const relDate = (sameDate[0] as { companies?: { name: string } | { name: string }[] | null }).companies;
  return {
    id: sameDate[0].id,
    invoice_type: sameDate[0].invoice_type,
    company_id: sameDate[0].company_id,
    company_name: Array.isArray(relDate) ? relDate[0]?.name ?? null : relDate?.name ?? null,
    invoice_date: date,
    amount: dateSum,
    sameNumberDifferentBill: false,
  };
}

async function savePurchaseBillCore(
  employee: AuthedEmployee,
  supabase: ServiceClient,
  p: PurchaseBillParams
): Promise<{ error: string | null; id: string | null; docNo: string | null }> {
  if (!p.vendorPartyId) return { error: "Select a vendor party.", id: null, docNo: null };
  if (!p.vendorInvoiceNo) return { error: "Vendor Invoice No. is required.", id: null, docNo: null };
  // 2026-09-17 — FY-window validation (single-PO form, multi-PO form and
  // the CSV bulk parse all funnel through this core) — a typo'd invoice
  // year would feed the P&L purchase-bill expense line for a bogus month.
  const pbDateError = validateDateFields([
    { value: p.vendorInvoiceDate, label: "Vendor invoice date" },
  ]);
  if (pbDateError) return { error: pbDateError, id: null, docNo: null };

  // Order link is optional (see section header comment above) — when given,
  // it still pins down the company unambiguously and must be one the
  // employee can access; when absent, fall back to whichever company is
  // currently selected in the top-nav switcher.
  let companyId: string;
  if (p.orderId) {
    const { data: order } = await supabase.from("orders").select("id, company_id").eq("id", p.orderId).maybeSingle();
    if (!order || !employee.companyIds.includes(order.company_id)) {
      return { error: "The looked-up order is not accessible — clear it and try again.", id: null, docNo: null };
    }
    companyId = order.company_id;
  } else {
    companyId = employee.currentCompanyId;
  }

  // 2026-11-05 — when the line came from the measurement engine, the AREA,
  // UNIT and RATE stored below are the server's own calculation from the raw
  // dimensions; whatever the browser posted for sq_feet/unit_rate is ignored.
  let effectiveSqFeet = p.sqFeet;
  let effectiveQtyUnit: "FT" | "MTR" | "INCH" | "YARD" | "CM" | "MM" | "PCS" = p.qtyUnit || "FT";
  let effectiveUnitRate = p.unitRate;
  let measurementColumns: Partial<{
    length_value: number;
    length_unit: LengthUnit;
    width_value: number;
    width_unit: LengthUnit;
    area_value: number;
    area_display_unit: AreaUnit;
    rate_input_value: number;
    rate_input_unit: AreaUnit;
    measurement_precision: number;
    measurement_rounding: RoundingMode;
  }> = {};
  if (p.measurement) {
    const measured = purchaseMeasurementColumns(p.measurement, p.qty || 1);
    if (measured.error !== null) return { error: measured.error, id: null, docNo: null };
    effectiveSqFeet = measured.sqFeet;
    effectiveQtyUnit = measured.qtyUnit;
    effectiveUnitRate = measured.unitRate;
    measurementColumns = measured.columns;
  }

  const billFields = {
    vendor_party_id: p.vendorPartyId,
    vendor_invoice_no: p.vendorInvoiceNo,
    vendor_invoice_date: p.vendorInvoiceDate,
    qty: p.qty || 1,
    sq_feet: effectiveSqFeet,
    qty_unit: effectiveQtyUnit,
    work_description: p.workDescription,
    unit_rate: effectiveUnitRate,
    order_id: p.orderId,
    company_id: companyId,
    // 2026-10-20 — "No GST" is stored as 0, never NULL. See
    // db/2026-10-20-purchase-bill-no-gst-and-audit.sql: the
    // g_total_plus_gst generated column treats NULL as the historical
    // flat-5% default, so a bill the user explicitly saved WITHOUT GST
    // used to land in Bill Payment / Party Ledger 5% higher than the
    // amount the entry screens showed (invoice 170 / SHARDA: 10620
    // entered vs 10804.50 posted). 0 makes the GST term zero.
    gst_rate_pct: p.gstRatePct && p.gstRatePct > 0 ? p.gstRatePct : 0,
    gst_type: p.gstRatePct && p.gstRatePct > 0 ? p.gstType : null,
    round_off_amt: p.roundOffAmt || 0,
  };

  // 2026-10-21 — "kisne entry ki": stamped on the row itself (name
  // denormalised so a later rename/deactivation never rewrites history), see
  // db/2026-10-21-purchase-bill-entered-by.sql.
  //
  // TOLERANT FALLBACK, like every other optional column in this app: if that
  // SQL file has not been run yet, PostgREST rejects the two unknown columns
  // and the WHOLE bill would fail to save — a pending migration must never
  // block real entry work. So the insert is retried without the attribution
  // columns; the bill saves exactly as before, "Entered by" just stays blank,
  // and the Admin's Schema Status card names the pending file.
  // 2026-10-24b — same tolerant-fallback rule for the two newest columns: a
  // pending migration must never block real entry work, so an unknown-column
  // rejection just retries without them (the bill saves as a normal purchase
  // bill, of size_mode 'area', exactly as before).
  const newBillFields = {
    bill_kind: p.billKind === "printing" ? ("printing" as const) : ("purchase" as const),
    size_mode: p.sizeMode === "as_billed" ? ("as_billed" as const) : ("area" as const),
  };
  let { data, error } = await supabase
    .from("purchase_bills")
    .insert({
      ...billFields,
      ...newBillFields,
      ...measurementColumns,
      entered_by_employee_id: employee.id,
      entered_by_name: employee.name,
    })
    .select("id, vendor_invoice_no, total_amount, g_total_plus_gst")
    .single();
  if (error && /entered_by_(employee_id|name)/i.test(error.message)) {
    ({ data, error } = await supabase
      .from("purchase_bills")
      .insert({ ...billFields, ...newBillFields, ...measurementColumns })
      .select("id, vendor_invoice_no, total_amount, g_total_plus_gst")
      .single());
  }
  if (error && /(bill_kind|size_mode)/i.test(error.message)) {
    ({ data, error } = await supabase
      .from("purchase_bills")
      .insert({ ...billFields, ...measurementColumns })
      .select("id, vendor_invoice_no, total_amount, g_total_plus_gst")
      .single());
  }
  // Pending measurement migration: the bill must still save (the area/rate
  // above are already the engine's numbers, just without the extra detail
  // columns). Same tolerant-fallback rule every other new column follows.
  if (error && /(length_value|length_unit|width_value|width_unit|area_value|area_display_unit|rate_input_value|rate_input_unit|measurement_precision|measurement_rounding)/i.test(error.message)) {
    ({ data, error } = await supabase
      .from("purchase_bills")
      .insert({ ...billFields, ...newBillFields, entered_by_employee_id: employee.id, entered_by_name: employee.name })
      .select("id, vendor_invoice_no, total_amount, g_total_plus_gst")
      .single());
  }

  if (error || !data) {
    const msg = error?.message.includes("duplicate key")
      ? "This order already has a Purchase Bill under that vendor invoice number."
      : error?.message;
    return { error: `Failed to save Purchase Bill: ${msg ?? "unknown error"}`, id: null, docNo: null };
  }

  // 2026-10-29 — THE FINANCE GATE. This used to auto-mirror every saved
  // Purchase/Printing Bill into bill_pass_register (2026-08-12 round 10).
  // User: "bina finance ledger se gujre koi bhi bill ledger / bill pass
  // register me reflect nahi hoga ... jab tak usko finance ledger se company
  // se bheja nahi jaye". So a saved bill is now ONLY purchase_bills state —
  // it reaches Bill Payment / Party Ledger / the company's books solely via
  // sendPurchaseBillInvoiceToFinance (the explicit, reviewed hand-off below),
  // exactly like Courier / Duty bills already worked. companyId resolved
  // above is still what that hand-off pre-selects.
  void companyId;

  // 2026-08-29 (evening) — "ek genral voutcher banega jo bhi bills honge
  // unke liye ... jab send to bill pass register me bhejte hai ... us par
  // click karne par auto mentic JV genrate kare": every bill landing in the
  // Finance ledger auto-gets a Journal Voucher. Best-effort — a JV failure
  // must never roll back or block the Purchase Bill itself, which is
  // already fully saved at this point (same "don't lose what already
  // succeeded" approach as the bprError handling just above).
  // 2026-10-21 — the History chain on Document Entry starts here, not at the
  // first edit: without a "created" entry the Admin's list would begin at
  // whichever field someone happened to change, with no record of who typed
  // the original bill in. Best-effort like every other logAudit call.
  await logAudit(supabase, {
    companyId,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "purchase_bill.created",
    entityType: "purchase_bill",
    entityId: data.id,
    entityLabel: data.vendor_invoice_no,
    // Diffed against an empty row so the entry carries the same labels a
    // later edit uses ("Qty", "Rate / Unit", ...) plus the grand total it
    // posted at — the History panel then needs no special case for "created".
    changes: purchaseBillChanges(
      {},
      {
        qty: p.qty || 1,
        sq_feet: p.sqFeet,
        qty_unit: p.qtyUnit,
        unit_rate: p.unitRate,
        gst_rate_pct: p.gstRatePct ?? 0,
        gst_type: p.gstRatePct && p.gstRatePct > 0 ? p.gstType : null,
        work_description: p.workDescription,
        round_off_amt: p.roundOffAmt || 0,
        grand_total: Number(data.g_total_plus_gst ?? data.total_amount ?? 0),
      }
    ),
  });

  return { error: null, id: data.id, docNo: data.vendor_invoice_no };
}

export async function savePurchaseBill(_prev: DocFormState, formData: FormData): Promise<DocFormState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const result = await savePurchaseBillCore(employee, supabase, {
    vendorPartyId: str(formData, "vendor_party_id"),
    vendorInvoiceNo: str(formData, "vendor_invoice_no"),
    vendorInvoiceDate: strOrNull(formData, "vendor_invoice_date"),
    qty: numOrZero(formData, "qty"),
    sqFeet: numOrZero(formData, "sq_feet"),
    qtyUnit: qtyUnitUnion(str(formData, "qty_unit") || "FT"),
    workDescription: strOrNull(formData, "work_description"),
    unitRate: numOrZero(formData, "unit_rate"),
    orderId: strOrNull(formData, "order_id"),
    gstRatePct: strOrNull(formData, "gst_rate_pct") ? Number(str(formData, "gst_rate_pct")) : null,
    gstType: gstTypeUnion(strOrNull(formData, "gst_type")),
    roundOffAmt: numOrZero(formData, "round_off_amt"),
    billKind: str(formData, "bill_kind") === "printing" ? "printing" : "purchase",
    sizeMode: str(formData, "size_mode") === "as_billed" ? "as_billed" : "area",
    measurement: measurementFromForm(formData),
  });

  if (result.error) return initialFail(result.error);
  revalidatePath("/dashboard/documents");
  return { error: null, success: { id: result.id!, docNo: result.docNo ?? "" } };
}

// =============================================================================
// PURCHASE / PRINTING BILL — "Send to Finance" (2026-10-29 finance gate).
//
// User: "dusra bill purchase ho, washing, printing, couriour duty sabhi finance
// ladger ke throw company me add ho or ladger me uske baad hi reflect ho us se
// pahle nahi" + "jab tak usko finance ladger se company se bheja nahi jaye ...
// na kisi parkar ki duplicate entry hogi".
//
// A vendor invoice is stored as ONE purchase_bills row per item, so this action
// takes the whole invoice (every item id) and posts the ledger ONCE for it:
// one bill_pass_register row per item row (the existing per-item link that
// edit / delete / Bill Payment already understand — the Party Ledger groups
// them back into a single invoice line, see lib/bill-grouping.ts). The
// reviewed total the user types is distributed across those rows so their sum
// is exactly what was approved, never the raw pre-review figure.
//
// Non-negotiable rules baked in here:
//  - already-sent invoice never posts twice (idempotent, same as Courier);
//  - the same vendor invoice in the same company is refused (duplicate bill);
//  - the company is chosen HERE, at the ledger hand-off, so the bill lands in
//    the company that actually books it ("report sheet usi company ki bnegi
//    jisme vo register hua hai");
//  - the bill's own company_id is stamped to match, so the document's A4 sheet
//    and the Purchase Bill report agree with the ledger instead of the order.
// =============================================================================
export type FinancePostState = { error: string | null; success: string | null };

function purchaseInvoiceType(billKind: string | null | undefined): "Purchase" | "Printing" {
  return billKind === "printing" ? "Printing" : "Purchase";
}

export async function sendPurchaseBillInvoiceToFinance(
  _prev: FinancePostState,
  formData: FormData
): Promise<FinancePostState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  let billIds: string[];
  try {
    billIds = JSON.parse(str(formData, "purchase_bill_ids") || "[]");
  } catch {
    return { error: "Invalid invoice selection — refresh and retry.", success: null };
  }
  billIds = Array.from(new Set(billIds.filter((v): v is string => typeof v === "string" && v.length > 0))).slice(0, 60);
  if (billIds.length === 0) return { error: "No items to send — refresh and retry.", success: null };

  const companyId = str(formData, "company_id");
  if (!companyId || !employee.companyIds.includes(companyId)) return { error: "Select a valid company.", success: null };
  // 2026-10-29e — round-off AT the Bill Pass step ("ab jo koi bill entry ho
  // gyi hai to usme kaha par kare — bill pass me roundoff ho jayega kya?").
  // The Amount field stays the bill's gross figure; the signed round-off the
  // form now carries is added to it, so what reaches the Finance ledger is
  // exactly the round figure the admin approved. Same table, same column —
  // only the posted total changes, and only by the round-off.
  const totalAmt = Math.round((numOrZero(formData, "total_amt") + numOrZero(formData, "round_off_amt")) * 100) / 100;
  if (!(totalAmt > 0)) return { error: "Amount (with round-off) must be a positive number.", success: null };
  const remark = strOrNull(formData, "remark");

  type PbRow = {
    id: string;
    vendor_party_id: string | null;
    vendor_invoice_no: string | null;
    vendor_invoice_date: string | null;
    g_total_plus_gst: number | null;
    total_amount: number | null;
    bill_kind?: string | null;
  };
  const selectCols = "id, vendor_party_id, vendor_invoice_no, vendor_invoice_date, g_total_plus_gst, total_amount, bill_kind";
  const firstRead = await supabase.from("purchase_bills").select(selectCols).in("id", billIds);
  const rows = (firstRead.error && /bill_kind/i.test(firstRead.error.message)
    ? await supabase
        .from("purchase_bills")
        .select("id, vendor_party_id, vendor_invoice_no, vendor_invoice_date, g_total_plus_gst, total_amount")
        .in("id", billIds)
    : firstRead) as { data: PbRow[] | null; error: { message: string } | null };
  if (rows.error || !rows.data || rows.data.length === 0) return { error: rows.error?.message ?? "Invoice not found.", success: null };
  const billRows = rows.data;

  const first = billRows[0];
  const invoiceNo = (first.vendor_invoice_no ?? "").trim();
  const partyId = first.vendor_party_id;
  if (!invoiceNo || !partyId) return { error: "This invoice has no vendor / invoice number yet.", success: null };
  if (billRows.some((r) => (r.vendor_invoice_no ?? "").trim().toLowerCase() !== invoiceNo.toLowerCase() || r.vendor_party_id !== partyId)) {
    return { error: "Those rows are not one single vendor invoice — refresh the list.", success: null };
  }

  // Idempotency: nothing posts twice.
  //
  // 2026-11-01 — "ladger me is purchase bill ka amount 11,482.80 dikha raha
  // jabki aana 18,460.00 chahiye": an invoice is posted one ledger row per
  // item, and this check used to abort on the FIRST already-posted item and
  // call the whole invoice "already in the Finance ledger". So an invoice that
  // had been booked in pieces (6 of 11 items, the rest never) could never be
  // completed — the ledger kept the short figure for ever and the bill sheet
  // said BILLED 11,482.80 against a GROSS of 18,460.00.
  //
  // Now only the items WITHOUT a ledger row are posted, at what is still
  // unbooked of the approved total. Nothing is ever posted twice, and the
  // invoice ends at exactly the amount the admin approved.
  // The WHOLE invoice is the unit here, not just what the form happened to
  // send: a partial selection must not be able to post the invoice total a
  // second time. Siblings are matched on party + invoice no. + invoice date
  // (the same identity the duplicate guard and the merge key use), and only
  // when the date is known — an undated row could belong to another year.
  let invoiceRows: PbRow[] = billRows;
  {
    const siblingIds = await resolvePurchaseInvoiceItemIds(supabase, first);
    const known = new Set(billRows.map((r) => r.id));
    const missing = siblingIds.filter((id) => !known.has(id));
    if (missing.length > 0) {
      const { data: siblings } = await supabase.from("purchase_bills").select(selectCols).in("id", missing);
      if (siblings && siblings.length > 0) invoiceRows = [...billRows, ...(siblings as PbRow[])];
    }
  }
  const invoiceItemIds = invoiceRows.map((r) => r.id);

  const { data: postedRowsRaw } = await supabase
    .from("bill_pass_register")
    .select("id, source_id, company_id, total_amt, balance_due, merged_into_bill_id")
    .eq("source", "purchase_bill")
    .in("source_id", invoiceItemIds);
  // A merged duplicate is audit-only: its amount was zeroed, so it does NOT
  // count as booked for this invoice (see the 2026-11-01c note).
  const postedRows = (postedRowsRaw ?? []).filter((p) => !p.merged_into_bill_id);
  const postedIds = new Set(postedRows.map((p) => p.source_id).filter((v): v is string => !!v));
  const unpostedRows = invoiceRows.filter((r) => !postedIds.has(r.id));
  const postedSum = Math.round(postedRows.reduce((s, p) => s + Number(p.total_amt ?? 0), 0) * 100) / 100;
  // One invoice stays in ONE company: the company that already holds part of
  // it wins, so finishing the posting can never split it again. The bill and
  // its remaining items are stamped to that same company below.
  const existingCompanyId = (postedRows ?? [])[0]?.company_id ?? null;
  const bookingCompanyId = existingCompanyId ?? companyId;
  const remainingTotal = Math.round((totalAmt - postedSum) * 100) / 100;

  // 2026-12-02 — "galt entry kyu aari hai jab bill me entry 53445.00 ki ban
  // rahi or jab koi adjustment nahi kiya to phir kese hora hai".
  //
  // The Amount field is PRE-FILLED with the invoice total but it is editable,
  // and the form posts whatever is on screen. Invoices 334, 337 and 343 reached
  // the Bill Pass Register short by ₹5,061.00 / ₹6,552.00 / ₹19,931.79 with no
  // credit note and no adjustment anywhere: the figure was a STALE partial
  // total (the items were still being saved when the box first rendered), so
  // the ledger held a number the bill never supported and every later screen
  // (Bill Payment, Party Ledger, the sheet's BILLED line) showed that wrong
  // figure.
  //
  // Nothing reaches the ledger that the invoice does not support. The check is
  // on the CUMULATIVE target (already booked + what this form posts), so
  // completing a half-booked invoice keeps working, and a genuinely reviewed
  // figure (discount, short supply) is still allowed — but only when the admin
  // ticks the confirmation, which is then recorded in the audit log.
  const invoiceGross = Math.round(
    invoiceRows.reduce((s, r) => s + Number(r.g_total_plus_gst ?? r.total_amount ?? 0), 0) * 100
  ) / 100;
  const enteredAmount = Math.round(numOrZero(formData, "total_amt") * 100) / 100;
  const reviewedAmount = str(formData, "confirm_reviewed_amount") === "1";
  // 2026-12-02 — the rule lives in checkPostAmount() so it is unit-tested
  // (src/lib/ledger/post-amount.test.ts) instead of only inside this action.
  const amountCheck = checkPostAmount({
    invoiceGross,
    postedSum,
    enteredAmount,
    reviewed: reviewedAmount,
    itemCount: invoiceRows.length,
  });
  if (!amountCheck.ok) {
    return { error: amountCheck.error, success: null };
  }

  if (unpostedRows.length === 0) {
    // Every item already has a ledger row. If the group is short of the bill
    // (exactly the 334 / 337 / 343 case), the missing money is spread over the
    // SAME rows proportionally — nothing is posted twice, no duplicate entry is
    // created, and each row's balance moves by its own share.
    if (!(remainingTotal > 0.005)) {
      return { error: "This invoice is already in the Finance ledger.", success: null };
    }
    const weights = invoiceRows.map((r) => Number(r.g_total_plus_gst ?? r.total_amount ?? 0));
    const targets = apportionByWeight(weights, totalAmt);
    for (let i = 0; i < invoiceRows.length; i++) {
      const mirror = postedRows.find((p) => p.source_id === invoiceRows[i].id);
      if (!mirror) continue;
      const delta = Math.round((targets[i] - Number(mirror.total_amt ?? 0)) * 100) / 100;
      if (Math.abs(delta) < 0.005) continue;
      // balance_due is a GENERATED column — it follows total_amt (and any
      // payments/notes) by itself, so only the share is written here.
      await supabase.from("bill_pass_register").update({ total_amt: targets[i] }).eq("id", mirror.id);
    }
    await logAudit(supabase, {
      companyId: bookingCompanyId,
      employeeId: employee.id,
      employeeName: employee.name,
      action: "purchase_bill.ledger_topped_up",
      entityType: "purchase_bill",
      entityId: billRows[0].id,
      entityLabel: invoiceNo,
      changes: { total_amt: remainingTotal, already_booked: postedSum, invoice_total: invoiceGross, reviewed_amount: reviewedAmount },
    });
    revalidatePath("/dashboard/documents");
    revalidatePath("/dashboard/bill-payment");
    revalidatePath("/dashboard/parties");
    return {
      error: null,
      success: `Invoice ${invoiceNo} corrected — the Finance ledger was ₹${remainingTotal.toFixed(2)} short of the bill, now booked at ₹${totalAmt.toFixed(2)} across the same ${invoiceRows.length} ledger rows.`,
    };
  }

  if (!(remainingTotal > 0)) {
    return {
      error: `₹${postedSum.toFixed(2)} of this invoice is already in the Finance ledger — that is the whole ₹${totalAmt.toFixed(2)} you entered, so there is nothing left to post. Raise the approved amount if the bill is bigger.`,
      success: null,
    };
  }

  // Duplicate bill guard — same vendor invoice already booked ANYWHERE this
  // login can reach (2026-10-31). It used to check only the target company,
  // which is exactly how one vendor invoice ended up posted in two companies:
  // the first 4 items went to Nyko, then the remaining items were sent again
  // to Rugara and the bill was split (
  // "bill me 4 order nyko ke hai to 4 ka total nyko me dikha raha, baki rugara
  // me"). One invoice = one document = one company — re-posting it under a
  // second company is refused here, and "Change company" on the existing entry
  // moves the whole invoice instead.
  //
  // 2026-11-01 — "duplicate to tab bataye na jab amount date price same ho":
  // the guard now needs the NUMBER, THE DATE AND THE AMOUNT to agree. A vendor
  // reuses numbers across years, so 76 of 2026-02-19 never blocks 76 of this
  // year — see findDuplicateFinanceEntry's own comment.
  const duplicate = await findDuplicateFinanceEntry(supabase, employee.companyIds, invoiceNo, {
    partyId,
    invoiceDate: first.vendor_invoice_date,
    totalAmt,
  });
  if (duplicate && !duplicate.sameNumberDifferentBill) {
    return {
      error: `Duplicate entry: invoice "${invoiceNo}" of ${duplicate.invoice_date ?? "the same date"} for ₹${duplicate.amount.toFixed(2)} is already in the Finance ledger of ${duplicate.company_name ?? "another company"}. Same number + same date + same amount is one document — use “Change company” on that entry to move the whole invoice, or raise a Debit Note if this is a second bill on the same PO.`,
      success: null,
    };
  }

  // Distribute what is still unbooked across the item rows that have no
  // ledger row yet. The split lives in one shared helper so an edit re-splits
  // an existing group onto exactly the same paise (src/lib/ledger/apportion.ts).
  const rowTotals = unpostedRows.map((r) => Number(r.g_total_plus_gst ?? r.total_amount ?? 0));
  const amounts = apportionByWeight(rowTotals, remainingTotal);

  const invoiceType = purchaseInvoiceType((first as { bill_kind?: string | null }).bill_kind);
  let firstBprId: string | null = null;
  for (let i = 0; i < unpostedRows.length; i++) {
    const r = unpostedRows[i];
    const { data: inserted, error } = await supabase
      .from("bill_pass_register")
      .insert({
        company_id: bookingCompanyId,
        invoice_type: invoiceType,
        vendor_invoice_no: invoiceNo,
        invoice_date: r.vendor_invoice_date,
        invoice_recv_date: r.vendor_invoice_date,
        total_amt: amounts[i],
        party_id: partyId,
        party_type: "Purchase",
        source: "purchase_bill",
        source_id: r.id,
        remark,
      })
      .select("id")
      .single();
    if (error) {
      const msg = error.message.includes("duplicate key")
        ? "This invoice was already sent to the Finance ledger."
        : error.message;
      return { error: `Finance ledger entry failed: ${msg}`, success: null };
    }
    if (i === 0) firstBprId = inserted?.id ?? null;
  }

  // Stamp the bill's own company so the document sheet / report and the
  // ledger can never disagree about which company books this invoice — and if
  // part of it was already booked elsewhere, pull those rows into the same
  // company so the invoice is never split again.
  if (existingCompanyId && existingCompanyId !== bookingCompanyId) {
    await supabase.from("bill_pass_register").update({ company_id: bookingCompanyId }).in("id", (postedRows ?? []).map((p) => p.id));
  }
  await supabase.from("purchase_bills").update({ company_id: bookingCompanyId }).in("id", invoiceItemIds);

  if (firstBprId) {
    await createJournalVoucherForBill(supabase, firstBprId);
    await createReceivedChalanForBillGroup(supabase, firstBprId);
  }

  await logAudit(supabase, {
    companyId: bookingCompanyId,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "purchase_bill.sent_to_finance",
    entityType: "purchase_bill",
    entityId: billRows[0].id,
    entityLabel: invoiceNo,
    changes: {
      company_id: bookingCompanyId,
      total_amt: remainingTotal,
      already_booked: postedSum,
      invoice_total: invoiceGross,
      reviewed_amount: reviewedAmount,
    },
  });

  revalidatePath("/dashboard/documents");
  revalidatePath("/dashboard/bill-payment");
  revalidatePath("/dashboard/parties");
  const tail = postedSum > 0 ? ` ₹${postedSum.toFixed(2)} was already booked, invoice total now ₹${totalAmt.toFixed(2)}.` : "";
  return { error: null, success: `Invoice ${invoiceNo} sent to the Finance ledger — ₹${remainingTotal.toFixed(2)}.${tail}` };
}

/**
 * 2026-10-29 — "baad me bhi finance ladger me bhejne ke baad bhi company change
 * ki ja sake".
 *
 * A Finance entry's company is the one place a bill is "registered", so a
 * wrong pick used to mean deleting the entry (losing its payments/notes) and
 * re-posting it — which is exactly how duplicate-looking ledgers were born.
 * This moves the SAME ledger row to another company instead:
 *  - refuses when the same vendor invoice already exists in the target company
 *    (that would be a duplicate);
 *  - for a Purchase Bill it moves the whole vendor invoice (every item row and
 *    its ledger row) and re-stamps purchase_bills.company_id, so the bill's A4
 *    sheet, report and ledger all follow;
 *  - payments, adjustments and notes hang off the ledger row id, so they travel
 *    with it untouched.
 */
export async function moveBillFinanceCompany(_prev: SimpleResult, formData: FormData): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const billPassRegisterId = str(formData, "bill_pass_register_id");
  const targetCompanyId = str(formData, "company_id");
  if (!billPassRegisterId) return { error: "Missing Finance ledger entry.", success: false };
  if (!targetCompanyId || !employee.companyIds.includes(targetCompanyId)) return { error: "Select a valid company.", success: false };

  const { data: bill } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, source, source_id, party_id, vendor_invoice_no, invoice_type")
    .eq("id", billPassRegisterId)
    .maybeSingle();
  if (!bill) return { error: "Finance ledger entry not found.", success: false };
  if (!employee.companyIds.includes(bill.company_id)) return { error: "You don't have access to this entry's company.", success: false };
  if (bill.company_id === targetCompanyId) return { error: null, success: true };

  // Which ledger rows belong to this move? A Purchase Bill moves with its
  // whole vendor invoice (one row per item); Courier / Duty are one row.
  let bprIds = [bill.id];
  let purchaseBillIds: string[] = [];
  if (bill.source === "purchase_bill" && bill.source_id) {
    const { data: pb } = await supabase
      .from("purchase_bills")
      .select("id, vendor_party_id, vendor_invoice_no, vendor_invoice_date, company_id")
      .eq("id", bill.source_id)
      .maybeSingle();
    const pbInvoiceNo = pb?.vendor_invoice_no ?? null;
    const pbPartyId = pb?.vendor_party_id ?? null;
    if (pbInvoiceNo && pbPartyId) {
      // 2026-10-31 — EVERY item row of this invoice moves, whatever company it
      // currently sits in. Before this the lookup was narrowed to the row's own
      // purchase_bills.company_id, so an invoice that had been split across
      // companies (the bug this round fixes) could not be moved as a whole and
      // kept half of itself behind. The invoice DATE keeps the sibling set to
      // one real document — a vendor can reuse a number in another year.
      // Exact number match, never a pattern: with ilike, invoice "76" also
      // matched "176" or "76/A" and would have moved another document's rows.
      // The DATE is required as well — a vendor reuses numbers across financial
      // years, so an undated invoice moves only its own row rather than guess.
      // Party + exact number + required date — see resolvePurchaseInvoiceItemIds.
      purchaseBillIds = pb ? await resolvePurchaseInvoiceItemIds(supabase, pb) : [];
      if (purchaseBillIds.length > 0) {
        const { data: linked } = await supabase
          .from("bill_pass_register")
          .select("id")
          .eq("source", "purchase_bill")
          .in("source_id", purchaseBillIds);
        if (linked && linked.length > 0) bprIds = linked.map((l) => l.id);
      }
    }
  }

  // Duplicate guard in the target company (ignore the rows being moved).
  //
  // 2026-11-01 — a bill is only a duplicate when the TARGET company already
  // holds the same invoice NUMBER, the same invoice DATE and the same AMOUNT.
  // Checking the number alone is what refused a legitimate transfer: this
  // year's purchase invoice 76 was blocked because an old-year 76 of the same
  // party (different date, different amount) was sitting in the target
  // company. The moved invoice's own date + total are compared against the
  // target's rows summed per date, so a same-number-different-bill moves
  // through (with a notice) while a real double booking is still refused.
  const { data: movingRows } = await supabase
    .from("bill_pass_register")
    .select("id, invoice_date, total_amt")
    .in("id", bprIds);
  const movedDate = (movingRows?.[0]?.invoice_date ?? "").slice(0, 10) || null;
  const movedTotal = Math.round((movingRows ?? []).reduce((s, r) => s + Number(r.total_amt ?? 0), 0) * 100) / 100;

  let notice: string | null = null;
  if (bill.vendor_invoice_no && bill.party_id) {
    const clash = await findDuplicateFinanceEntry(supabase, [targetCompanyId], bill.vendor_invoice_no, {
      partyId: bill.party_id,
      invoiceDate: movedDate,
      totalAmt: movedTotal,
      excludeIds: bprIds,
    });
    if (clash && !clash.sameNumberDifferentBill) {
      return {
        error: `Invoice "${bill.vendor_invoice_no}" of ${clash.invoice_date ?? "the same date"} for ₹${clash.amount.toFixed(2)} is already in the target company's Finance ledger — same number, same date and same amount means it is the same bill. Merge or delete that one first.`,
        success: false,
      };
    }
    if (clash) {
      notice = `Moved. Invoice "${bill.vendor_invoice_no}" already exists in ${clash.company_name ?? "the target company"} for ${clash.invoice_date ?? "another date"} (₹${clash.amount.toFixed(2)}) — date/amount differ, so it is a different bill and both stay.`;
    }
  }

  const { error } = await supabase.from("bill_pass_register").update({ company_id: targetCompanyId }).in("id", bprIds);
  if (error) return { error: error.message, success: false };
  if (purchaseBillIds.length > 0) {
    await supabase.from("purchase_bills").update({ company_id: targetCompanyId }).in("id", purchaseBillIds);
  }

  await logAudit(supabase, {
    companyId: targetCompanyId,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "bill_pass_register.company_changed",
    entityType: "bill_pass_register",
    entityId: bill.id,
    entityLabel: bill.vendor_invoice_no ?? bill.invoice_type,
    changes: { from_company_id: bill.company_id, to_company_id: targetCompanyId },
  });

  revalidatePath("/dashboard/documents");
  revalidatePath("/dashboard/bill-payment");
  revalidatePath("/dashboard/parties");
  revalidatePath("/dashboard/reports");
  return { error: null, success: true, notice };
}

// =============================================================================
// PURCHASE BILL — MULTI-PO SELECT. 2026-08-12 (round 10): "JIS JIS PO RF
// RG NO KO SELECT KARE UNKE LIYE JO PARTY INVOICE DALE VO SABHI ME UPDATE
// HO JAYE... ORDER ME PATA CHAL RHA HAI KI KITNE SQ FT MAAL HUA" — one
// vendor invoice commonly covers several orders; instead of retyping the
// same vendor/invoice/rate once per order, an admin now searches/adds
// several orders, enters the shared vendor + invoice + rate ONCE, and gets
// one purchase_bills row per order (qty/sq_feet still per-order — sq_feet
// defaults from the order's own Size field via src/lib/size-parser.ts,
// editable). Reuses savePurchaseBillCore per row — same validation,
// same Finance-ledger mirror — nothing duplicated.
// =============================================================================

export type PurchaseOrderPickResult = {
  error: string | null;
  order: {
    id: string;
    ref_no: string;
    company_id: string;
    size_label: string | null;
    qty: number;
    item_category_name: string | null;
    suggested_sq_feet: number | null;
  } | null;
  existingBillCount: number;
};

/** Lookup used by the Purchase Bill multi-PO picker — adds size/category/qty (not needed by the single-PO form's own OrderLookupBox) and a suggested sq ft parsed from the order's Size field. */
export async function lookupOrderForPurchaseBill(refNo: string): Promise<PurchaseOrderPickResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const trimmed = refNo.trim();
  if (!trimmed) return { error: "Enter a PO/RF/RG number.", order: null, existingBillCount: 0 };

  // 2026-10-22 — "order hote hue bhi order show nahi hota": exact-only +
  // maybeSingle() turned a partial/duplicated ref into "No order found".
  // resolveOrderByReference tries the exact ref first, then a unique partial
  // match on ref_no / marketplace order no. — see src/lib/orders/find-order.ts.
  const match = await resolveOrderByReference(supabase, trimmed, employee.companyIds);
  if (!match.ok) return { error: match.error, order: null, existingBillCount: 0 };

  const { data: order } = await supabase
    .from("orders")
    .select("id, ref_no, company_id, size_label, qty, dimension_length, dimension_width, dimension_unit, item_categories(name)")
    .eq("id", match.id)
    .maybeSingle();

  if (!order) return { error: `No order found for "${trimmed}".`, order: null, existingBillCount: 0 };

  const { count } = await supabase
    .from("purchase_bills")
    .select("id", { count: "exact", head: true })
    .eq("order_id", order.id);

  const category = order.item_categories as unknown as { name: string } | { name: string }[] | null;
  const categoryName = Array.isArray(category) ? category[0]?.name ?? null : category?.name ?? null;
  // 2026-11-06 — prefer the order's own structured dimensions (the same
  // engine the purchase size panel uses) over parsing the free-text size
  // label. This is what fixes a 95 × 370 CM order showing a nonsense
  // "sq ft" figure in the multi-PO form.
  const parsed = parseSizeToSqFt(order.size_label);
  let sqFt = parsed.sqFt;
  const dimUnit = (order.dimension_unit ?? "").toUpperCase();
  if (
    order.dimension_length != null &&
    order.dimension_width != null &&
    Number(order.dimension_length) > 0 &&
    Number(order.dimension_width) > 0 &&
    isLengthUnit(dimUnit)
  ) {
    const measured = measureDimensions({
      length: Number(order.dimension_length),
      lengthUnit: dimUnit,
      width: Number(order.dimension_width),
      widthUnit: dimUnit,
      outputUnit: "SQ_FT",
    });
    if (measured.ok) sqFt = measured.result.area;
  }

  return {
    error: null,
    order: {
      id: order.id,
      ref_no: order.ref_no,
      company_id: order.company_id,
      size_label: order.size_label,
      qty: order.qty,
      item_category_name: categoryName,
      suggested_sq_feet: sqFt,
    },
    existingBillCount: count ?? 0,
  };
}

// 2026-08-26 — "PO NO select karne ka option nahi aata ek ek kar ke karna
// padta hai jisse kaafi time consume hota hai" — the multi-PO picker above
// required typing the FULL exact ref_no (lookupOrderForPurchaseBill uses
// plain ILIKE, no wildcards — exact match only) with no way to browse or
// autocomplete. This is the typeahead search behind that: partial ref_no,
// several candidates back, so the picker can show a dropdown to click
// instead of needing the whole number memorized. Deliberately lightweight
// (no existingBillCount/suggested_sq_feet here — those still come from
// lookupOrderForPurchaseBill once a specific result is actually picked,
// reusing that already-proven lookup rather than duplicating its logic).
export type PurchaseOrderSearchHit = {
  id: string;
  ref_no: string;
  size_label: string | null;
  item_category_name: string | null;
};

export async function searchOrdersForPurchaseBill(query: string): Promise<PurchaseOrderSearchHit[]> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const trimmed = sanitizeSearchTerm(query);
  if (trimmed.length < 2) return [];

  // 2026-10-22 — "purchase section me order hote hue bhi order show nahi
  // hota": this only ever matched ref_no, so a PO searched by its
  // marketplace order number, buyer or SKU came back empty even though the
  // order was right there. Same identifiers the Orders hub's own search
  // covers now.
  const { data } = await supabase
    .from("orders")
    .select("id, ref_no, size_label, item_categories(name)")
    .in("company_id", employee.companyIds)
    .or(
      `ref_no.ilike.%${trimmed}%,marketplace_order_no.ilike.%${trimmed}%,buyer_name_address.ilike.%${trimmed}%,sku_label.ilike.%${trimmed}%`
    )
    .order("ref_no")
    .limit(15);

  return (data ?? []).map((order) => {
    const category = order.item_categories as unknown as { name: string } | { name: string }[] | null;
    return {
      id: order.id,
      ref_no: order.ref_no,
      size_label: order.size_label,
      item_category_name: Array.isArray(category) ? category[0]?.name ?? null : category?.name ?? null,
    };
  });
}

// 2026-08-26 — "purchase party ek baar choose kar ke invoice no daal de
// invoice date daal de PO NO select karne ka option aaye har PO me alag
// alag rate aayegi baaki fourmula vahi rahega" — Unit Rate used to be ONE
// value shared across every order on the invoice (2026-08-17 decision, see
// this form's own header comment); real vendor invoices don't always price
// every PO the same per sq ft, so rate is now per-line like Qty/Sq. Feet
// already were. qty_unit stays shared (still just one FT/MTR/etc across
// the whole invoice) — that part of the original 2026-08-17 fix (don't mix
// units under one invoice) is unrelated to this and still holds.
export type PurchaseBillMultiLine = {
  orderId: string;
  qty: number;
  sqFeet: number;
  unitRate: number;
  /** 2026-11-05 — set by the dimension/area panel; recalculated server-side. */
  measurement?: PurchaseBillParams["measurement"];
};
export type PurchaseBillMultiState = {
  error: string | null;
  results: { orderId: string; ok: boolean; docNo: string | null; error: string | null }[] | null;
};

export async function savePurchaseBillMulti(_prev: PurchaseBillMultiState, formData: FormData): Promise<PurchaseBillMultiState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const vendorPartyId = str(formData, "vendor_party_id");
  const vendorInvoiceNo = str(formData, "vendor_invoice_no");
  const vendorInvoiceDate = strOrNull(formData, "vendor_invoice_date");
  const workDescription = strOrNull(formData, "work_description");
  // 2026-08-26 — unit_rate is no longer shared (see PurchaseBillMultiLine's
  // comment above) — each line carries its own rate now. qty_unit is still
  // shared: ONE unit for the whole invoice, so every line's Sq. Feet stays
  // comparable (see purchase-bill-multi-form.tsx's header comment).
  const qtyUnit = qtyUnitUnion(str(formData, "qty_unit") || "FT");
  const gstRatePct = strOrNull(formData, "gst_rate_pct") ? Number(str(formData, "gst_rate_pct")) : null;
  const gstType = gstTypeUnion(strOrNull(formData, "gst_type"));
  const linesRaw = str(formData, "lines_json");
  // 2026-10-29 — invoice-level round-off (the form offers it once, against the
  // whole invoice total). It is stored on the FIRST row only: every screen
  // sums the invoice group totals (lib/bill-grouping.ts), so the invoice is
  // rounded exactly once instead of once per PO.
  const invoiceRoundOff = numOrZero(formData, "round_off_amt");

  if (!vendorPartyId) return { error: "Select a vendor party.", results: null };
  if (!vendorInvoiceNo) return { error: "Vendor Invoice No. is required.", results: null };
  if (!linesRaw) return { error: "Add at least one PO/RF/RG order.", results: null };

  let lines: PurchaseBillMultiLine[];
  try {
    lines = JSON.parse(linesRaw);
  } catch {
    return { error: "Could not read the selected orders — try re-adding them.", results: null };
  }
  if (!Array.isArray(lines) || lines.length === 0) return { error: "Add at least one PO/RF/RG order.", results: null };

  const results: PurchaseBillMultiState["results"] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const result = await savePurchaseBillCore(employee, supabase, {
      vendorPartyId,
      vendorInvoiceNo,
      vendorInvoiceDate,
      qty: line.qty || 1,
      sqFeet: line.sqFeet || 0,
      qtyUnit,
      workDescription,
      unitRate: line.unitRate || 0,
      orderId: line.orderId,
      gstRatePct,
      gstType,
      // 2026-10-29 — the one invoice-level round-off rides on the first row;
      // the group total (what Bill Payment posts) then includes it once.
      roundOffAmt: i === 0 ? invoiceRoundOff : 0,
      measurement: line.measurement ?? null,
    });
    results!.push({ orderId: line.orderId, ok: !result.error, docNo: result.docNo, error: result.error });
  }

  revalidatePath("/dashboard/documents");
  return { error: null, results };
}

// =============================================================================
// PURCHASE BILL — MULTI-ITEM, ONE INVOICE. 2026-08-26: "agar purchase me ek
// se jyada item ho ... item name Plain rug 3*90 ft qty 1 price/unit 7155,
// item name Plain rug 3*50 ft qty 1 price/unit ..." — one vendor invoice
// with several DIFFERENT items on it (each its own size, its own price,
// so each its own rate/sq ft — unlike Multiple-Orders above, where every
// line intentionally shares ONE rate). Not order-linked — this is the
// general-stock case (see savePurchaseBillCore's own comment on
// order_id being optional): each item becomes its own purchase_bills row
// with order_id NULL, vendor + invoice + date + GST entered once and
// shared. Multiple NULL order_id rows under the same (vendor,
// invoice_no) don't collide — UNIQUE(vendor_party_id, vendor_invoice_no,
// order_id) treats each NULL as distinct, same as this project's
// existing single-order-less Purchase Bill entry already relies on.
// =============================================================================

export type PurchaseBillMultiItemLine = {
  workDescription: string | null;
  qty: number;
  sqFeet: number;
  qtyUnit: PurchaseQtyUnitValue;
  unitRate: number;
  /** 2026-11-05 — see PurchaseBillParams.measurement. */
  measurement?: PurchaseBillParams["measurement"];
};
export type PurchaseBillMultiItemsState = {
  error: string | null;
  results: { index: number; label: string; ok: boolean; docNo: string | null; error: string | null }[] | null;
};

export async function savePurchaseBillMultiItems(
  _prev: PurchaseBillMultiItemsState,
  formData: FormData
): Promise<PurchaseBillMultiItemsState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const vendorPartyId = str(formData, "vendor_party_id");
  const vendorInvoiceNo = str(formData, "vendor_invoice_no");
  const vendorInvoiceDate = strOrNull(formData, "vendor_invoice_date");
  const gstRatePct = strOrNull(formData, "gst_rate_pct") ? Number(str(formData, "gst_rate_pct")) : null;
  const gstType = gstTypeUnion(strOrNull(formData, "gst_type"));
  const itemsRaw = str(formData, "items_json");
  // 2026-10-29 — same invoice-level round-off as the multi-PO form above:
  // stored once, on the first item row, because every total sums the group.
  const invoiceRoundOff = numOrZero(formData, "round_off_amt");

  if (!vendorPartyId) return { error: "Select a vendor party.", results: null };
  if (!vendorInvoiceNo) return { error: "Vendor Invoice No. is required.", results: null };
  if (!itemsRaw) return { error: "Add at least one item.", results: null };

  let items: PurchaseBillMultiItemLine[];
  try {
    items = JSON.parse(itemsRaw);
  } catch {
    return { error: "Could not read the item rows — try re-adding them.", results: null };
  }
  if (!Array.isArray(items) || items.length === 0) return { error: "Add at least one item.", results: null };

  const results: PurchaseBillMultiItemsState["results"] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const result = await savePurchaseBillCore(employee, supabase, {
      vendorPartyId,
      vendorInvoiceNo,
      vendorInvoiceDate,
      qty: item.qty || 1,
      sqFeet: item.sqFeet || 0,
      qtyUnit: qtyUnitUnion(item.qtyUnit || "FT"),
      workDescription: item.workDescription,
      unitRate: item.unitRate,
      orderId: null,
      gstRatePct,
      gstType,
      // 2026-10-29 — same rule as Multiple-Orders: the invoice's round-off
      // is stored on the first item row only.
      roundOffAmt: i === 0 ? invoiceRoundOff : 0,
      measurement: item.measurement ?? null,
    });
    results!.push({
      index: i,
      label: item.workDescription?.trim() || `Item ${i + 1}`,
      ok: !result.error,
      docNo: result.docNo,
      error: result.error,
    });
  }

  revalidatePath("/dashboard/documents");
  return { error: null, results };
}

// 2026-11-25 — an edit must re-SPLIT the invoice, never overwrite one row.
//
// A vendor invoice is booked as one bill_pass_register row per item, each
// holding a proportional share of the invoice total (apportionByWeight). The
// 2026-08-18 sync-back wrote the edited item's own g_total into its row, which
// for a multi-item invoice replaced one share with a whole line value: the
// group's payable moved by that difference and every sibling share was left
// stale. These helpers read the group once (party + invoice no. + date, the
// same identity the posting path uses) and re-split it after the save.

type LedgerShare = { mirrorId: string; billId: string; weight: number; amount: number };
type PurchaseBillGroupShares = { shares: LedgerShare[]; postedTotal: number; billSum: number };

async function loadPurchaseBillGroupShares(
  supabase: ServiceClient,
  bill: { id: string; vendor_party_id: string | null; vendor_invoice_no: string | null; vendor_invoice_date: string | null }
): Promise<PurchaseBillGroupShares | null> {
  const invoiceNo = (bill.vendor_invoice_no ?? "").trim();
  if (!invoiceNo || !bill.vendor_party_id) return null;

  // The sibling rule (party + exact number + required date) lives in
  // resolvePurchaseInvoiceItemIds — this used to be a fourth copy of it.
  type GroupBill = { id: string; g_total_plus_gst: number | null; total_amount: number | null };
  const itemIds = await resolvePurchaseInvoiceItemIds(supabase, bill);
  const { data: billsRaw } = await supabase
    .from("purchase_bills")
    .select("id, g_total_plus_gst, total_amount")
    .in("id", itemIds);
  const bills = (billsRaw ?? []) as GroupBill[];
  if (bills.length === 0) return null;

  const weights = new Map(bills.map((b) => [b.id, Number(b.g_total_plus_gst ?? b.total_amount ?? 0)]));
  const { data: mirrors } = await supabase
    .from("bill_pass_register")
    .select("id, source_id, total_amt, merged_into_bill_id")
    .eq("source", "purchase_bill")
    .in("source_id", bills.map((b) => b.id));
  // A merged duplicate is audit-only (its amount was zeroed) and never a share.
  const live = (mirrors ?? []).filter((m) => !m.merged_into_bill_id && m.source_id);
  if (live.length === 0) return null;

  return {
    shares: live.map((m) => {
      const billId = m.source_id as string;
      return { mirrorId: m.id, billId, weight: weights.get(billId) ?? 0, amount: Number(m.total_amt ?? 0) };
    }),
    postedTotal: round2(live.reduce((s, m) => s + Number(m.total_amt ?? 0), 0)),
    billSum: round2(bills.reduce((s, b) => s + Number(b.g_total_plus_gst ?? b.total_amount ?? 0), 0)),
  };
}

async function syncPurchaseBillLedgerShares(
  supabase: ServiceClient,
  updated: {
    id: string;
    vendor_party_id: string | null;
    vendor_invoice_no: string | null;
    vendor_invoice_date: string | null;
    g_total_plus_gst: number | null;
    total_amount: number | null;
  },
  group: PurchaseBillGroupShares | null
): Promise<void> {
  const meta = {
    party_id: updated.vendor_party_id,
    vendor_invoice_no: updated.vendor_invoice_no,
    invoice_date: updated.vendor_invoice_date,
    invoice_recv_date: updated.vendor_invoice_date,
  };
  const ownTotal = Number(updated.g_total_plus_gst ?? updated.total_amount ?? 0);

  // Nothing readable to group (no party/number, or the invoice was never in
  // Finance): keep the single-row sync for the row we do know about.
  if (!group) {
    if (!updated.vendor_invoice_no) return;
    await supabase
      .from("bill_pass_register")
      .update({ ...meta, total_amt: ownTotal })
      .eq("source", "purchase_bill")
      .eq("source_id", updated.id);
    return;
  }

  const self = group.shares.find((share) => share.billId === updated.id);
  if (!self) return; // this item was never posted, so it holds no share

  const billSumAfter = round2(group.billSum - self.weight + ownTotal);
  // A group already out of step with its bills keeps the reviewed total; the
  // shares are re-split underneath it (see nextGroupTotal).
  const target = nextGroupTotal({ postedTotal: group.postedTotal, billSumBefore: group.billSum, billSumAfter });
  const weights = group.shares.map((share) => (share.billId === updated.id ? ownTotal : share.weight));
  const amounts = apportionByWeight(weights, target);

  for (let i = 0; i < group.shares.length; i++) {
    const share = group.shares[i];
    const isSelf = share.billId === updated.id;
    if (!isSelf && round2(share.amount) === round2(amounts[i])) continue;
    await supabase
      .from("bill_pass_register")
      .update(isSelf ? { ...meta, total_amt: amounts[i] } : { total_amt: amounts[i] })
      .eq("id", share.mirrorId);
  }
}

export async function updatePurchaseBill(_prev: DocEditState, formData: FormData): Promise<DocEditState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const id = str(formData, "id");
  if (!id) return { error: "Missing Purchase Bill.", success: false };
  // 2026-08-12 (round 11 security review): every sibling update/delete pair
  // in this file (Credit Note, Debit Note, Washing Entry, Internal Invoice)
  // verifies company access before writing; this one previously didn't.
  // 2026-08-17: purchase_bills now has its own company_id column (see
  // savePurchaseBillCore's comment above) — for a bill WITH an order, the
  // order's own company is still the source of truth (unchanged, in case
  // the two ever drift); for an orderless general-stock bill, company_id
  // itself is the only source, so it's checked directly.
  // 2026-10-21 — full BEFORE snapshot: the edit history needs every audited
  // field's old value, not just the company/order columns this check used to
  // read. Same row, same round-trip.
  const { data: existingBill } = await supabase
    .from("purchase_bills")
    .select(
      "id, order_id, company_id, vendor_party_id, vendor_invoice_no, vendor_invoice_date, qty, sq_feet, qty_unit, work_description, unit_rate, gst_rate_pct, gst_type, round_off_amt"
    )
    .eq("id", id)
    .single();
  if (!existingBill) return { error: "Purchase Bill not found.", success: false };
  if (existingBill.order_id) {
    const { data: order } = await supabase.from("orders").select("company_id").eq("id", existingBill.order_id).single();
    if (!order || !employee.companyIds.includes(order.company_id)) {
      return { error: "You don't have access to this bill's company.", success: false };
    }
  } else if (!existingBill.company_id || !employee.companyIds.includes(existingBill.company_id)) {
    return { error: "You don't have access to this bill's company.", success: false };
  }
  const vendorPartyId = str(formData, "vendor_party_id");
  const vendorInvoiceNo = str(formData, "vendor_invoice_no");
  if (!vendorPartyId) return { error: "Select a vendor party.", success: false };
  if (!vendorInvoiceNo) return { error: "Vendor Invoice No. is required.", success: false };

  // 2026-10-20 — same "No GST = 0, never NULL" rule as savePurchaseBillCore
  // (see its comment / db/2026-10-20-purchase-bill-no-gst-and-audit.sql), so
  // re-saving an edited item can never reintroduce the phantom 5%.
  const rawGstRate = strOrNull(formData, "gst_rate_pct");
  const gstRatePct = rawGstRate && Number(rawGstRate) > 0 ? Number(rawGstRate) : 0;

  // 2026-11-05 — an edited line may carry dimensions; the area/unit/rate are
  // then re-derived here, exactly like creation, never trusted from the form.
  const measurement = measurementFromForm(formData);
  const qtyValue = numOrZero(formData, "qty") || 1;
  let sqFeetValue = numOrZero(formData, "sq_feet");
  let qtyUnitValue = qtyUnitUnion(str(formData, "qty_unit") || "FT");
  let unitRateValue = numOrZero(formData, "unit_rate");
  let measurementColumns: Record<string, number | string> = {};
  if (measurement) {
    const measured = purchaseMeasurementColumns(measurement, qtyValue);
    if (measured.error !== null) return { error: measured.error, success: false };
    sqFeetValue = measured.sqFeet;
    qtyUnitValue = measured.qtyUnit;
    unitRateValue = measured.unitRate;
    measurementColumns = measured.columns;
  }

  const nextValues = {
    vendor_party_id: vendorPartyId,
    vendor_invoice_no: vendorInvoiceNo,
    vendor_invoice_date: strOrNull(formData, "vendor_invoice_date"),
    qty: qtyValue,
    sq_feet: sqFeetValue,
    qty_unit: qtyUnitValue,
    work_description: strOrNull(formData, "work_description"),
    unit_rate: unitRateValue,
    gst_rate_pct: gstRatePct,
    gst_type: gstRatePct > 0 ? gstTypeUnion(strOrNull(formData, "gst_type")) : null,
    round_off_amt: numOrZero(formData, "round_off_amt"),
  };

  // 2026-10-24b — as-billed mode travels with the edit too; tolerant of the
  // migration not being run yet (retried without it below).
  const sizeMode = str(formData, "size_mode") === "as_billed" ? ("as_billed" as const) : ("area" as const);

  // 2026-11-25 — snapshot the invoice group BEFORE the write. The re-split
  // below needs the pre-edit bill total to tell a group that was in step with
  // its bills from one that was already drifted (see nextGroupTotal).
  const groupBeforeEdit = await loadPurchaseBillGroupShares(supabase, existingBill);

  let { data: updated, error } = await supabase
    .from("purchase_bills")
    .update({ ...nextValues, ...measurementColumns, size_mode: sizeMode })
    .eq("id", id)
    .select("id, vendor_party_id, vendor_invoice_no, vendor_invoice_date, g_total_plus_gst, total_amount")
    .single();
  if (error && /size_mode/i.test(error.message)) {
    ({ data: updated, error } = await supabase
      .from("purchase_bills")
      .update({ ...nextValues, ...measurementColumns })
      .eq("id", id)
      .select("id, vendor_party_id, vendor_invoice_no, vendor_invoice_date, g_total_plus_gst, total_amount")
      .single());
  }
  // Pending measurement migration: the edit still saves the engine-derived
  // area/rate, just without the extra detail columns.
  if (error && /(length_value|length_unit|width_value|width_unit|area_value|area_display_unit|rate_input_value|rate_input_unit|measurement_precision|measurement_rounding)/i.test(error.message)) {
    ({ data: updated, error } = await supabase
      .from("purchase_bills")
      .update({ ...nextValues, size_mode: sizeMode })
      .eq("id", id)
      .select("id, vendor_party_id, vendor_invoice_no, vendor_invoice_date, g_total_plus_gst, total_amount")
      .single());
  }

  if (error) {
    const msg = error.message.includes("duplicate key") ? "This vendor already has a bill with that invoice number." : error.message;
    return { error: msg, success: false };
  }

  // 2026-08-18 / 2026-11-25 — "why to cannot update": an edited Purchase Bill
  // must still reach Bill Payment, but through the INVOICE, not one row. The
  // ledger rows are proportional shares of the invoice total, so writing this
  // item's own g_total into its row would move the group's payable and leave
  // every sibling share stale. syncPurchaseBillLedgerShares re-splits the whole
  // group instead: a group in step with its bills follows the edit, a group
  // already out of step keeps its reviewed total and only the shares move.
  // Missing mirror row (the invoice was never in Finance) is not an error.
  if (updated) {
    await syncPurchaseBillLedgerShares(supabase, updated, groupBeforeEdit);
  }

  // 2026-10-21 — "edit history list admin ko poori chain dikhegi (kab kisne
  // kya badla)". Only the fields that actually MOVED are written, so the
  // History panel reads as a real diff instead of repeating the whole row on
  // every save. Logged AFTER the write (logAudit's contract).
  const changes = purchaseBillChanges(existingBill as unknown as Record<string, unknown>, nextValues);
  if (Object.keys(changes).length > 0) {
    await logAudit(supabase, {
      companyId: existingBill.company_id,
      employeeId: employee.id,
      employeeName: employee.name,
      action: "purchase_bill.updated",
      entityType: "purchase_bill",
      entityId: id,
      entityLabel: updated?.vendor_invoice_no ?? existingBill.vendor_invoice_no,
      changes,
    });
  }

  revalidatePath("/dashboard/documents");
  revalidatePath("/dashboard/bill-payment");
  return { error: null, success: true };
}

// =============================================================================
// PURCHASE BILL — edit history (2026-10-21).
//
// "abhi timestamps hain (...) par kaun unka nahi": created_at/updated_at only
// say WHEN. The chain of WHO changed WHAT lives in audit_log (written by
// savePurchaseBillCore / updatePurchaseBill / deletePurchaseBill); this is the
// Admin-only read side, scoped to the rows of ONE vendor invoice so the
// Document Entry list can show a single History panel per invoice.
//
// Gated on permissions_admin, the same capability that already reveals the
// entry/updated stamps in that list (page.tsx's canSeeAudit) — an employee who
// can enter bills does not automatically get to read other people's changes.
// =============================================================================
export type PurchaseBillHistoryEntry = {
  id: string;
  action: string;
  employee_name: string;
  created_at: string;
  changes: Record<string, unknown> | null;
};

export async function getPurchaseBillHistory(
  billIds: string[]
): Promise<{ error: string | null; entries: PurchaseBillHistoryEntry[] }> {
  await requireCapability("permissions_admin");
  const supabase = createServiceRoleClient();

  // Bounded on purpose: one invoice is a handful of rows, and an unbounded
  // client-supplied id list would let this read the whole table.
  const ids = billIds.filter((v): v is string => typeof v === "string" && v.length > 0).slice(0, 60);
  if (ids.length === 0) return { error: null, entries: [] };

  const { data, error } = await supabase
    .from("audit_log")
    .select("id, action, employee_name, created_at, changes")
    .eq("entity_type", "purchase_bill")
    .in("entity_id", ids)
    .order("created_at", { ascending: false })
    .limit(120);

  if (error) {
    // Missing audit_log table = db/2026-08-24-audit-log.sql not run. Say which
    // file instead of a raw PostgREST message — this panel is exactly where an
    // Admin is trying to find that out.
    const message = /audit_log/i.test(error.message)
      ? "The audit_log table is missing — run db/2026-08-24-audit-log.sql first (see the Schema Status card)."
      : error.message;
    return { error: message, entries: [] };
  }

  return {
    error: null,
    entries: (data ?? []).map((r) => ({
      id: r.id,
      action: r.action,
      employee_name: r.employee_name,
      created_at: r.created_at,
      changes: (r.changes ?? null) as Record<string, unknown> | null,
    })),
  };
}

export async function deletePurchaseBill(id: string): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();
  // 2026-08-12 (round 11 security review): see updatePurchaseBill's identical comment above.
  const { data: existingBill } = await supabase.from("purchase_bills").select("id, order_id, vendor_invoice_no").eq("id", id).single();
  if (!existingBill) return { error: "Purchase Bill not found.", success: false };
  let companyId: string | null = null;
  if (existingBill.order_id) {
    const { data: order } = await supabase.from("orders").select("company_id").eq("id", existingBill.order_id).single();
    if (!order || !employee.companyIds.includes(order.company_id)) {
      return { error: "You don't have access to this bill's company.", success: false };
    }
    companyId = order.company_id;
  }

  // 2026-08-26 — "koi entry delete kar de to jaha jaha reflect hui hai
  // vaha se automatic hat jaye": deleting a Purchase Bill left its
  // auto-mirrored bill_pass_register row (source='purchase_bill',
  // savePurchaseBillCore) behind untouched — the bill vanished from
  // Documents but kept showing in Bill Payment / Party Ledger forever,
  // pointing at a purchase_bills row that no longer existed. updatePurchaseBill
  // already re-syncs this mirror on EDIT (2026-08-18 fix); delete never got
  // the equivalent fix until now.
  //
  // Not a blind cascade, though: bill_pass_register_payments references
  // this mirror ON DELETE CASCADE, and there is no UI anywhere in this app
  // to remove a recorded payment — so if money has actually been paid
  // against this bill, silently deleting the mirror would silently erase
  // real payment history with it. That case blocks instead, same
  // "unlink first" convention deleteCreditNote already uses for its own
  // bill_pass_register link — except here there's genuinely nothing to
  // unlink from the UI yet, so the message says so plainly rather than
  // sending the user looking for a button that doesn't exist.
  const { data: mirrorRow } = await supabase
    .from("bill_pass_register")
    .select("id, total_paid")
    .eq("source", "purchase_bill")
    .eq("source_id", id)
    .maybeSingle();

  if (mirrorRow) {
    const { count: paymentCount } = await supabase
      .from("bill_pass_register_payments")
      .select("id", { count: "exact", head: true })
      .eq("bill_pass_register_id", mirrorRow.id);

    if ((paymentCount ?? 0) > 0 || Number(mirrorRow.total_paid) > 0) {
      return {
        error:
          "This Purchase Bill has payment(s) already recorded against it in Bill Payment — it can't be deleted without also losing that payment history. Contact an admin to resolve the Finance entry first.",
        success: false,
      };
    }
  }

  const { error } = await supabase.from("purchase_bills").delete().eq("id", id);
  if (error) return { error: error.message, success: false };

  if (mirrorRow) {
    await supabase.from("bill_pass_register").delete().eq("id", mirrorRow.id);
  }

  await logAudit(supabase, {
    companyId,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "purchase_bill.deleted",
    entityType: "purchase_bill",
    entityId: id,
    entityLabel: existingBill.vendor_invoice_no,
  });

  revalidatePath("/dashboard/documents");
  revalidatePath("/dashboard/bill-payment");
  return { error: null, success: true };
}

// =============================================================================
// COURIER BILL (freight_bills) / DUTY & TAX BILL (duty_tax_bills) —
// invoice-level header + per-AWB assignment rows. lookupOrderForReconciliation
// is the shared PO/RF/RG-or-AWB lookup the "assign an AWB" step uses.
// =============================================================================

export type ReconciliationLookup = {
  error: string | null;
  // 2026-08-20 (order-value fix): order_value_inr added here — the
  // "Sale Amt" this lookup box shows now comes from the order itself
  // (app-computed, always populated), not dispatch_invoices.org_sale_amt_inr
  // (dead — nothing writes it post-historical-import). See freight-bills/
  // [id]/report/page.tsx's comment for the full why.
  order: { id: string; ref_no: string; company_id: string; order_value_inr: number | null } | null;
  orderShipmentId: string | null;
  dispatch: {
    awb_no: string | null;
    courier_name: string | null;
    buyer_country: string | null;
    shipping_weight_kg: number | null;
  } | null;
  // 2026-09-21: prefill/context data — the shipment's real AWB + booked
  // package weights (actual + volumetric L×W×H/5000) so the form can
  // prefill Bill/Dim weight from what we booked, and the order's sale
  // value for the shipping-% cross-check.
  shipmentAwbNo: string | null;
  bookedWeightKg: number | null;
  volumetricWeightKg: number | null;
  orderValueInr: number | null;
  alreadyAssigned: boolean;
  // 2026-09-01: what this shipment was booked for (any real courier
  // booking flow) — freight bills only (see the reconciliation migration's
  // comment on why duty bills don't get this). Surfaced in the manual
  // Assign-AWB form so the "recheck" comparison isn't PDF-import-only.
  bookedFreightAmt: number | null;
  bookedCurrency: string | null;
  bookedAmountSource: "api" | "rate_card_estimate" | "manual" | null;
};

const EMPTY_RECON: ReconciliationLookup = {
  error: null,
  order: null,
  orderShipmentId: null,
  dispatch: null,
  shipmentAwbNo: null,
  bookedWeightKg: null,
  volumetricWeightKg: null,
  orderValueInr: null,
  alreadyAssigned: false,
  bookedFreightAmt: null,
  bookedCurrency: null,
  bookedAmountSource: null,
};

// Gap 1 (2026-08-20): a courier bill is billed PER AWB, and an order can
// now have more than one (see claude/gap1-multipackage-design-2026-08-20.md)
// — so this needs to resolve a specific order_shipments row, not just an
// order. Two lookup paths:
//   - by AWB: order_shipments.awb_no is unambiguous by construction (one
//     real AWB = one order_shipments row) — resolves directly.
//   - by PO/RF/RG: unambiguous ONLY when that order has exactly one
//     shipment (true for every order today, and for any order that stays
//     single-package going forward) — auto-picks it, same zero-friction
//     behavior as before this change. An order with >1 shipment can't be
//     resolved by ref_no alone (which AWB would "PO-0001" even mean?), so
//     that case returns an error asking to search by AWB instead, rather
//     than silently guessing shipment 1.
export async function lookupOrderForReconciliation(
  query: string,
  billKind: "freight" | "duty"
): Promise<ReconciliationLookup> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const trimmed = query.trim();
  if (!trimmed) return { ...EMPTY_RECON, error: "Enter a PO/RF/RG or AWB number." };

  let orderId: string | null = null;
  let orderShipmentId: string | null = null;

  // 2026-10-22 — "AWB courier weight dimension daal diya uske baad bhi assign
  // nahi hota". Two dead ends lived here:
  //
  //   1. `.ilike("awb_no", trimmed).maybeSingle()` — when the same AWB sits on
  //      two shipment rows (the order page's manual shipping form used to
  //      create a fresh shipment on every save — see
  //      orders/[id]/shipping-actions.ts), maybeSingle() errors out and gives
  //      `data: null`, i.e. "No order found" for an AWB that is visibly on
  //      file. limit(2) + lowest shipment_no keeps it working.
  //   2. An order with more than one shipment refused the PO/RF/RG path
  //      outright. When all of those shipments carry the SAME AWB (exactly
  //      the duplicate case above) there is nothing left to choose between,
  //      so the lowest shipment_no is used; genuinely different AWBs still
  //      ask for the AWB, unchanged.
  //
  // The ref path itself also used an exact ilike + maybeSingle, so a partial
  // / duplicated ref looked like a missing order — resolveOrderByReference
  // handles that (see src/lib/orders/find-order.ts).
  const { data: awbRows } = await supabase
    .from("order_shipments")
    .select("id, order_id, awb_no, shipment_no")
    .ilike("awb_no", trimmed)
    .order("shipment_no")
    .limit(2);
  let matchedRow = (awbRows ?? [])[0] ?? null;

  // 2026-10-26 — the number on an aggregator courier's bill (Shiprocket /
  // Shipglobal / OnPoint / Delhivery) is often the FORWARDER's own reference
  // rather than the carrier AWB, saved on the same order_shipments row in
  // forwarding_no. Without this, such a bill had to be assigned by hand every
  // time. Tried only when the AWB matches nothing, so an existing AWB match is
  // never changed. See db/2026-10-26-order-shipment-forwarding-no.sql.
  if (!matchedRow) {
    const { data: fwdRows } = await supabase
      .from("order_shipments")
      .select("id, order_id, awb_no, shipment_no")
      .ilike("forwarding_no", trimmed)
      .order("shipment_no")
      .limit(2);
    matchedRow = (fwdRows ?? [])[0] ?? null;
  }
  if (matchedRow) {
    orderId = matchedRow.order_id;
    orderShipmentId = matchedRow.id;
  }

  if (!orderId) {
    const match = await resolveOrderByReference(supabase, trimmed, employee.companyIds);
    if (!match.ok) return { ...EMPTY_RECON, error: match.error };
    const { data: byRef } = await supabase
      .from("orders")
      .select("id, ref_no, company_id, order_value_inr")
      .eq("id", match.id)
      .maybeSingle();
    const { data: shipments } = await supabase
      .from("order_shipments")
      .select("id, awb_no, shipment_no")
      .eq("order_id", match.id)
      .order("shipment_no");
    if (byRef) {
      orderId = byRef.id;
      if (!shipments || shipments.length === 0) {
        // 2026-08-24: return the order (not just the error) so the caller
        // can offer an inline "add shipment" box right here instead of a
        // dead end — see createShipmentForMatch below and
        // claude/tracking-manual-match-no-shipment-gap-2026-08-24.md.
        return { ...EMPTY_RECON, order: byRef, error: `Order "${trimmed}" has no shipment/AWB entered yet — add one below.` };
      }
      const distinctAwbs = new Set(shipments.map((s) => (s.awb_no ?? "").trim().toLowerCase()).filter(Boolean));
      if (shipments.length > 1 && distinctAwbs.size > 1) {
        return { ...EMPTY_RECON, error: `Order "${trimmed}" has ${shipments.length} shipments/AWBs — search by AWB instead to pick the specific one.` };
      }
      orderShipmentId = shipments[0].id;
    }
  }

  if (!orderId || !orderShipmentId) return { ...EMPTY_RECON, error: `No order found for "${trimmed}".` };

  const { data: order } = await supabase.from("orders").select("id, ref_no, company_id, order_value_inr").eq("id", orderId).maybeSingle();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return { ...EMPTY_RECON, error: `No order found for "${trimmed}".` };
  }

  // 2026-09-21: the shipment's own AWB + its packages' booked weights —
  // the AWB column on the bill belongs to THIS row (order-level
  // dispatch_invoices.awb_no is a stale order-level summary), and Bill/Dim
  // weight prefill comes from what we actually booked.
  const { data: shipmentRow } = await supabase
    .from("order_shipments")
    .select("awb_no")
    .eq("id", orderShipmentId)
    .maybeSingle();
  const { data: shipmentPackages } = await supabase
    .from("order_packages")
    .select("weight_kg, volumetric_weight")
    .eq("order_shipment_id", orderShipmentId);
  const bookedWeightKg = (shipmentPackages ?? []).reduce((sum, p) => sum + (p.weight_kg != null ? Number(p.weight_kg) : 0), 0) || null;
  const volumetricWeightKg = (shipmentPackages ?? []).reduce((sum, p) => sum + (p.volumetric_weight != null ? Number(p.volumetric_weight) : 0), 0) || null;

  const { data: dispatch } = await supabase
    .from("dispatch_invoices")
    .select("awb_no, courier_name, buyer_country, shipping_weight_kg")
    .eq("order_id", order.id)
    .maybeSingle();

  const table = billKind === "freight" ? "freight_bill_awb_assignments" : "duty_bill_awb_assignments";
  const { data: existing } = await supabase.from(table).select("id").eq("order_shipment_id", orderShipmentId).maybeSingle();

  let bookedFreightAmt: number | null = null;
  let bookedCurrency: string | null = null;
  let bookedAmountSource: "api" | "rate_card_estimate" | "manual" | null = null;
  if (billKind === "freight") {
    const { data: shipmentRow } = await supabase
      .from("order_shipments")
      .select("booked_freight_amt, booked_currency, booked_amount_source")
      .eq("id", orderShipmentId)
      .maybeSingle();
    bookedFreightAmt = shipmentRow?.booked_freight_amt ?? null;
    bookedCurrency = shipmentRow?.booked_currency ?? null;
    // booked_amount_source is a plain `text` column (no DB-level enum), so
    // database.ts types it as bare `string`; cast to the local literal union.
    bookedAmountSource = (shipmentRow?.booked_amount_source ?? null) as "api" | "rate_card_estimate" | "manual" | null;
  }

  return {
    error: null,
    order,
    orderShipmentId,
    dispatch: dispatch ?? null,
    shipmentAwbNo: shipmentRow?.awb_no ?? null,
    bookedWeightKg,
    volumetricWeightKg,
    orderValueInr: order.order_value_inr != null ? Number(order.order_value_inr) : null,
    alreadyAssigned: !!existing,
    bookedFreightAmt,
    bookedCurrency,
    bookedAmountSource,
  };
}

export type CreateShipmentResult = { error: string | null; orderShipmentId: string | null };

/**
 * 2026-08-24: inline "add shipment/AWB" escape hatch for the Courier Bill /
 * Duty & Tax Bill manual-match screens (hand-entry AssignAwbForm and the
 * PDF-upload FixMatchBox). Gap 1 (2026-08-20) made
 * lookupOrderForReconciliation require an existing order_shipments row
 * before a bill can be matched to an order, but the only way to create
 * that row was a separate, unlinked page (Order Shipments & Packages) —
 * confirmed to be the root cause behind the user's "manual ka option nahi
 * hai" report (see claude/tracking-manual-match-no-shipment-gap-2026-08-24.md).
 * This lets staff create the shipment right here instead. Deliberately
 * minimal (Shipment No / AWB / Courier only) — full package/weight detail
 * is still entered via Order Shipments & Packages.
 */
export async function createShipmentForMatch(_prev: CreateShipmentResult, formData: FormData): Promise<CreateShipmentResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const orderId = str(formData, "order_id");
  const shipmentNoRaw = str(formData, "shipment_no");
  const shipmentNo = shipmentNoRaw ? parseInt(shipmentNoRaw, 10) : 1;
  if (!orderId) return { error: "Missing order.", orderShipmentId: null };
  if (!Number.isInteger(shipmentNo) || shipmentNo < 1) {
    return { error: "Shipment No. must be a positive whole number.", orderShipmentId: null };
  }

  const { data: order } = await supabase.from("orders").select("id, company_id").eq("id", orderId).maybeSingle();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return { error: "That order is not accessible — look it up again.", orderShipmentId: null };
  }

  const { data, error } = await supabase
    .from("order_shipments")
    .upsert(
      {
        order_id: orderId,
        shipment_no: shipmentNo,
        awb_no: strOrNull(formData, "awb_no"),
        courier_name: strOrNull(formData, "courier_name"),
        created_by_employee_id: employee.id,
      },
      { onConflict: "order_id,shipment_no" }
    )
    .select("id")
    .single();
  if (error || !data) return { error: error?.message ?? "Could not save shipment.", orderShipmentId: null };

  await resyncDispatchSummary(supabase, orderId);
  revalidatePath("/dashboard/order-packages");
  revalidatePath("/dashboard/orders");
  revalidatePath("/dashboard/documents");
  return { error: null, orderShipmentId: data.id };
}

type FreightBillParams = {
  invoiceNo: string;
  invoiceDate: string | null;
  billWeightKg: number | null;
  freightAmt: number;
  fuelAmt: number;
  otherCharges: number;
  // 2026-08-12: "shipment ke against me courier ka credit note aagya" —
  // optional (PDF-extracted and bulk-CSV bills never have these; only the
  // manual entry form below collects them), captured against THIS bill.
  creditNoteNo?: string | null;
  creditNoteDate?: string | null;
  creditNoteAmt?: number;
  /** 2026-10-24b — round-figure adjustment; net payable = gross + this. */
  roundOffAmt?: number;
  // 2026-08-17: "SABHI PARTY KE LADGER BHI NAHI BANE" — Courier Bills had no
  // vendor/party linkage at all, so a Courier Bill sent to the Finance
  // ledger could never surface under any specific party's ledger (party_id
  // stayed NULL). Optional (existing bills + PDF/CSV imports won't have
  // this filled in) — but selecting it here is what lets this bill show up
  // in that courier's Party Ledger later.
  vendorPartyId?: string | null;
};

async function saveFreightBillCore(
  supabase: ServiceClient,
  p: FreightBillParams
): Promise<{ error: string | null; id: string | null; docNo: string | null }> {
  if (!p.invoiceNo) return { error: "Invoice No. is required.", id: null, docNo: null };

  const freightBillFields = {
    invoice_no: p.invoiceNo,
    invoice_date: p.invoiceDate,
    bill_weight_kg: p.billWeightKg,
    freight_amt: p.freightAmt,
    fuel_amt: p.fuelAmt,
    other_charges: p.otherCharges,
    credit_note_no: p.creditNoteNo ?? null,
    credit_note_date: p.creditNoteDate ?? null,
    credit_note_amt: p.creditNoteAmt ?? 0,
    vendor_party_id: p.vendorPartyId ?? null,
  };
  let { data, error } = await supabase
    .from("freight_bills")
    .insert({ ...freightBillFields, round_off_amt: p.roundOffAmt ?? 0 })
    .select("id, invoice_no")
    .single();
  // A pending migration must never block a real bill: retry without it.
  if (error && /round_off_amt/i.test(error.message)) {
    ({ data, error } = await supabase.from("freight_bills").insert(freightBillFields).select("id, invoice_no").single());
  }

  if (error || !data) {
    const msg = error?.message.includes("duplicate key") ? "A Courier Bill with that Invoice No. already exists." : error?.message;
    return { error: `Failed to save Courier Bill: ${msg ?? "unknown error"}`, id: null, docNo: null };
  }
  return { error: null, id: data.id, docNo: data.invoice_no };
}

export async function saveFreightBill(_prev: DocFormState, formData: FormData): Promise<DocFormState> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const result = await saveFreightBillCore(supabase, {
    invoiceNo: str(formData, "invoice_no"),
    invoiceDate: strOrNull(formData, "invoice_date"),
    billWeightKg: numOrNull(formData, "bill_weight_kg"),
    freightAmt: numOrZero(formData, "freight_amt"),
    fuelAmt: numOrZero(formData, "fuel_amt"),
    otherCharges: numOrZero(formData, "other_charges"),
    creditNoteNo: strOrNull(formData, "credit_note_no"),
    creditNoteDate: strOrNull(formData, "credit_note_date"),
    creditNoteAmt: numOrZero(formData, "credit_note_amt"),
    roundOffAmt: numOrZero(formData, "round_off_amt"),
    vendorPartyId: strOrNull(formData, "vendor_party_id"),
  });

  if (result.error) return initialFail(result.error);
  revalidatePath("/dashboard/documents");
  return { error: null, success: { id: result.id!, docNo: result.docNo ?? "" } };
}

/**
 * 2026-08-17 (round 1): "purane bills me edit option bana do" — narrowly
 * scoped to vendor/party at the time, since that was the one brand-new
 * column with no way to backfill it. Superseded by updateFreightBillDetails
 * below (2026-08-17 round 2 — "SABHI PARKAR KE BILL" edit option), which
 * covers this plus every other field. Left in place, unused, rather than
 * deleted — no functional reason to remove a working action.
 */
export async function updateFreightBillVendor(_prev: SimpleResult, formData: FormData): Promise<SimpleResult> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const freightBillId = str(formData, "freight_bill_id");
  const vendorPartyId = strOrNull(formData, "vendor_party_id");
  if (!freightBillId) return { error: "Missing Courier Bill.", success: false };

  const { error } = await supabase.from("freight_bills").update({ vendor_party_id: vendorPartyId }).eq("id", freightBillId);
  if (error) return { error: error.message, success: false };

  await supabase.from("bill_pass_register").update({ party_id: vendorPartyId }).eq("source", "freight_bill").eq("source_id", freightBillId);

  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

/**
 * 2026-08-17 (round 2): "SABHI PARKAR KE BILL" ke liye update option chahiye
 * — Courier Bill ka full header edit (invoice no/date, weight, freight/fuel/
 * other charges, whole-bill credit note, vendor) — sirf vendor tak simit
 * nahi. total_amt/gst_18pct_amt/gross_total_amt STORED generated columns
 * hain (freight_amt+fuel_amt+other_charges se), isliye wo khud recalculate
 * ho jate hain — unhe direct set nahi kiya ja sakta aur karne ki zaroorat
 * bhi nahi.
 *
 * Agar ye bill pehle se "Sent to Bill Pass Register" ho chuka hai, to
 * invoice_no/invoice_date bill_pass_register ke mirror row (source=
 * 'freight_bill') me bhi sync karte hain — vendor sync (updateFreightBillVendor)
 * jaisa hi pattern, taaki edit karne ke baad Finance ledger wala row purana
 * (stale) invoice no/date na dikhaye. total_amt jaan-bujhkar NAHI chhedte —
 * wo "Send to Finance" ke time par ek insaan ne review karke set kiya tha
 * (credit note wagera adjust karke), aur bill ke raw total se alag ho sakta
 * hai jaan-bujhkar — usi tarah jaise total_paid ko is session me payment-
 * reconciliation kaam me jaan-bujhkar nahi chheda (already-reviewed numbers
 * ko silently overwrite karna galat data bana sakta hai).
 *
 * 2026-09-30 — "nykome invoice no 276437655 me ek credit note adjust kiya
 * hai jo awb no 876499947613 ke against me aaya hai lekin abhi tak ladger
 * me reflect nahi hua kyu": ek cheez is "reviewed total" rule mein badal
 * gayi jab bill finance me ja chuka tha — COURIER CREDIT NOTE ka amount.
 * Ledger ka total_amt net-of-CN reviewed figure hai (send form ka default
 * gross − CN), to CN baad me badalne par payable ka pura hisab hil jata
 * hai — lekin mirror sync sirf invoice_no/date/vendor lekar gaya tha, CN
 * nahi, isliye Party Ledger/Bill Payment kabhi nahi badle. Ab CN ke delta
 * ko ledger total par apply karte hain: total_amt += (purana CN − naya
 * CN). Ye DELTA hai, overwrite nahi — send ke waqt kiya gaya koi bhi
 * manual review adjustment preserve hota hai, sirf CN ka farak jodta hai
 * (CN badha → total ghatta; CN hataya → total wapas badhta). AWB-level
 * notes (freight_bill_awb_assignments ka CN/DN) jaan-bujhkar sync NAHI
 * hote — wo reconciliation/P&L netting ki apni alag layer hai aur bill-
 * level CN ke saath same credit do baar katne ka risk hota hai.
 */
export async function updateFreightBillDetails(_prev: SimpleResult, formData: FormData): Promise<SimpleResult> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const freightBillId = str(formData, "freight_bill_id");
  if (!freightBillId) return { error: "Missing Courier Bill.", success: false };
  const invoiceNo = str(formData, "invoice_no");
  if (!invoiceNo) return { error: "Invoice No. is required.", success: false };
  const invoiceDate = strOrNull(formData, "invoice_date");
  const vendorPartyId = strOrNull(formData, "vendor_party_id");
  const newCnAmt = numOrZero(formData, "credit_note_amt");
  const newFreightAmt = numOrZero(formData, "freight_amt");
  const newFuelAmt = numOrZero(formData, "fuel_amt");
  const newOtherCharges = numOrZero(formData, "other_charges");
  const newRoundOffAmt = numOrZero(formData, "round_off_amt");

  const { data: prevBill } = await supabase
    .from("freight_bills")
    .select("credit_note_amt, round_off_amt, freight_amt, fuel_amt, other_charges")
    .eq("id", freightBillId)
    .maybeSingle();
  const prevCnAmt = Number(prevBill?.credit_note_amt ?? 0);
  const prevRoundOffAmt = Number(prevBill?.round_off_amt ?? 0);
  // gross_total_amt is a GENERATED column ((freight + fuel + other) × 1.18),
  // so the same formula gives the before/after figure to diff against.
  const prevGross = (Number(prevBill?.freight_amt ?? 0) + Number(prevBill?.fuel_amt ?? 0) + Number(prevBill?.other_charges ?? 0)) * 1.18;
  const newGross = (newFreightAmt + newFuelAmt + newOtherCharges) * 1.18;

  const { error } = await supabase
    .from("freight_bills")
    .update({
      invoice_no: invoiceNo,
      invoice_date: invoiceDate,
      bill_weight_kg: numOrNull(formData, "bill_weight_kg"),
      freight_amt: newFreightAmt,
      fuel_amt: newFuelAmt,
      other_charges: newOtherCharges,
      credit_note_no: strOrNull(formData, "credit_note_no"),
      credit_note_date: strOrNull(formData, "credit_note_date"),
      credit_note_amt: newCnAmt,
      round_off_amt: newRoundOffAmt,
      vendor_party_id: vendorPartyId,
    })
    .eq("id", freightBillId);
  if (error) {
    const msg = error.message.includes("duplicate key") ? "A Courier Bill with that Invoice No. already exists." : error.message;
    return { error: msg, success: false };
  }

  const { data: mirror } = await supabase
    .from("bill_pass_register")
    .select("id, total_amt")
    .eq("source", "freight_bill")
    .eq("source_id", freightBillId)
    .maybeSingle();
  await supabase
    .from("bill_pass_register")
    .update({ party_id: vendorPartyId, vendor_invoice_no: invoiceNo, invoice_date: invoiceDate, invoice_recv_date: invoiceDate })
    .eq("source", "freight_bill")
    .eq("source_id", freightBillId);

  // 2026-09-30 — CN delta → ledger total; 2026-10-28e — the same delta rule
  // now also carries the bill's gross change and its round-off change, which
  // is what the user reported as "round off ledger me update nahi ho rahi".
  // All three are signed deltas on the reviewed total, never an overwrite.
  // (bpr.credit_note_amt stays untouched: the ledger total already nets the
  // CN, writing it there too would double-reduce balance_due.)
  if (mirror) {
    const delta = Math.round((((newGross - prevGross) + (newRoundOffAmt - prevRoundOffAmt)) + (prevCnAmt - newCnAmt)) * 100) / 100;
    const syncError = await applyBillLedgerDelta(supabase, "freight_bill", freightBillId, delta);
    if (syncError) {
      return { error: `Bill saved, but the Finance ledger could not be updated: ${syncError}`, success: false };
    }
  }

  revalidatePath("/dashboard/documents");
  revalidatePath("/dashboard/bill-payment");
  return { error: null, success: true };
}

/**
 * 2026-10-28e — "abhi mene ki hai to vo report me ledger me kahi update nhi
 * hori": bills that were sent to Finance BEFORE this round have a ledger
 * total that was frozen without their (later) round-off, and a delta-based
 * sync can't repair that on its own (editing the same round-off again is a
 * zero delta). This recomputes the bill's CURRENT payable and writes it to
 * the existing ledger row — an explicit, user-clicked re-sync, never an
 * automatic overwrite of a reviewed amount.
 */
export async function resyncFreightBillFinanceAmount(freightBillId: string): Promise<SimpleResult> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();
  if (!freightBillId) return { error: "Missing Courier Bill.", success: false };

  const { data: bill } = await supabase
    .from("freight_bills")
    .select("freight_amt, fuel_amt, other_charges, round_off_amt, credit_note_amt")
    .eq("id", freightBillId)
    .maybeSingle();
  if (!bill) return { error: "Courier Bill not found.", success: false };

  const { data: mirror } = await supabase
    .from("bill_pass_register")
    .select("id")
    .eq("source", "freight_bill")
    .eq("source_id", freightBillId)
    .maybeSingle();
  if (!mirror) return { error: "This Courier Bill is not in the Finance ledger yet.", success: false };

  const { data: roundRows, error: roundError } = await supabase
    .from("freight_bill_awb_assignments")
    .select("round_off_amt")
    .eq("freight_bill_id", freightBillId);
  const awbRoundOff = isMissingSchemaPiece(roundError)
    ? 0
    : (roundRows ?? []).reduce((s, r) => s + Number((r as { round_off_amt?: number | null }).round_off_amt ?? 0), 0);

  const gross = (Number(bill.freight_amt ?? 0) + Number(bill.fuel_amt ?? 0) + Number(bill.other_charges ?? 0)) * 1.18;
  const payable = Math.round((gross + Number(bill.round_off_amt ?? 0) + awbRoundOff - Number(bill.credit_note_amt ?? 0)) * 100) / 100;
  const { error } = await supabase.from("bill_pass_register").update({ total_amt: payable }).eq("id", mirror.id);
  if (error) return { error: error.message, success: false };

  revalidatePath("/dashboard/documents");
  revalidatePath("/dashboard/bill-payment");
  revalidatePath("/dashboard/parties");
  return { error: null, success: true };
}

export async function deleteFreightBill(id: string): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { data: assigned } = await supabase.from("freight_bill_awb_assignments").select("id").eq("freight_bill_id", id).limit(1).maybeSingle();
  if (assigned) return { error: "This Courier Bill has AWBs assigned to it — remove those assignments first.", success: false };
  const { data: inFinance } = await supabase.from("bill_pass_register").select("id").eq("source", "freight_bill").eq("source_id", id).limit(1).maybeSingle();
  if (inFinance) return { error: "This Courier Bill is already in the Finance ledger (Bill Pass Register) — remove that entry first.", success: false };

  const { data: bill } = await supabase.from("freight_bills").select("invoice_no").eq("id", id).maybeSingle();
  const { error } = await supabase.from("freight_bills").delete().eq("id", id);
  if (error) return { error: error.message, success: false };

  await logAudit(supabase, {
    employeeId: employee.id,
    employeeName: employee.name,
    action: "freight_bill.deleted",
    entityType: "freight_bill",
    entityId: id,
    entityLabel: bill?.invoice_no ?? null,
  });

  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

/**
 * 2026-10-29 — which Courier Bill already carries this shipment (if any), so a
 * refused double-assignment can say WHICH invoice to open rather than failing
 * with a raw constraint error.
 */
async function existingFreightBillNoForShipment(supabase: ServiceClient, orderShipmentId: string): Promise<string | null> {
  if (!orderShipmentId) return null;
  const { data } = await supabase
    .from("freight_bill_awb_assignments")
    .select("freight_bills(invoice_no)")
    .eq("order_shipment_id", orderShipmentId)
    .limit(1)
    .maybeSingle();
  const rel = (data as { freight_bills?: { invoice_no: string | null } | { invoice_no: string | null }[] | null } | null)?.freight_bills;
  const invoiceNo = Array.isArray(rel) ? rel[0]?.invoice_no ?? null : rel?.invoice_no ?? null;
  return invoiceNo;
}

export async function assignFreightAwb(_prev: DocFormState, formData: FormData): Promise<DocFormState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const freightBillId = str(formData, "freight_bill_id");
  const orderId = str(formData, "order_id");
  const orderShipmentId = str(formData, "order_shipment_id");
  if (!freightBillId) return initialFail("Missing Courier Bill.");
  if (!orderId || !orderShipmentId) return initialFail("Look up an order by PO/RF/RG or AWB first.");

  const { data: order } = await supabase.from("orders").select("id, company_id").eq("id", orderId).maybeSingle();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return initialFail("That order is not accessible — look it up again.");
  }

  // 2026-10-28e — this AWB/order's own round-off, entered at assignment time
  // ("roundoff value entry ke time hi per order honi chahiye").
  const roundOffAmt = numOrNull(formData, "round_off_amt") ?? 0;
  const payload = {
    freight_bill_id: freightBillId,
    order_id: orderId,
    order_shipment_id: orderShipmentId,
    bill_weight_kg: numOrNull(formData, "bill_weight_kg"),
    dimensional_weight_kg: numOrNull(formData, "dimensional_weight_kg"),
    difference_amt: numOrNull(formData, "difference_amt"),
    // 2026-09-01: booking-cost-vs-billed-cost recheck — see
    // db/2026-09-01-multi-courier-booking-and-freight-recon.sql.
    billed_freight_amt: numOrNull(formData, "billed_freight_amt"),
    // 2026-09-21: per-AWB charge breakup — see
    // db/2026-09-21-freight-awb-billed-charge-breakup.sql.
    billed_base_amt: numOrNull(formData, "billed_base_amt"),
    billed_fuel_amt: numOrNull(formData, "billed_fuel_amt"),
    billed_remote_amt: numOrNull(formData, "billed_remote_amt"),
    billed_other_amt: numOrNull(formData, "billed_other_amt"),
    billed_gst_amt: numOrNull(formData, "billed_gst_amt"),
    round_off_amt: roundOffAmt,
    remark: strOrNull(formData, "remark"),
  };
  // db/2026-10-28e-awb-round-off.sql may not have been run yet — the write
  // still goes through without the column (see src/lib/db/missing-column.ts).
  const { data, error } = await tolerateMissingColumn(payload, "round_off_amt", (p) =>
    supabase.from("freight_bill_awb_assignments").insert(p).select("id").single()
  );

  if (error || !data) {
    // 2026-10-29 — an AWB can only be billed once. Name the bill it is already
    // on instead of a bare "duplicate key": the realistic mistake is billing
    // the same shipment a second time (the "duplicate bill" the user kept
    // seeing), and the fix is to add it to THAT bill or remove it there first.
    let msg = error?.message;
    if (error?.message.includes("duplicate key")) {
      const alreadyOn = await existingFreightBillNoForShipment(supabase, orderShipmentId);
      msg = alreadyOn
        ? `This order/AWB is already billed on Courier Bill ${alreadyOn}. Open that bill to add more AWBs, or remove it there before billing it again — an AWB can only be billed once.`
        : "This order/AWB is already assigned to a Courier Bill (an AWB can only be billed once).";
    }
    return initialFail(`Failed to assign AWB: ${msg ?? "unknown error"}`);
  }
  // Bill already in Finance? Then this AWB's round-off must reach its row.
  const syncError = await applyBillLedgerDelta(supabase, "freight_bill", freightBillId, roundOffAmt);
  revalidatePath("/dashboard/documents");
  if (syncError) return initialFail(`AWB assigned, but the Finance ledger could not be updated: ${syncError}`);
  return { error: null, success: { id: data.id, docNo: "" } };
}

export async function deleteFreightAwbAssignment(id: string): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();
  // 2026-08-12 (round 11 security review): same assignment->order->company
  // check updateFreightAwbAssignmentNotes already does below — this delete
  // previously skipped it.
  const { data: assignment } = await supabase.from("freight_bill_awb_assignments").select("id, order_id, freight_bill_id").eq("id", id).maybeSingle();
  if (!assignment) return { error: "Assignment not found.", success: false };
  const { data: order } = await supabase.from("orders").select("company_id").eq("id", assignment.order_id).maybeSingle();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return { error: "You don't have access to this assignment's company.", success: false };
  }
  // 2026-10-28e — removing an AWB removes its round-off from the bill too, so
  // a bill already in Finance takes the same delta back off.
  const { data: roundRow, error: roundReadError } = await supabase
    .from("freight_bill_awb_assignments")
    .select("round_off_amt")
    .eq("id", id)
    .maybeSingle();
  const roundOffAmt = isMissingSchemaPiece(roundReadError) ? 0 : Number(roundRow?.round_off_amt ?? 0);
  const { error } = await supabase.from("freight_bill_awb_assignments").delete().eq("id", id);
  if (error) return { error: error.message, success: false };
  await applyBillLedgerDelta(supabase, "freight_bill", assignment.freight_bill_id, -roundOffAmt);
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

// =============================================================================
// COURIER BILL — BULK AWB ASSIGN + AWB-LEVEL NOTES + FINANCE HAND-OFF.
// 2026-08-12 (round 10): "SUPOSE KARO PICHLE MAHINE 200 SHIPMENT GAYI...
// AWB TRACKING NO KO SELECT KARNE KA OPTION HO PHIR UNKE AGAINST ME DETAIL
// DALNE KA OPTION HO" — assigning AWBs to a bill one at a time (the
// existing AssignAwbForm) doesn't scale to a real month's shipment count;
// bulkAssignFreightAwbs takes a list of PO/RF/RG-or-AWB queries + per-row
// figures and assigns them all in one submit, tolerating individual
// failures (a typo'd number in a list of 50 shouldn't block the other 49).
// =============================================================================

export type BulkAwbRow = {
  query: string; // whatever the admin typed — PO/RF/RG or AWB
  billWeightKg: number | null;
  dimensionalWeightKg: number | null;
  differenceAmt: number | null;
  remark: string | null;
  // 2026-09-21: per-AWB billed charge breakup — see
  // db/2026-09-21-freight-awb-billed-charge-breakup.sql.
  billedFreightAmt: number | null;
  billedBaseAmt: number | null;
  billedFuelAmt: number | null;
  billedRemoteAmt: number | null;
  billedGstAmt: number | null;
  /** 2026-10-28e — this row's own round-off (see db/2026-10-28e-awb-round-off.sql). */
  roundOffAmt: number | null;
};
export type BulkAwbResult = { query: string; ok: boolean; refNo: string | null; error: string | null };

export async function bulkAssignFreightAwbs(freightBillId: string, rows: BulkAwbRow[]): Promise<{ error: string | null; results: BulkAwbResult[] }> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();
  if (!freightBillId) return { error: "Missing Courier Bill.", results: [] };

  const results: BulkAwbResult[] = [];
  let roundOffTotal = 0;
  for (const row of rows) {
    const lookup = await lookupOrderForReconciliation(row.query, "freight");
    if (lookup.error || !lookup.order || !lookup.orderShipmentId) {
      results.push({ query: row.query, ok: false, refNo: null, error: lookup.error ?? "Not found." });
      continue;
    }
    if (!employee.companyIds.includes(lookup.order.company_id)) {
      results.push({ query: row.query, ok: false, refNo: lookup.order.ref_no, error: "Not accessible." });
      continue;
    }
    const payload = {
      freight_bill_id: freightBillId,
      order_id: lookup.order.id,
      order_shipment_id: lookup.orderShipmentId,
      bill_weight_kg: row.billWeightKg,
      dimensional_weight_kg: row.dimensionalWeightKg,
      difference_amt: row.differenceAmt,
      // 2026-09-21: per-AWB charge breakup — see
      // db/2026-09-21-freight-awb-billed-charge-breakup.sql.
      billed_freight_amt: row.billedFreightAmt,
      billed_base_amt: row.billedBaseAmt,
      billed_fuel_amt: row.billedFuelAmt,
      billed_remote_amt: row.billedRemoteAmt,
      billed_gst_amt: row.billedGstAmt,
      // 2026-10-28e — per-row round-off.
      round_off_amt: row.roundOffAmt ?? 0,
      remark: row.remark,
    };
    const { error } = await tolerateMissingColumn(payload, "round_off_amt", (p) =>
      supabase.from("freight_bill_awb_assignments").insert(p)
    );
    if (error) {
      let msg = error.message;
      if (error.message.includes("duplicate key")) {
        const alreadyOn = await existingFreightBillNoForShipment(supabase, lookup.orderShipmentId);
        msg = alreadyOn ? `Already billed on Courier Bill ${alreadyOn}.` : "Already assigned to a Courier Bill.";
      }
      results.push({ query: row.query, ok: false, refNo: lookup.order.ref_no, error: msg });
    } else {
      roundOffTotal += row.roundOffAmt ?? 0;
      results.push({ query: row.query, ok: true, refNo: lookup.order.ref_no, error: null });
    }
  }
  // One ledger touch for the whole batch rather than per row.
  const syncError = await applyBillLedgerDelta(supabase, "freight_bill", freightBillId, roundOffTotal);
  revalidatePath("/dashboard/documents");
  return { error: syncError ? `Assigned, but the Finance ledger could not be updated: ${syncError}` : null, results };
}

/** Attach a credit/debit note to one already-assigned AWB — "TRACKING NUMBER KE AGAINST ME AAYEGA", entered whenever the note actually arrives, not necessarily at assignment time. */
export async function updateFreightAwbAssignmentNotes(_prev: SimpleResult, formData: FormData): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();
  const id = str(formData, "id");
  if (!id) return { error: "Missing assignment.", success: false };

  const { data: assignment } = await supabase
    .from("freight_bill_awb_assignments")
    .select("id, order_id, freight_bill_id, credit_note_amt, debit_note_amt")
    .eq("id", id)
    .maybeSingle();
  if (!assignment) return { error: "Assignment not found.", success: false };
  const { data: order } = await supabase.from("orders").select("company_id").eq("id", assignment.order_id).maybeSingle();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return { error: "That AWB is not accessible.", success: false };
  }

  // 2026-09-30 — "nykome invoice no 276437655 me ek credit note adjust
  // kiya hai jo awb no 876499947613 ke against me aaya hai lekin abhi tak
  // ladger me reflect nahi hua kyu": per-AWB CN/DN notes were pure
  // annotations — the Finance ledger row never heard about them, so the
  // Party Ledger's payable never moved. Now the note's DELTA flows through
  // to the bill's ledger row: ΔCN reduces it, ΔDN raises it. The ledger
  // total is the reviewed net-of-CN figure (see sendFreightBillToFinance),
  // so only the CHANGE travels — whatever was already baked in at send
  // time is never double-counted, because a note recorded before the send
  // produces no delta here unless it is edited afterwards.
  // AWB CN = money back from the courier (payable down), AWB DN = the
  // courier re-charging (payable back up).
  const newCnAmt = numOrNull(formData, "credit_note_amt");
  const newDnAmt = numOrNull(formData, "debit_note_amt");
  const deltaCn = Math.round(((newCnAmt ?? 0) - Number(assignment.credit_note_amt ?? 0)) * 100) / 100;
  const deltaDn = Math.round(((newDnAmt ?? 0) - Number(assignment.debit_note_amt ?? 0)) * 100) / 100;

  // 2026-10-28e — this AWB's round-off is editable here too (same "+"/"−"
  // rule as at assignment time). Read the stored value first so only the
  // CHANGE reaches the bill's Finance row; the column may not exist yet.
  const { data: roundRow, error: roundReadError } = await supabase
    .from("freight_bill_awb_assignments")
    .select("round_off_amt")
    .eq("id", id)
    .maybeSingle();
  const prevRoundOffAmt = isMissingSchemaPiece(roundReadError) ? 0 : Number(roundRow?.round_off_amt ?? 0);
  const submittedRound = formData.get("round_off_amt");
  const newRoundOffAmt = submittedRound == null || submittedRound === "" ? prevRoundOffAmt : numOrZero(formData, "round_off_amt");
  const deltaRoundOff = Math.round((newRoundOffAmt - prevRoundOffAmt) * 100) / 100;

  const updatePayload = {
    credit_note_no: strOrNull(formData, "credit_note_no"),
    credit_note_date: strOrNull(formData, "credit_note_date"),
    credit_note_amt: newCnAmt,
    debit_note_no: strOrNull(formData, "debit_note_no"),
    debit_note_date: strOrNull(formData, "debit_note_date"),
    debit_note_amt: newDnAmt,
    round_off_amt: newRoundOffAmt,
  };
  const { error } = await tolerateMissingColumn(updatePayload, "round_off_amt", (p) =>
    supabase.from("freight_bill_awb_assignments").update(p).eq("id", id)
  );
  if (error) return { error: error.message, success: false };

  if (deltaCn !== 0 || deltaDn !== 0 || deltaRoundOff !== 0) {
    const syncError = await applyBillLedgerDelta(supabase, "freight_bill", assignment.freight_bill_id, -deltaCn + deltaDn + deltaRoundOff);
    if (syncError) {
      return { error: `Note saved, but the Finance ledger could not be updated: ${syncError}`, success: false };
    }
  }

  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

/**
 * "Send to Bill Pass Register" — explicit, reviewed hand-off to Finance.
 * NOT automatic on save: freight_bills has no company_id of its own (one
 * invoice can span AWBs across all 3 companies with no stored split — see
 * schema.sql's comment on bill_pass_register), so an admin picks the
 * company and reviews the amount here rather than the app guessing a
 * split. Idempotent — a second submit for the same bill is blocked once
 * one Finance entry already exists for it.
 */
export async function sendFreightBillToFinance(_prev: SimpleResult, formData: FormData): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const freightBillId = str(formData, "freight_bill_id");
  const companyId = str(formData, "company_id");
  // 2026-10-29e — round-off is applied HERE, at the Bill Pass hand-off, same
  // as Purchase/Printing and Duty above/below: gross Amount + signed
  // round-off = what the Finance ledger is posted with.
  const totalAmt = Math.round((numOrZero(formData, "total_amt") + numOrZero(formData, "round_off_amt")) * 100) / 100;
  if (!freightBillId) return { error: "Missing Courier Bill.", success: false };
  if (!companyId || !employee.companyIds.includes(companyId)) return { error: "Select a valid company.", success: false };
  if (!totalAmt || totalAmt <= 0) return { error: "Amount (with round-off) must be a positive number.", success: false };

  const { data: existing } = await supabase
    .from("bill_pass_register")
    .select("id")
    .eq("source", "freight_bill")
    .eq("source_id", freightBillId)
    .limit(1)
    .maybeSingle();
  if (existing) return { error: "This Courier Bill has already been sent to the Finance ledger.", success: false };

  const { data: bill } = await supabase
    .from("freight_bills")
    .select("invoice_no, invoice_date, vendor_party_id")
    .eq("id", freightBillId)
    .maybeSingle();

  // 2026-09-13 — duplicate Finance entry guard (see
  // findDuplicateFinanceEntry note / DB index comment).
  // 2026-11-01 — number + date + amount must all agree; a courier reuses an
  // invoice number in another year and that is a different bill.
  {
    const dup = await findDuplicateFinanceEntry(supabase, employee.companyIds, bill?.invoice_no ?? null, {
      partyId: bill?.vendor_party_id ?? null,
      invoiceDate: bill?.invoice_date ?? null,
      totalAmt,
    });
    if (dup && !dup.sameNumberDifferentBill) {
      const where = dup.company_name ? ` in ${dup.company_name}` : "";
      return {
        error: `Duplicate entry: a bill with vendor invoice no. "${bill?.invoice_no}" of ${dup.invoice_date ?? "the same date"} for ₹${dup.amount.toFixed(2)} is already in the Finance ledger${where}. Same number + same date + same amount is one document — use “Change company” on that entry if it was booked in the wrong company, or raise a Debit Note if this is a second bill on the same PO.`,
        success: false,
      };
    }
  }

  const { data: bprData, error } = await supabase
    .from("bill_pass_register")
    .insert({
      company_id: companyId,
      invoice_type: "FREIGHT INVOICE",
      vendor_invoice_no: bill?.invoice_no ?? null,
      invoice_date: bill?.invoice_date ?? null,
      invoice_recv_date: bill?.invoice_date ?? null,
      total_amt: totalAmt,
      // 2026-08-17: carry the Courier Bill's own vendor/party through to the
      // Finance ledger — previously this stayed NULL even when the bill had
      // a vendor selected, which is why Courier Bills could never appear in
      // a Party Ledger. party_type stays "Courier" either way (still useful
      // for bills sent before a vendor was ever selected).
      party_id: bill?.vendor_party_id ?? null,
      party_type: "Courier",
      source: "freight_bill",
      source_id: freightBillId,
      remark: strOrNull(formData, "remark"),
    })
    .select("id")
    .single();
  if (error) {
    // Backstopped by uq_bill_pass_register_source — the check above has a
    // race window (two submits landing between check and insert); this
    // catches that instead of surfacing a raw constraint-violation error.
    if (error.message.includes("duplicate key")) return { error: "This Courier Bill has already been sent to the Finance ledger.", success: false };
    return { error: error.message, success: false };
  }
  // 2026-08-29 (evening) — auto-generate a Journal Voucher, same as
  // Purchase Bill above; best-effort, never blocks the send.
  if (bprData) await createJournalVoucherForBill(supabase, bprData.id);
  // 2026-10-12 — courier wallet auto-settle: the newly-passed bill joins the
  // queue. If this (company, courier party) already has prepaid balance,
  // consume it oldest-first right now (see auto-settle.ts for the rules).
  // Best-effort, exactly like the JV call above — a wallet problem never
  // blocks the Finance hand-off; the bill simply stays in the queue for the
  // next recharge to pick up.
  if (bprData && bill?.vendor_party_id) {
    await autoSettleWalletBills(supabase, {
      companyId,
      partyId: bill.vendor_party_id,
      employeeId: employee.id,
    });
  }
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

type DutyBillParams = {
  invoiceNo: string;
  invoiceDate: string | null;
  dutyTaxAmtUsd: number | null;
  dutyTaxAmtInr: number;
  gst18pctAmt: number;
  // 2026-08-12: same courier-credit-note capture as FreightBillParams above.
  creditNoteNo?: string | null;
  creditNoteDate?: string | null;
  creditNoteAmt?: number;
  /** 2026-10-24b — round-figure adjustment; net payable = gross + this. */
  roundOffAmt?: number;
  // 2026-08-12 (round 10): manual bottom-summary fields off the real Duty
  // Tax Bill document — see schema.sql's comment on these columns.
  disbursementFee?: number;
  courierDutyChargesAdj?: number;
  totalPayableAmt?: number | null;
  // 2026-08-17: same optional vendor/party linkage as FreightBillParams
  // above, for the same Party Ledger reason.
  vendorPartyId?: string | null;
};

async function saveDutyBillCore(
  supabase: ServiceClient,
  p: DutyBillParams
): Promise<{ error: string | null; id: string | null; docNo: string | null }> {
  if (!p.invoiceNo) return { error: "Invoice No. is required.", id: null, docNo: null };

  const dutyBillFields = {
    invoice_no: p.invoiceNo,
    invoice_date: p.invoiceDate,
    duty_tax_amt_usd: p.dutyTaxAmtUsd,
    duty_tax_amt_inr: p.dutyTaxAmtInr,
    gst_18pct_amt: p.gst18pctAmt,
    credit_note_no: p.creditNoteNo ?? null,
    credit_note_date: p.creditNoteDate ?? null,
    credit_note_amt: p.creditNoteAmt ?? 0,
    disbursement_fee: p.disbursementFee ?? 0,
    courier_duty_charges_adj: p.courierDutyChargesAdj ?? 0,
    total_payable_amt: p.totalPayableAmt ?? null,
    vendor_party_id: p.vendorPartyId ?? null,
  };
  let { data, error } = await supabase
    .from("duty_tax_bills")
    .insert({ ...dutyBillFields, round_off_amt: p.roundOffAmt ?? 0 })
    .select("id, invoice_no")
    .single();
  // A pending migration must never block a real bill: retry without it.
  if (error && /round_off_amt/i.test(error.message)) {
    ({ data, error } = await supabase.from("duty_tax_bills").insert(dutyBillFields).select("id, invoice_no").single());
  }

  if (error || !data) {
    const msg = error?.message.includes("duplicate key") ? "A Duty & Tax Bill with that Invoice No. already exists." : error?.message;
    return { error: `Failed to save Duty & Tax Bill: ${msg ?? "unknown error"}`, id: null, docNo: null };
  }
  return { error: null, id: data.id, docNo: data.invoice_no };
}

export async function saveDutyBill(_prev: DocFormState, formData: FormData): Promise<DocFormState> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const result = await saveDutyBillCore(supabase, {
    invoiceNo: str(formData, "invoice_no"),
    invoiceDate: strOrNull(formData, "invoice_date"),
    dutyTaxAmtUsd: numOrNull(formData, "duty_tax_amt_usd"),
    dutyTaxAmtInr: numOrZero(formData, "duty_tax_amt_inr"),
    gst18pctAmt: numOrZero(formData, "gst_18pct_amt"),
    creditNoteNo: strOrNull(formData, "credit_note_no"),
    creditNoteDate: strOrNull(formData, "credit_note_date"),
    creditNoteAmt: numOrZero(formData, "credit_note_amt"),
    disbursementFee: numOrZero(formData, "disbursement_fee"),
    courierDutyChargesAdj: numOrZero(formData, "courier_duty_charges_adj"),
    totalPayableAmt: numOrNull(formData, "total_payable_amt"),
    roundOffAmt: numOrZero(formData, "round_off_amt"),
    vendorPartyId: strOrNull(formData, "vendor_party_id"),
  });

  if (result.error) return initialFail(result.error);
  revalidatePath("/dashboard/documents");
  return { error: null, success: { id: result.id!, docNo: result.docNo ?? "" } };
}

/**
 * 2026-08-17 (round 1): same narrowly-scoped "purane bills me edit option"
 * as updateFreightBillVendor above. Superseded by updateDutyBillDetails
 * below (round 2 — "SABHI PARKAR KE BILL"); left in place, unused.
 */
export async function updateDutyBillVendor(_prev: SimpleResult, formData: FormData): Promise<SimpleResult> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const dutyTaxBillId = str(formData, "duty_tax_bill_id");
  const vendorPartyId = strOrNull(formData, "vendor_party_id");
  if (!dutyTaxBillId) return { error: "Missing Duty & Tax Bill.", success: false };

  const { error } = await supabase.from("duty_tax_bills").update({ vendor_party_id: vendorPartyId }).eq("id", dutyTaxBillId);
  if (error) return { error: error.message, success: false };

  await supabase.from("bill_pass_register").update({ party_id: vendorPartyId }).eq("source", "duty_tax_bill").eq("source_id", dutyTaxBillId);

  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

/**
 * 2026-08-17 (round 2): full Duty & Tax Bill header edit — same reasoning
 * and same total_payable_amt-not-touched-on-mirror caveat as
 * updateFreightBillDetails above (gross_total_amt IS a generated column
 * here so it recalculates itself; total_payable_amt is NOT generated —
 * schema.sql notes real bills don't reconcile to one clean formula — so it
 * stays a plain editable field, same as at creation).
 */
export async function updateDutyBillDetails(_prev: SimpleResult, formData: FormData): Promise<SimpleResult> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const dutyTaxBillId = str(formData, "duty_tax_bill_id");
  if (!dutyTaxBillId) return { error: "Missing Duty & Tax Bill.", success: false };
  const invoiceNo = str(formData, "invoice_no");
  if (!invoiceNo) return { error: "Invoice No. is required.", success: false };
  const invoiceDate = strOrNull(formData, "invoice_date");
  const vendorPartyId = strOrNull(formData, "vendor_party_id");
  const newCnAmt = numOrZero(formData, "credit_note_amt");
  const newDutyInr = numOrZero(formData, "duty_tax_amt_inr");
  const newGstAmt = numOrZero(formData, "gst_18pct_amt");
  const newTotalPayable = numOrNull(formData, "total_payable_amt");
  const newRoundOffAmt = numOrZero(formData, "round_off_amt");

  const { data: prevBill } = await supabase
    .from("duty_tax_bills")
    .select("credit_note_amt, round_off_amt, duty_tax_amt_inr, gst_18pct_amt, total_payable_amt")
    .eq("id", dutyTaxBillId)
    .maybeSingle();
  const prevCnAmt = Number(prevBill?.credit_note_amt ?? 0);
  const prevRoundOffAmt = Number(prevBill?.round_off_amt ?? 0);
  // The amount "Send to Finance" starts from (see the send form's default):
  // the manually cleared Total Payable when present, else the generated gross.
  const prevBase = Number(
    prevBill?.total_payable_amt ?? (Number(prevBill?.duty_tax_amt_inr ?? 0) + Number(prevBill?.gst_18pct_amt ?? 0))
  );
  const newBase = newTotalPayable ?? newDutyInr + newGstAmt;

  const { error } = await supabase
    .from("duty_tax_bills")
    .update({
      invoice_no: invoiceNo,
      invoice_date: invoiceDate,
      duty_tax_amt_usd: numOrNull(formData, "duty_tax_amt_usd"),
      duty_tax_amt_inr: newDutyInr,
      gst_18pct_amt: newGstAmt,
      credit_note_no: strOrNull(formData, "credit_note_no"),
      credit_note_date: strOrNull(formData, "credit_note_date"),
      credit_note_amt: newCnAmt,
      disbursement_fee: numOrZero(formData, "disbursement_fee"),
      courier_duty_charges_adj: numOrZero(formData, "courier_duty_charges_adj"),
      total_payable_amt: newTotalPayable,
      round_off_amt: newRoundOffAmt,
      vendor_party_id: vendorPartyId,
    })
    .eq("id", dutyTaxBillId);
  if (error) {
    const msg = error.message.includes("duplicate key") ? "A Duty & Tax Bill with that Invoice No. already exists." : error.message;
    return { error: msg, success: false };
  }

  const { data: mirror } = await supabase
    .from("bill_pass_register")
    .select("id, total_amt")
    .eq("source", "duty_tax_bill")
    .eq("source_id", dutyTaxBillId)
    .maybeSingle();
  await supabase
    .from("bill_pass_register")
    .update({ party_id: vendorPartyId, vendor_invoice_no: invoiceNo, invoice_date: invoiceDate, invoice_recv_date: invoiceDate })
    .eq("source", "duty_tax_bill")
    .eq("source_id", dutyTaxBillId);

  // 2026-09-30 — same credit-note delta sync as updateFreightBillDetails;
  // 2026-10-28e — the bill's base amount and round-off change now travel the
  // same way, so a round-off entered after "Send to Finance" is no longer
  // invisible to Bill Payment / the Party Ledger.
  if (mirror) {
    const delta = Math.round((((newBase - prevBase) + (newRoundOffAmt - prevRoundOffAmt)) + (prevCnAmt - newCnAmt)) * 100) / 100;
    const syncError = await applyBillLedgerDelta(supabase, "duty_tax_bill", dutyTaxBillId, delta);
    if (syncError) {
      return { error: `Bill saved, but the Finance ledger could not be updated: ${syncError}`, success: false };
    }
  }

  revalidatePath("/dashboard/documents");
  revalidatePath("/dashboard/bill-payment");
  return { error: null, success: true };
}

/** 2026-10-28e — Duty & Tax twin of resyncFreightBillFinanceAmount above. */
export async function resyncDutyBillFinanceAmount(dutyTaxBillId: string): Promise<SimpleResult> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();
  if (!dutyTaxBillId) return { error: "Missing Duty & Tax Bill.", success: false };

  const { data: bill } = await supabase
    .from("duty_tax_bills")
    .select("duty_tax_amt_inr, gst_18pct_amt, total_payable_amt, round_off_amt, credit_note_amt")
    .eq("id", dutyTaxBillId)
    .maybeSingle();
  if (!bill) return { error: "Duty & Tax Bill not found.", success: false };

  const { data: mirror } = await supabase
    .from("bill_pass_register")
    .select("id")
    .eq("source", "duty_tax_bill")
    .eq("source_id", dutyTaxBillId)
    .maybeSingle();
  if (!mirror) return { error: "This Duty & Tax Bill is not in the Finance ledger yet.", success: false };

  const { data: roundRows, error: roundError } = await supabase
    .from("duty_bill_awb_assignments")
    .select("round_off_amt")
    .eq("duty_tax_bill_id", dutyTaxBillId);
  const awbRoundOff = isMissingSchemaPiece(roundError)
    ? 0
    : (roundRows ?? []).reduce((s, r) => s + Number((r as { round_off_amt?: number | null }).round_off_amt ?? 0), 0);

  const base = Number(bill.total_payable_amt ?? Number(bill.duty_tax_amt_inr ?? 0) + Number(bill.gst_18pct_amt ?? 0));
  const payable = Math.round((base + Number(bill.round_off_amt ?? 0) + awbRoundOff - Number(bill.credit_note_amt ?? 0)) * 100) / 100;
  const { error } = await supabase.from("bill_pass_register").update({ total_amt: payable }).eq("id", mirror.id);
  if (error) return { error: error.message, success: false };

  revalidatePath("/dashboard/documents");
  revalidatePath("/dashboard/bill-payment");
  revalidatePath("/dashboard/parties");
  return { error: null, success: true };
}

export async function deleteDutyBill(id: string): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { data: assigned } = await supabase.from("duty_bill_awb_assignments").select("id").eq("duty_tax_bill_id", id).limit(1).maybeSingle();
  if (assigned) return { error: "This Duty & Tax Bill has AWBs assigned to it — remove those assignments first.", success: false };
  const { data: inFinance } = await supabase.from("bill_pass_register").select("id").eq("source", "duty_tax_bill").eq("source_id", id).limit(1).maybeSingle();
  if (inFinance) return { error: "This Duty & Tax Bill is already in the Finance ledger (Bill Pass Register) — remove that entry first.", success: false };

  const { data: bill } = await supabase.from("duty_tax_bills").select("invoice_no").eq("id", id).maybeSingle();
  const { error } = await supabase.from("duty_tax_bills").delete().eq("id", id);
  if (error) return { error: error.message, success: false };

  await logAudit(supabase, {
    employeeId: employee.id,
    employeeName: employee.name,
    action: "duty_tax_bill.deleted",
    entityType: "duty_tax_bill",
    entityId: id,
    entityLabel: bill?.invoice_no ?? null,
  });

  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

// =============================================================================
// 2026-12-08e — "Remove from Finance and edit" on the Courier / Duty screens.
//
// Fixing a wrong courier or duty bill used to mean: note the party, walk to
// that party's Party Ledger, find the mirrored invoice there, remove it, come
// back and edit. This is the same unlink, offered on the bill itself — Admin
// only (permissions_admin, the capability the Remove-From-Finance route
// already demands) and audited as bill_pass_register.removed_from_finance with
// removed_via naming this screen, so the ledger's audit trail stays the one
// place that answers "where did this entry go?".
//
// Whole document, not one row: resolveFinanceBillRows, exactly like the other
// unlink paths, so a duty/courier mirror split by a legacy duplicate goes too.
//
// Once payments exist the unlink is refused unless the caller passes an
// explicit acknowledgement: deleting the mirror cascades to
// bill_pass_register_payments, so the same click must not wipe payment
// history. The refusal carries the count and amount back so this screen can
// show the tick box the Party Ledger shows, instead of sending the Admin away.
// =============================================================================
export type RemoveFromFinanceResult = SimpleResult & {
  /** Set when the unlink was refused because Bill Payment rows exist. */
  paymentCount?: number;
  paymentTotal?: number;
};

async function removeMirrorFromFinance(
  source: "freight_bill" | "duty_tax_bill",
  sourceId: string,
  confirmPaymentDeletion = false
): Promise<RemoveFromFinanceResult> {
  const employee = await requireCapability("permissions_admin");
  const supabase = createServiceRoleClient();
  const label = source === "freight_bill" ? "Courier Bill" : "Duty & Tax Bill";

  const { data: mirrorRows } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, source, source_id, party_id, vendor_invoice_no, invoice_date, total_paid, invoice_no")
    .eq("source", source)
    .eq("source_id", sourceId);
  if (!mirrorRows || mirrorRows.length === 0) {
    return { error: `This ${label} is not in the Finance ledger — nothing to remove.`, success: false };
  }

  const rows = await resolveFinanceBillRows(supabase, mirrorRows[0]);
  const targets = rows.filter((r) => employee.companyIds.includes(r.company_id));
  if (targets.length === 0) {
    return { error: `This ${label}'s Finance entry belongs to a company you don't have access to.`, success: false };
  }
  const targetIds = Array.from(new Set(targets.map((r) => r.id)));

  const { data: pays } = await supabase
    .from("bill_pass_register_payments")
    .select("amount")
    .in("bill_pass_register_id", targetIds);
  const paymentCount = (pays ?? []).length;
  const paymentTotal = (pays ?? []).reduce((sum, p) => sum + Number(p.amount ?? 0), 0);
  if (paymentCount > 0 && !confirmPaymentDeletion) {
    return {
      error: `This ${label} has ${paymentCount} payment${paymentCount === 1 ? "" : "s"} (₹${paymentTotal.toLocaleString("en-IN", { maximumFractionDigits: 2 })}) recorded in Bill Payment. Tick the box below to delete the payments along with the Finance entry, or cancel.`,
      success: false,
      paymentCount,
      paymentTotal,
    };
  }

  const { error } = await supabase.from("bill_pass_register").delete().in("id", targetIds);
  if (error) return { error: error.message, success: false };

  await logAudit(supabase, {
    companyId: mirrorRows[0].company_id,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "bill_pass_register.removed_from_finance",
    entityType: "bill_pass_register",
    entityId: mirrorRows[0].id,
    entityLabel: mirrorRows[0].invoice_no ?? mirrorRows[0].vendor_invoice_no ?? mirrorRows[0].id,
    changes: {
      source,
      source_id: sourceId,
      total_paid: mirrorRows[0].total_paid,
      removedBy: employee.name,
      removed_via: "documents.remove_from_finance_and_edit",
      removed_count: targetIds.length,
      removed_payment_count: paymentCount,
      removed_payment_total: paymentTotal,
      payments_confirmed: paymentCount > 0 ? confirmPaymentDeletion : false,
      removed_company_ids: Array.from(new Set(targets.map((r) => r.company_id))),
    },
  });

  revalidatePath("/dashboard/documents");
  revalidatePath("/dashboard/bill-payment");
  revalidatePath("/dashboard/parties");
  return { error: null, success: true };
}

/** 2026-12-08e — the Courier Bill screen's "Remove from Finance and edit". */
export async function removeCourierBillFromFinance(
  freightBillId: string,
  confirmPaymentDeletion = false
): Promise<RemoveFromFinanceResult> {
  if (!freightBillId) return { error: "Missing Courier Bill.", success: false };
  return removeMirrorFromFinance("freight_bill", freightBillId, confirmPaymentDeletion);
}

/** 2026-12-08e — the Duty & Tax Bill screen's "Remove from Finance and edit". */
export async function removeDutyBillFromFinance(
  dutyTaxBillId: string,
  confirmPaymentDeletion = false
): Promise<RemoveFromFinanceResult> {
  if (!dutyTaxBillId) return { error: "Missing Duty & Tax Bill.", success: false };
  return removeMirrorFromFinance("duty_tax_bill", dutyTaxBillId, confirmPaymentDeletion);
}

// 2026-12-08g — "ek baar finance register ko bhejne ke baad delete nahi kiya ja
// raha": a Purchase/Printing invoice's Finance box only offered "Change
// company" once it was posted, and the bill's own Delete refused while the
// mirror existed — so there was no way back. This is the same whole-document
// unlink the Courier / Duty cards use, for a purchase invoice: every ledger row
// of the invoice (all items, every company it was split across) goes, the
// purchase_bills rows themselves stay.
//
// Admin only (permissions_admin) and audited like the other unlink paths, and
// it refuses while Bill Payment rows exist unless the caller acknowledges them,
// exactly as the Party Ledger does.
export async function removePurchaseBillFromFinance(
  billIds: string[],
  confirmPaymentDeletion = false
): Promise<RemoveFromFinanceResult> {
  const employee = await requireCapability("permissions_admin");
  const supabase = createServiceRoleClient();
  const ids = Array.from(
    new Set((billIds ?? []).filter((v): v is string => typeof v === "string" && v.length > 0))
  ).slice(0, 60);
  if (ids.length === 0) return { error: "No invoice items to remove — refresh and retry.", success: false };

  const { data: billRows } = await supabase
    .from("purchase_bills")
    .select("id, vendor_party_id, vendor_invoice_no, vendor_invoice_date")
    .in("id", ids);
  if (!billRows || billRows.length === 0) return { error: "Purchase Bill not found.", success: false };

  // ONE invoice = ONE document: every item row of the same party + exact number
  // + date, so a half-posted invoice cannot leave rows behind in Finance.
  const invoiceItemIds = await resolvePurchaseInvoiceItemIds(supabase, billRows[0]);

  const { data: mirrorRows } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, source, source_id, party_id, vendor_invoice_no, invoice_date, total_paid, invoice_no")
    .eq("source", "purchase_bill")
    .in("source_id", invoiceItemIds);
  if (!mirrorRows || mirrorRows.length === 0) {
    return { error: "This invoice is not in the Finance ledger — nothing to remove.", success: false };
  }

  const rows = await resolveFinanceBillRows(supabase, mirrorRows[0]);
  const targets = rows.filter((r) => employee.companyIds.includes(r.company_id));
  if (targets.length === 0) {
    return { error: "This invoice's Finance entry belongs to a company you don't have access to.", success: false };
  }
  const targetIds = Array.from(new Set(targets.map((r) => r.id)));

  const { data: pays } = await supabase
    .from("bill_pass_register_payments")
    .select("amount")
    .in("bill_pass_register_id", targetIds);
  const paymentCount = (pays ?? []).length;
  const paymentTotal = (pays ?? []).reduce((sum, p) => sum + Number(p.amount ?? 0), 0);
  if (paymentCount > 0 && !confirmPaymentDeletion) {
    return {
      error: `This invoice has ${paymentCount} payment${paymentCount === 1 ? "" : "s"} (₹${paymentTotal.toLocaleString("en-IN", { maximumFractionDigits: 2 })}) recorded in Bill Payment. Tick the box below to delete the payments along with the Finance entry, or cancel.`,
      success: false,
      paymentCount,
      paymentTotal,
    };
  }

  const { error } = await supabase.from("bill_pass_register").delete().in("id", targetIds);
  if (error) return { error: error.message, success: false };

  await logAudit(supabase, {
    companyId: mirrorRows[0].company_id,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "bill_pass_register.removed_from_finance",
    entityType: "bill_pass_register",
    entityId: mirrorRows[0].id,
    entityLabel: mirrorRows[0].invoice_no ?? mirrorRows[0].vendor_invoice_no ?? mirrorRows[0].id,
    changes: {
      source: "purchase_bill",
      source_id: mirrorRows[0].source_id,
      total_paid: mirrorRows[0].total_paid,
      removedBy: employee.name,
      removed_via: "documents.purchase_bill.remove_from_finance",
      removed_count: targetIds.length,
      removed_company_ids: Array.from(new Set(targets.map((r) => r.company_id))),
      removed_payment_count: paymentCount,
      removed_payment_total: paymentTotal,
      payments_confirmed: paymentCount > 0 ? confirmPaymentDeletion : false,
    },
  });

  revalidatePath("/dashboard/documents");
  revalidatePath("/dashboard/bill-payment");
  revalidatePath("/dashboard/parties");
  return { error: null, success: true };
}

export async function assignDutyAwb(_prev: DocFormState, formData: FormData): Promise<DocFormState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const dutyTaxBillId = str(formData, "duty_tax_bill_id");
  const orderId = str(formData, "order_id");
  const orderShipmentId = str(formData, "order_shipment_id");
  if (!dutyTaxBillId) return initialFail("Missing Duty & Tax Bill.");
  if (!orderId || !orderShipmentId) return initialFail("Look up an order by PO/RF/RG or AWB first.");

  const { data: order } = await supabase.from("orders").select("id, company_id").eq("id", orderId).maybeSingle();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return initialFail("That order is not accessible — look it up again.");
  }

  // 2026-10-24b — "GST AUTO CALCULATE HO": the form's GST box is optional;
  // leaving it blank used to store null, so nothing downstream (bill card,
  // report) could total that AWB and the invoice-level GST was the only
  // figure. Saved value is now 18% of that AWB's duty when not entered.
  const dutyInr = numOrNull(formData, "duty_tax_amt_inr");
  const gstEntered = numOrNull(formData, "gst_18pct");
  // 2026-10-28e — per-AWB/order round-off, entered at assignment time.
  const roundOffAmt = numOrNull(formData, "round_off_amt") ?? 0;
  const payload = {
    duty_tax_bill_id: dutyTaxBillId,
    order_id: orderId,
    order_shipment_id: orderShipmentId,
    duty_tax_amt_usd: numOrNull(formData, "duty_tax_amt_usd"),
    duty_tax_amt_inr: dutyInr,
    other_charge: numOrNull(formData, "other_charge"),
    gst_18pct: gstEntered ?? (dutyInr != null ? Math.round(dutyInr * 18) / 100 : null),
    round_off_amt: roundOffAmt,
    remark: strOrNull(formData, "remark"),
  };
  const { data, error } = await tolerateMissingColumn(payload, "round_off_amt", (p) =>
    supabase.from("duty_bill_awb_assignments").insert(p).select("id").single()
  );

  if (error || !data) {
    const msg = error?.message.includes("duplicate key")
      ? "This order/AWB is already assigned to a Duty & Tax Bill (an AWB can only be billed once)."
      : error?.message;
    return initialFail(`Failed to assign AWB: ${msg ?? "unknown error"}`);
  }
  const syncError = await applyBillLedgerDelta(supabase, "duty_tax_bill", dutyTaxBillId, roundOffAmt);
  revalidatePath("/dashboard/documents");
  if (syncError) return initialFail(`AWB assigned, but the Finance ledger could not be updated: ${syncError}`);
  return { error: null, success: { id: data.id, docNo: "" } };
}

export async function deleteDutyAwbAssignment(id: string): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();
  // 2026-08-12 (round 11 security review): same as deleteFreightAwbAssignment above.
  const { data: assignment } = await supabase.from("duty_bill_awb_assignments").select("id, order_id, duty_tax_bill_id").eq("id", id).maybeSingle();
  if (!assignment) return { error: "Assignment not found.", success: false };
  const { data: order } = await supabase.from("orders").select("company_id").eq("id", assignment.order_id).maybeSingle();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return { error: "You don't have access to this assignment's company.", success: false };
  }
  // 2026-10-28e — same round-off take-back as the freight delete above.
  const { data: roundRow, error: roundReadError } = await supabase
    .from("duty_bill_awb_assignments")
    .select("round_off_amt")
    .eq("id", id)
    .maybeSingle();
  const roundOffAmt = isMissingSchemaPiece(roundReadError) ? 0 : Number(roundRow?.round_off_amt ?? 0);
  const { error } = await supabase.from("duty_bill_awb_assignments").delete().eq("id", id);
  if (error) return { error: error.message, success: false };
  await applyBillLedgerDelta(supabase, "duty_tax_bill", assignment.duty_tax_bill_id, -roundOffAmt);
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

// =============================================================================
// DUTY & TAX BILL — BULK AWB ASSIGN + AWB-LEVEL NOTES + FINANCE HAND-OFF.
// Same shapes/reasoning as the Courier Bill trio above.
// =============================================================================

export type BulkDutyAwbRow = {
  query: string;
  dutyTaxAmtUsd: number | null;
  dutyTaxAmtInr: number | null;
  otherCharge: number | null;
  gst18pct: number | null;
  remark: string | null;
  /** 2026-10-28e — this row's own round-off (see db/2026-10-28e-awb-round-off.sql). */
  roundOffAmt: number | null;
};

export async function bulkAssignDutyAwbs(dutyTaxBillId: string, rows: BulkDutyAwbRow[]): Promise<{ error: string | null; results: BulkAwbResult[] }> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();
  if (!dutyTaxBillId) return { error: "Missing Duty & Tax Bill.", results: [] };

  const results: BulkAwbResult[] = [];
  let roundOffTotal = 0;
  for (const row of rows) {
    const lookup = await lookupOrderForReconciliation(row.query, "duty");
    if (lookup.error || !lookup.order || !lookup.orderShipmentId) {
      results.push({ query: row.query, ok: false, refNo: null, error: lookup.error ?? "Not found." });
      continue;
    }
    if (!employee.companyIds.includes(lookup.order.company_id)) {
      results.push({ query: row.query, ok: false, refNo: lookup.order.ref_no, error: "Not accessible." });
      continue;
    }
    const payload = {
      duty_tax_bill_id: dutyTaxBillId,
      order_id: lookup.order.id,
      order_shipment_id: lookup.orderShipmentId,
      duty_tax_amt_usd: row.dutyTaxAmtUsd,
      duty_tax_amt_inr: row.dutyTaxAmtInr,
      other_charge: row.otherCharge,
      // Same blank-means-18% rule as assignDutyAwb above.
      gst_18pct: row.gst18pct ?? (row.dutyTaxAmtInr != null ? Math.round(row.dutyTaxAmtInr * 18) / 100 : null),
      round_off_amt: row.roundOffAmt ?? 0,
      remark: row.remark,
    };
    const { error } = await tolerateMissingColumn(payload, "round_off_amt", (p) =>
      supabase.from("duty_bill_awb_assignments").insert(p)
    );
    if (error) {
      const msg = error.message.includes("duplicate key") ? "Already assigned to a Duty & Tax Bill." : error.message;
      results.push({ query: row.query, ok: false, refNo: lookup.order.ref_no, error: msg });
    } else {
      roundOffTotal += row.roundOffAmt ?? 0;
      results.push({ query: row.query, ok: true, refNo: lookup.order.ref_no, error: null });
    }
  }
  const syncError = await applyBillLedgerDelta(supabase, "duty_tax_bill", dutyTaxBillId, roundOffTotal);
  revalidatePath("/dashboard/documents");
  return { error: syncError ? `Assigned, but the Finance ledger could not be updated: ${syncError}` : null, results };
}

export async function updateDutyAwbAssignmentNotes(_prev: SimpleResult, formData: FormData): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();
  const id = str(formData, "id");
  if (!id) return { error: "Missing assignment.", success: false };

  const { data: assignment } = await supabase
    .from("duty_bill_awb_assignments")
    .select("id, order_id, duty_tax_bill_id, credit_note_amt, debit_note_amt")
    .eq("id", id)
    .maybeSingle();
  if (!assignment) return { error: "Assignment not found.", success: false };
  const { data: order } = await supabase.from("orders").select("company_id").eq("id", assignment.order_id).maybeSingle();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return { error: "That AWB is not accessible.", success: false };
  }

  // 2026-09-30 — same credit/debit-note delta sync as the freight AWB
  // notes above: per-AWB notes adjust the bill's Finance ledger total by
  // their change (ΔCN down, ΔDN up), so Bill Payment and the Party
  // Ledger reflect them immediately. No delta when nothing changed — a
  // pre-send note's amount is already inside the reviewed total.
  const newCnAmt = numOrNull(formData, "credit_note_amt");
  const newDnAmt = numOrNull(formData, "debit_note_amt");
  const deltaCn = Math.round(((newCnAmt ?? 0) - Number(assignment.credit_note_amt ?? 0)) * 100) / 100;
  const deltaDn = Math.round(((newDnAmt ?? 0) - Number(assignment.debit_note_amt ?? 0)) * 100) / 100;

  // 2026-10-28e — same per-AWB round-off edit as the freight AWB form.
  const { data: roundRow, error: roundReadError } = await supabase
    .from("duty_bill_awb_assignments")
    .select("round_off_amt")
    .eq("id", id)
    .maybeSingle();
  const prevRoundOffAmt = isMissingSchemaPiece(roundReadError) ? 0 : Number(roundRow?.round_off_amt ?? 0);
  const submittedRound = formData.get("round_off_amt");
  const newRoundOffAmt = submittedRound == null || submittedRound === "" ? prevRoundOffAmt : numOrZero(formData, "round_off_amt");
  const deltaRoundOff = Math.round((newRoundOffAmt - prevRoundOffAmt) * 100) / 100;

  const updatePayload = {
    credit_note_no: strOrNull(formData, "credit_note_no"),
    credit_note_date: strOrNull(formData, "credit_note_date"),
    credit_note_amt: newCnAmt,
    debit_note_no: strOrNull(formData, "debit_note_no"),
    debit_note_date: strOrNull(formData, "debit_note_date"),
    debit_note_amt: newDnAmt,
    round_off_amt: newRoundOffAmt,
  };
  const { error } = await tolerateMissingColumn(updatePayload, "round_off_amt", (p) =>
    supabase.from("duty_bill_awb_assignments").update(p).eq("id", id)
  );
  if (error) return { error: error.message, success: false };

  if (deltaCn !== 0 || deltaDn !== 0 || deltaRoundOff !== 0) {
    const syncError = await applyBillLedgerDelta(supabase, "duty_tax_bill", assignment.duty_tax_bill_id, -deltaCn + deltaDn + deltaRoundOff);
    if (syncError) {
      return { error: `Note saved, but the Finance ledger could not be updated: ${syncError}`, success: false };
    }
  }

  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

export async function sendDutyBillToFinance(_prev: SimpleResult, formData: FormData): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const dutyTaxBillId = str(formData, "duty_tax_bill_id");
  const companyId = str(formData, "company_id");
  // 2026-10-29e — same round-off-at-Bill-Pass rule as freight above.
  const totalAmt = Math.round((numOrZero(formData, "total_amt") + numOrZero(formData, "round_off_amt")) * 100) / 100;
  if (!dutyTaxBillId) return { error: "Missing Duty & Tax Bill.", success: false };
  if (!companyId || !employee.companyIds.includes(companyId)) return { error: "Select a valid company.", success: false };
  if (!totalAmt || totalAmt <= 0) return { error: "Amount (with round-off) must be a positive number.", success: false };

  const { data: existing } = await supabase
    .from("bill_pass_register")
    .select("id")
    .eq("source", "duty_tax_bill")
    .eq("source_id", dutyTaxBillId)
    .limit(1)
    .maybeSingle();
  if (existing) return { error: "This Duty & Tax Bill has already been sent to the Finance ledger.", success: false };

  const { data: bill } = await supabase
    .from("duty_tax_bills")
    .select("invoice_no, invoice_date, vendor_party_id")
    .eq("id", dutyTaxBillId)
    .maybeSingle();

  // 2026-09-13 — duplicate Finance entry guard (same as freight above).
  // 2026-11-01 — number + date + amount must all agree (see
  // findDuplicateFinanceEntry).
  {
    const dup = await findDuplicateFinanceEntry(supabase, employee.companyIds, bill?.invoice_no ?? null, {
      partyId: bill?.vendor_party_id ?? null,
      invoiceDate: bill?.invoice_date ?? null,
      totalAmt,
    });
    if (dup && !dup.sameNumberDifferentBill) {
      const where = dup.company_name ? ` in ${dup.company_name}` : "";
      return {
        error: `Duplicate entry: a bill with vendor invoice no. "${bill?.invoice_no}" of ${dup.invoice_date ?? "the same date"} for ₹${dup.amount.toFixed(2)} is already in the Finance ledger${where}. Same number + same date + same amount is one document — use “Change company” on that entry if it was booked in the wrong company, or raise a Debit Note if this is a second bill on the same PO.`,
        success: false,
      };
    }
  }

  const { data: bprData, error } = await supabase
    .from("bill_pass_register")
    .insert({
      company_id: companyId,
      invoice_type: "DUTY TAX",
      vendor_invoice_no: bill?.invoice_no ?? null,
      invoice_date: bill?.invoice_date ?? null,
      invoice_recv_date: bill?.invoice_date ?? null,
      total_amt: totalAmt,
      // 2026-08-17: same vendor/party carry-through as sendFreightBillToFinance above.
      party_id: bill?.vendor_party_id ?? null,
      party_type: "Courier",
      source: "duty_tax_bill",
      source_id: dutyTaxBillId,
      remark: strOrNull(formData, "remark"),
    })
    .select("id")
    .single();
  if (error) {
    if (error.message.includes("duplicate key")) return { error: "This Duty & Tax Bill has already been sent to the Finance ledger.", success: false };
    return { error: error.message, success: false };
  }
  // 2026-08-29 (evening) — auto-generate a Journal Voucher, same as
  // Purchase Bill / Courier Bill above; best-effort, never blocks the send.
  if (bprData) await createJournalVoucherForBill(supabase, bprData.id);
  // 2026-10-12 — same courier wallet auto-settle as the Courier Bill send
  // above: best-effort, never blocks the send.
  if (bprData && bill?.vendor_party_id) {
    await autoSettleWalletBills(supabase, {
      companyId,
      partyId: bill.vendor_party_id,
      employeeId: employee.id,
    });
  }
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

// =============================================================================
// JOURNAL VOUCHER (JV) — 2026-08-29 (evening). User (Hindi, verbatim):
// "ek genral voutcher banega jo bhi bills honge unke liye kisi me debit
// note lagana padega to vo bhi adjustment hoyega credit note bhi
// adjustment hoyega uska bhi apna serial hoyega sath me jiska jiske sath
// JV/GRN katega uske sath link hoyega" — a JV should exist for every bill,
// its own serial number, linked back to whichever bill it belongs to.
// Follow-up (AskUserQuestion): auto-generates the instant a bill lands in
// bill_pass_register (see the 3 call sites above — savePurchaseBillCore,
// sendFreightBillToFinance, sendDutyBillToFinance — each now calls
// createJournalVoucherForBill right after its own bill_pass_register
// insert). Second follow-up: "JV no automatic ke sath sath manual option
// bhi hona chahiye" — saveJournalVoucherCore below is the manual path, its
// own Document Entry tab, optionally linked to an existing bill via the
// same PartyBillPicker UI Debit Note uses, or left unlinked entirely.
//
// See db/2026-08-29-journal-voucher.sql for the full schema-design
// rationale (why Vendor/Invoice/Debit Amount are snapshotted here but
// Passed Amount prefers a LIVE bill_pass_register.to_be_pay join when
// linked, so a JV never goes stale after a Debit/Credit Note is raised
// against its bill afterward).
// =============================================================================

/**
 * Best-effort auto-create: ONE Journal Voucher per real vendor invoice.
 *
 * 2026-08-29 (later, same evening) — user (Hindi, verbatim): "INVOICE ME JO
 * ITEM HOGA UN SABKI EK HI JV BANEGI CHAHHE PURCHASE HO, OURIOUR HO, DUTY
 * HO" — whatever items are on an invoice, they all share just ONE JV,
 * regardless of bill type. A multi-item/multi-order Purchase Bill inserts N
 * separate `bill_pass_register` rows for ONE real vendor invoice — one per
 * item/order line, each with its own qty/rate/GST (see
 * src/lib/bill-grouping.ts's header comment for why storage stays
 * per-item) — so `savePurchaseBillCore` runs, and this function gets
 * called, once per item in a loop. Without this grouping step that would
 * create N Journal Vouchers for one invoice. Resolve the full sibling
 * group with the EXACT SAME key/condition `groupBills()` already uses
 * everywhere else (Bill Payment, Approvals, Party Ledger) — source =
 * 'purchase_bill' AND a vendor_invoice_no present, grouped by (company_id,
 * party_id, vendor_invoice_no) — before checking for an existing JV or
 * computing the amount, so every item's call converges on the same one JV.
 * Courier/Duty Bill and manual Bill Pass Register rows are never grouped
 * (each already inserts exactly one row per document), so for them this is
 * just the original single-row behavior.
 *
 * Idempotent — if a JV already exists for this invoice (created by an
 * earlier call for a sibling item, a manual entry that linked to one of
 * the group's bills, or a race between two concurrent calls caught by the
 * partial unique index), returns its id instead of erroring. Returns null
 * only if the bill itself doesn't exist or the insert failed for a real
 * reason — callers at the 3 "send to Finance" sites deliberately ignore a
 * null return rather than surfacing it, since a JV is a value-add side
 * effect, not a reason to fail the underlying bill save (same philosophy
 * as those functions' own bprError handling).
 */
async function createJournalVoucherForBill(
  supabase: ServiceClient,
  billPassRegisterId: string,
  prefill?: { itemDetails?: string | null; qty?: number | null; qtyUnit?: string | null }
): Promise<string | null> {
  const { data: bill } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, party_id, vendor_invoice_no, invoice_date, invoice_type, credit_note_amt, adj_amt, source, source_id")
    .eq("id", billPassRegisterId)
    .maybeSingle();
  if (!bill) return null;

  // Resolve the invoice group — see comment above. Matches groupBills()'s
  // own isGroupable condition exactly.
  //
  // 2026-09-02 fix — "jab kisi invoice me debit kuchhua hi nahi hai to
  // ammount kyu aara hai": Debit Amount was wrongly being set to the
  // invoice's full total_amt (so it always showed a nonzero figure, even
  // for a bill with no Debit/Credit Note against it at all). Debit Amount
  // is supposed to be the amount actually adjusted against this invoice —
  // credit_note_amt (a credit note received from the vendor, adjusted
  // here) plus adj_amt (a Debit/Credit Note's cross-invoice adjustment,
  // see bill_pass_register's own column comment) — same two columns
  // to_be_pay already nets out. Zero when neither exists, matching the
  // user's own description of the field.
  let groupIds = [bill.id];
  let groupDebitAdjustment = Number(bill.credit_note_amt ?? 0) + Number(bill.adj_amt ?? 0);
  let groupItemDetails = prefill?.itemDetails ?? null;
  let groupQty = prefill?.qty ?? null;
  let groupQtyUnit = prefill?.qtyUnit ?? null;
  if (bill.source === "purchase_bill" && bill.vendor_invoice_no && bill.party_id) {
    const { data: siblings } = await supabase
      .from("bill_pass_register")
      .select("id, credit_note_amt, adj_amt, source_id")
      .eq("company_id", bill.company_id)
      .eq("party_id", bill.party_id)
      .eq("source", "purchase_bill")
      .eq("vendor_invoice_no", bill.vendor_invoice_no)
      .order("id", { ascending: true }); // deterministic — same set/order regardless of which item's call got here first
    if (siblings && siblings.length > 0) {
      groupIds = siblings.map((s) => s.id);
      groupDebitAdjustment = siblings.reduce((sum, s) => sum + Number(s.credit_note_amt ?? 0) + Number(s.adj_amt ?? 0), 0);

      const sourceIds = siblings.map((s) => s.source_id).filter((id): id is string => !!id);
      if (sourceIds.length > 0) {
        const { data: items } = await supabase
          .from("purchase_bills")
          .select("id, work_description, qty, qty_unit")
          .in("id", sourceIds);
        if (items && items.length > 0) {
          groupItemDetails = items
            .map((it) => `${it.work_description ?? "Item"} (Qty ${it.qty ?? "—"} ${it.qty_unit ?? ""})`.trim())
            .join("; ");
        }
      }
    }
  }

  // "item details me jo item hai vo aana jaruri nahi hai agar vo purchse ka
  // hai freight ka hai duty ka hai ya koi or hai" — when there's no specific
  // item to list (Courier/Duty Bill and manual entries never join back to
  // purchase_bills), fall back to the bill's own type so the column isn't
  // just blank.
  if (!groupItemDetails) groupItemDetails = bill.invoice_type ?? null;

  // "qty me us invoice me kitne item hai ya kitne awb hai" — Qty means the
  // COUNT of items on this invoice (Purchase Bill) or the count of AWBs
  // (Courier/Duty Bill), not a single item's own qty×unit (that detail
  // already lives in item_details above). Overrides whatever the caller's
  // prefill passed for these two bill types.
  if (bill.source === "purchase_bill") {
    groupQty = groupIds.length;
    groupQtyUnit = "Item";
  } else if (bill.source === "freight_bill" && bill.source_id) {
    const { count: awbCount } = await supabase
      .from("freight_bill_awb_assignments")
      .select("id", { count: "exact", head: true })
      .eq("freight_bill_id", bill.source_id);
    if (awbCount != null && awbCount > 0) {
      groupQty = awbCount;
      groupQtyUnit = "AWB";
    }
  } else if (bill.source === "duty_tax_bill" && bill.source_id) {
    const { count: awbCount } = await supabase
      .from("duty_bill_awb_assignments")
      .select("id", { count: "exact", head: true })
      .eq("duty_tax_bill_id", bill.source_id);
    if (awbCount != null && awbCount > 0) {
      groupQty = awbCount;
      groupQtyUnit = "AWB";
    }
  }

  const { data: existing } = await supabase
    .from("journal_vouchers")
    .select("id")
    .in("bill_pass_register_id", groupIds)
    .limit(1);
  if (existing && existing.length > 0) return existing[0].id;

  // Representative row the JV links to — deterministic (first id in the
  // sorted group), so a concurrent duplicate insert always collides on the
  // exact same bill_pass_register_id and gets caught by the partial unique
  // index below, regardless of which sibling's call reaches here first.
  const representativeId = groupIds[0];

  const { data, error } = await supabase
    .from("journal_vouchers")
    .insert({
      company_id: bill.company_id,
      bill_pass_register_id: representativeId,
      party_id: bill.party_id,
      vendor_invoice_no: bill.vendor_invoice_no,
      invoice_date: bill.invoice_date,
      debit_amount: groupDebitAdjustment,
      item_details: groupItemDetails,
      qty: groupQty,
      qty_unit: groupQtyUnit,
      // "perticular me vahi item vala & remark me ok" / "quility ok agr koi
      // dispute nahi ho to" — sensible defaults for an auto-generated JV
      // (previously left blank/"—" on the printed voucher). Whoever reviews
      // the bill can still edit these via the JV edit form if there
      // actually is a dispute — this is just the default, not a locked-in
      // value.
      particulars: groupItemDetails,
      qlty: "OK",
      remark: "OK",
    })
    .select("id")
    .single();

  if (error || !data) {
    // Race window between the existence check above and this insert —
    // the partial unique index on bill_pass_register_id catches it (both
    // concurrent calls resolve the same representativeId, see above).
    if (error?.message.includes("duplicate key")) {
      const { data: retry } = await supabase
        .from("journal_vouchers")
        .select("id")
        .in("bill_pass_register_id", groupIds)
        .limit(1);
      return retry?.[0]?.id ?? null;
    }
    return null;
  }
  return data.id;
}

/**
 * Lazy fallback for the "🖨 JV" link on Bill Payment rows created before
 * this feature existed (or where the eager create above somehow didn't
 * run) — looks up or creates a JV for the given bill and returns its id,
 * or null if the bill itself doesn't exist. Used by
 * journal-vouchers/by-bill/[billId]/route.ts.
 */
export async function ensureJournalVoucherForBill(billPassRegisterId: string): Promise<string | null> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();
  return createJournalVoucherForBill(supabase, billPassRegisterId);
}

type JournalVoucherParams = {
  companyId: string;
  jvDate: string;
  billPassRegisterId: string | null;
  partyId: string;
  vendorInvoiceNo: string | null;
  invoiceDate: string | null;
  debitAmount: number;
  /** 2026-10-29 — signed round-off, already folded into the stored debit_amount. */
  roundOffAmt?: number;
  passedAmount: number | null;
  itemDetails: string | null;
  qty: number | null;
  qtyUnit: string | null;
  qlty: string | null;
  particulars: string | null;
  remark: string | null;
};

async function saveJournalVoucherCore(
  employee: AuthedEmployee,
  supabase: ServiceClient,
  p: JournalVoucherParams
): Promise<{ error: string | null; id: string | null; docNo: string | null }> {
  if (!p.companyId) return { error: "Select a company.", id: null, docNo: null };
  if (!employee.companyIds.includes(p.companyId)) return { error: "You do not have access to this company.", id: null, docNo: null };
  if (!p.partyId) return { error: "Select a party (vendor).", id: null, docNo: null };
  if (!p.jvDate) return { error: "JV Date is required.", id: null, docNo: null };

  // 2026-10-29 — round_off_amt is a NEW column (db/2026-10-29-round-off-
  // all-documents.sql). Same rule as every optional column in this app: if
  // that file has not been run yet, the document must still save — the
  // round-off is simply dropped, never the whole entry.
  const payload = {
      company_id: p.companyId,
      jv_date: p.jvDate,
      bill_pass_register_id: p.billPassRegisterId,
      party_id: p.partyId,
      vendor_invoice_no: p.vendorInvoiceNo,
      invoice_date: p.invoiceDate,
      // Same rounded-net rule as Credit Note: debit_amount stores the rounded
      // figure, round_off_amt records the adjustment it includes.
      debit_amount: round2(p.debitAmount + (p.roundOffAmt ?? 0)),
      round_off_amt: p.roundOffAmt ?? 0,
      passed_amount: p.passedAmount,
      item_details: p.itemDetails,
      qty: p.qty,
      qty_unit: p.qtyUnit,
      qlty: p.qlty,
      particulars: p.particulars,
      remark: p.remark,
      created_by_employee_id: employee.id,
  };
  const { data, error } = await tolerateMissingColumn(payload, "round_off_amt", (row) =>
    supabase.from("journal_vouchers").insert(row).select("id, jv_no").single()
  );

  if (error || !data) {
    const msg = error?.message.includes("duplicate key")
      ? "This bill already has a Journal Voucher linked to it — edit that one instead, or unlink here."
      : error?.message;
    return { error: `Failed to save Journal Voucher: ${msg ?? "unknown error"}`, id: null, docNo: null };
  }
  return { error: null, id: data.id, docNo: data.jv_no ?? "" };
}

export async function saveJournalVoucher(_prev: DocFormState, formData: FormData): Promise<DocFormState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const result = await saveJournalVoucherCore(employee, supabase, {
    companyId: str(formData, "company_id"),
    jvDate: str(formData, "jv_date"),
    billPassRegisterId: strOrNull(formData, "bill_pass_register_id"),
    partyId: str(formData, "party_id"),
    vendorInvoiceNo: strOrNull(formData, "vendor_invoice_no"),
    invoiceDate: strOrNull(formData, "invoice_date"),
    debitAmount: numOrZero(formData, "debit_amount"),
    roundOffAmt: numOrZero(formData, "round_off_amt"),
    passedAmount: numOrNull(formData, "passed_amount"),
    itemDetails: strOrNull(formData, "item_details"),
    qty: numOrNull(formData, "qty"),
    qtyUnit: strOrNull(formData, "qty_unit"),
    qlty: strOrNull(formData, "qlty"),
    particulars: strOrNull(formData, "particulars"),
    remark: strOrNull(formData, "remark"),
  });

  if (result.error) return initialFail(result.error);
  revalidatePath("/dashboard/documents");
  return { error: null, success: { id: result.id!, docNo: result.docNo ?? "" } };
}

export type EditJournalVoucherState = { error: string | null; success: boolean };

export async function updateJournalVoucherDetails(_prev: EditJournalVoucherState, formData: FormData): Promise<EditJournalVoucherState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const id = str(formData, "id");
  if (!id) return { error: "Missing Journal Voucher.", success: false };

  const { data: existing } = await supabase.from("journal_vouchers").select("id, company_id").eq("id", id).maybeSingle();
  if (!existing || !employee.companyIds.includes(existing.company_id)) {
    return { error: "Journal Voucher not found or you don't have access to this company.", success: false };
  }

  const payload = {
      party_id: str(formData, "party_id"),
      vendor_invoice_no: strOrNull(formData, "vendor_invoice_no"),
      invoice_date: strOrNull(formData, "invoice_date"),
      debit_amount: round2(numOrZero(formData, "debit_amount") + numOrZero(formData, "round_off_amt")),
      round_off_amt: numOrZero(formData, "round_off_amt"),
      passed_amount: numOrNull(formData, "passed_amount"),
      item_details: strOrNull(formData, "item_details"),
      qty: numOrNull(formData, "qty"),
      qty_unit: strOrNull(formData, "qty_unit"),
      qlty: strOrNull(formData, "qlty"),
      particulars: strOrNull(formData, "particulars"),
      remark: strOrNull(formData, "remark"),
  };
  const { error } = await tolerateMissingColumn(payload, "round_off_amt", (row) =>
    supabase.from("journal_vouchers").update(row).eq("id", id)
  );
  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

export async function deleteJournalVoucher(id: string): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { data: existing } = await supabase.from("journal_vouchers").select("id, company_id").eq("id", id).maybeSingle();
  if (!existing || !employee.companyIds.includes(existing.company_id)) {
    return { error: "Journal Voucher not found or you don't have access to this company.", success: false };
  }

  const { error } = await supabase.from("journal_vouchers").delete().eq("id", id);
  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

// =============================================================================
// RECEIVED CHALAN — 2026-08-29 (evening, follow-up round). "Party -> company"
// counterpart to Material OUT Chalan (src/app/dashboard/stock/actions.ts) —
// see db/2026-08-29-received-chalan-and-moc-fields.sql for the full design
// rationale: this is a paperwork/proof-of-receipt document ONLY, deliberately
// NOT wired to stock_in (Purchase Bill and Stock In are two entirely
// separate, unlinked systems in this app — auto-creating stock_in rows here
// would risk double-counting for anyone who also does a manual Stock In for
// the same delivery). Two ways in:
//   1. Auto — the instant a Purchase Bill lands in the Finance ledger (see
//      savePurchaseBillCore's call to createReceivedChalanForBillGroup
//      above). Mirrors createJournalVoucherForBill's exact invoice-group
//      resolution (same key as src/lib/bill-grouping.ts's groupBills()) —
//      learned from the JV "one JV per invoice, not per item" fix earlier
//      the same evening — but builds one received_chalan_items ROW per
//      sibling item instead of a single summed line, since a chalan is
//      meant to show a real per-item breakdown when printed.
//   2. Manual — for job-work returns (printing/washing done) that have no
//      Purchase Bill at all, via createReceivedChalanManual below.
// =============================================================================

type ReceivedChalanItemInput = {
  description: string;
  qty: number;
  // CHECK-constrained union on received_chalan_items.qty_unit (FT/MTR/...)
  // — the generated insert types now enforce it.
  qtyUnit: PurchaseQtyUnitValue;
  rate: number | null;
  remark: string | null;
};

async function createReceivedChalanForBillGroup(supabase: ServiceClient, billPassRegisterId: string): Promise<string | null> {
  const { data: bill } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, party_id, vendor_invoice_no, invoice_date, source")
    .eq("id", billPassRegisterId)
    .maybeSingle();
  if (!bill || bill.source !== "purchase_bill" || !bill.party_id) return null;

  // Resolve the invoice group — identical key/condition to
  // createJournalVoucherForBill / groupBills().
  let groupIds = [bill.id];
  if (bill.vendor_invoice_no) {
    const { data: siblings } = await supabase
      .from("bill_pass_register")
      .select("id")
      .eq("company_id", bill.company_id)
      .eq("party_id", bill.party_id)
      .eq("source", "purchase_bill")
      .eq("vendor_invoice_no", bill.vendor_invoice_no)
      .order("id", { ascending: true }); // deterministic, same as createJournalVoucherForBill
    if (siblings && siblings.length > 0) groupIds = siblings.map((s) => s.id);
  }
  const representativeId = groupIds[0];

  const { data: existing } = await supabase.from("received_chalans").select("id").eq("source_id", representativeId).maybeSingle();
  if (existing) return existing.id;

  const { data: pbItems } = await supabase
    .from("purchase_bills")
    .select("id, work_description, qty, qty_unit, unit_rate, order_id")
    .in("id", groupIds);
  if (!pbItems || pbItems.length === 0) return null; // nothing to put on the chalan — bail quietly, non-blocking

  const items: ReceivedChalanItemInput[] = pbItems.map((it) => ({
    description: it.work_description || "Item",
    qty: Number(it.qty ?? 1),
    qtyUnit: qtyUnitUnion(it.qty_unit ?? "FT"),
    rate: it.unit_rate != null ? Number(it.unit_rate) : null,
    remark: null,
  }));
  // A single-item group's order link carries through — a multi-item group
  // can span several different orders, too ambiguous to pick just one.
  const orderId = pbItems.length === 1 ? pbItems[0].order_id ?? null : null;

  const { data: chalan, error } = await supabase
    .from("received_chalans")
    .insert({
      company_id: bill.company_id,
      party_id: bill.party_id,
      chalan_date: bill.invoice_date ?? new Date().toISOString().slice(0, 10),
      order_id: orderId,
      source: "purchase_bill",
      source_id: representativeId,
    })
    .select("id")
    .single();

  if (error || !chalan) {
    // Race window between the existence check above and this insert — the
    // partial unique index on source_id catches it (same pattern as
    // createJournalVoucherForBill's own duplicate-key retry).
    if (error?.message.includes("duplicate key")) {
      const { data: retry } = await supabase.from("received_chalans").select("id").eq("source_id", representativeId).maybeSingle();
      return retry?.id ?? null;
    }
    return null;
  }

  await supabase.from("received_chalan_items").insert(
    items.map((it) => ({
      chalan_id: chalan.id,
      description: it.description,
      qty: it.qty,
      qty_unit: it.qtyUnit,
      rate: it.rate,
      remark: it.remark,
    }))
  );

  return chalan.id;
}

export type ReceivedChalanState = { error: string | null; success: { chalanNo: string } | null };

export async function createReceivedChalanManual(_prev: ReceivedChalanState, formData: FormData): Promise<ReceivedChalanState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const companyId = str(formData, "company_id");
  const partyId = str(formData, "party_id");
  const chalanDate = strOrNull(formData, "chalan_date") ?? new Date().toISOString().slice(0, 10);
  const orderId = strOrNull(formData, "order_id");
  const through = strOrNull(formData, "through");
  const noOfPackages = numOrNull(formData, "no_of_packages");
  const remark = strOrNull(formData, "remark");

  if (!companyId) return { error: "Select a company.", success: null };
  if (!employee.companyIds.includes(companyId)) return { error: "You do not have access to this company.", success: null };
  if (!partyId) return { error: "Select a party.", success: null };

  let items: ReceivedChalanItemInput[];
  try {
    items = JSON.parse(str(formData, "items_json") || "[]");
  } catch {
    return { error: "Invalid item data — please retry.", success: null };
  }
  if (!items.length) return { error: "Add at least one item to the chalan.", success: null };
  for (const it of items) {
    if (!it.description?.trim()) return { error: "Every item needs a description.", success: null };
    if (!it.qty || it.qty <= 0) return { error: `Quantity must be greater than 0 for "${it.description}".`, success: null };
  }

  const { data: chalan, error } = await supabase
    .from("received_chalans")
    .insert({
      company_id: companyId,
      party_id: partyId,
      chalan_date: chalanDate,
      order_id: orderId,
      through,
      no_of_packages: noOfPackages,
      source: "manual",
      remark,
    })
    .select("id, chalan_no")
    .single();
  if (error || !chalan?.chalan_no) {
    return { error: `Failed to save Received Chalan: ${error?.message ?? "unknown error"}`, success: null };
  }

  const { error: itemsError } = await supabase.from("received_chalan_items").insert(
    items.map((it) => ({
      chalan_id: chalan.id,
      description: it.description.trim(),
      qty: it.qty,
      qty_unit: it.qtyUnit ? it.qtyUnit : ("FT" as const),
      rate: it.rate ?? null,
      remark: it.remark ?? null,
    }))
  );
  if (itemsError) {
    return { error: `Chalan ${chalan.chalan_no} saved, but items failed: ${itemsError.message}`, success: null };
  }

  revalidatePath("/dashboard/documents");
  return { error: null, success: { chalanNo: chalan.chalan_no } };
}

export async function deleteReceivedChalan(id: string): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { data: existing } = await supabase.from("received_chalans").select("id, company_id").eq("id", id).maybeSingle();
  if (!existing || !employee.companyIds.includes(existing.company_id)) {
    return { error: "Received Chalan not found or you don't have access to this company.", success: false };
  }

  const { error } = await supabase.from("received_chalans").delete().eq("id", id);
  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

// =============================================================================
// BULK CSV UPLOAD — 2026-08-08 ("CSV UPLOAD OR TEMPLATE VALA SECTION HAR
// JAGH CHAHIYE APNE KO" — the user's ask, after Invoices, to roll the same
// CSV-upload + downloadable-template pattern out everywhere; this batch
// covers all 6 Document Entry types). Every bulkSave* below calls the EXACT
// same *Core() function the single-entry form action uses — nothing
// reimplemented, same as bulkGenerateInvoices/bulkCreateOrders elsewhere.
// None of these doc numbers (cn_no/debit_note_no/chalan_no/vendor_invoice_
// no/freight+duty invoice_no) depend on cross-row ordering the way Orders'
// buyer-batch suffixing does — each is assigned by its own DB trigger/
// unique-constraint independently per row — so rows are processed
// sequentially here only for simple, readable per-row error reporting, not
// because order matters.
// =============================================================================

function normalizeHeader(h: string): string {
  return h.replace(/\*/g, "").trim().toLowerCase();
}
function cellStr(row: Record<string, unknown>, byHeader: Map<string, string>, label: string): string {
  const key = byHeader.get(normalizeHeader(label));
  if (!key) return "";
  const v = row[key];
  return v === null || v === undefined ? "" : String(v).trim();
}

/**
 * 2026-10-28 — "CSB filing me date 22/10/2026 dalne par date/time field
 * value out of range aa raha hai, apne system ke according auto format
 * change hona chahiye": a bulk sheet carries dates however the user/Excel
 * wrote them (22/10/2026, 22-10-2026, 22 Oct 2026, or a real Excel date
 * cell). Postgres only accepts ISO, so ONE un-normalized cell failed the
 * whole row. Every bulk upload now runs its date cells through the shared
 * human-date parser; a genuinely unreadable value becomes null (the row
 * then reports "date required" instead of a raw Postgres error).
 */
function sheetDate(row: Record<string, unknown>, byHeader: Map<string, string>, label: string): string | null {
  const v = cellStr(row, byHeader, label);
  if (!v) return null;
  return parseDateCell(v);
}

const MAX_BULK_DOC_ROWS = 500;

export type BulkDocResult = { row: number; label: string; docNo: string | null; error: string | null };
export type BulkDocState = { error: string | null; results: BulkDocResult[] | null };

async function readBulkFile(
  formData: FormData
): Promise<{ error: string | null; rows: Record<string, unknown>[]; byHeader: Map<string, string> }> {
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return { error: "Choose a CSV or Excel file first.", rows: [], byHeader: new Map() };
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
      rows: [],
      byHeader: new Map(),
    };
  }

  if (!rows.length) return { error: "No data rows found in the file.", rows: [], byHeader: new Map() };
  if (rows.length > MAX_BULK_DOC_ROWS) {
    return { error: `${rows.length} rows — please upload ${MAX_BULK_DOC_ROWS} or fewer at a time.`, rows: [], byHeader: new Map() };
  }

  const byHeader = new Map<string, string>();
  for (const k of headerKeys) byHeader.set(normalizeHeader(k), k);
  return { error: null, rows, byHeader };
}

type BulkOrderRef = {
  id: string;
  company_id: string;
  store_id: string;
  buyer_name_address: string | null;
  order_value_original: number;
  order_value_usd: number | null;
  order_value_inr: number | null;
  invoice_id: string | null;
};

/** Shared PO/RF/RG resolver for bulk rows — same lookup lookupOrderForEntry does, just by exact ref_no match instead of live-typed. */
async function resolveOrderByRefNo(
  supabase: ServiceClient,
  employee: AuthedEmployee,
  refNo: string
): Promise<{ error: string | null; order: BulkOrderRef | null }> {
  if (!refNo) return { error: "PO/RF/RG No. is required.", order: null };
  const { data: order } = await supabase
    .from("orders")
    .select("id, company_id, store_id, buyer_name_address, order_value_original, order_value_usd, order_value_inr, invoice_id")
    .ilike("ref_no", refNo)
    .in("company_id", employee.companyIds)
    .maybeSingle();
  if (!order) return { error: `No order found for "${refNo}".`, order: null };
  return {
    error: null,
    order: { ...order, order_value_original: Number(order.order_value_original) },
  };
}

// ---- Credit Note ------------------------------------------------------

export async function bulkSaveCreditNotes(_prev: BulkDocState, formData: FormData): Promise<BulkDocState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { error: fileError, rows, byHeader } = await readBulkFile(formData);
  if (fileError) return { error: fileError, results: null };

  const results: BulkDocResult[] = [];
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    const rowNum = i + 2;
    const refNo = cellStr(raw, byHeader, "PO/RF/RG No");
    const { error: lookupError, order } = await resolveOrderByRefNo(supabase, employee, refNo);
    if (lookupError || !order) {
      results.push({ row: rowNum, label: refNo, docNo: null, error: lookupError });
      continue;
    }

    let invoiceNo: string | null = null;
    if (order.invoice_id) {
      const { data: inv } = await supabase.from("sales_invoices").select("invoice_no").eq("id", order.invoice_id).maybeSingle();
      invoiceNo = inv?.invoice_no ?? null;
    }

    const refundAmount = Number(cellStr(raw, byHeader, "Refund Amount")) || 0;
    const refundCurrency = cellStr(raw, byHeader, "Refund Currency").toUpperCase() || "INR";
    const refundTypeCell = cellStr(raw, byHeader, "Refund Type");
    const refundType = refundTypeCell || (refundAmount >= order.order_value_original ? "FULL REFUND" : "PARTIAL REFUND");

    const result = await saveCreditNoteCore(employee, supabase, {
      companyId: order.company_id,
      storeId: order.store_id,
      creditNoteDate: sheetDate(raw, byHeader, "Credit Note Date") ?? "",
      orderId: order.id,
      itemId: null,
      buyerName: order.buyer_name_address,
      refundDate: sheetDate(raw, byHeader, "Refund Date"),
      itemName: cellStr(raw, byHeader, "Item Name") || null,
      itemPrice: cellStr(raw, byHeader, "Item Price") ? Number(cellStr(raw, byHeader, "Item Price")) : null,
      invoiceNo,
      invoiceValueUsd: order.order_value_usd,
      invoiceValueInr: order.order_value_inr,
      refundAmount,
      refundAmtUsd: refundCurrency === "USD" ? refundAmount : null,
      refundAmtInr: refundCurrency === "USD" ? null : refundAmount,
      creditNoteStatus: null,
      refundType,
      debitNoteId: null,
      remark: cellStr(raw, byHeader, "Remark") || null,
      // Bulk import is the sales/buyer-refund flow (Amazon/Etsy report rows
      // resolved by PO/RF/RG No.) — no vendor party or bill dropdown here,
      // same reasoning as bulkSaveDebitNotes below. Same for the Rate
      // Difference Calculator fields — that's vendor-side (Party) only.
      partyId: null,
      billPassRegisterId: null,
      adjustTargetBillPassRegisterId: null,
      adjustAmount: null,
      adjustRemark: null,
      qty: null,
      poRate: null,
      billedRate: null,
      gstRatePct: null,
      cnKind: "buyer_refund",
    });

    results.push({ row: rowNum, label: refNo, docNo: result.docNo, error: result.error });
  }

  if (results.some((r) => !r.error)) revalidatePath("/dashboard/documents");
  return { error: null, results };
}

// ---- Debit Note ---------------------------------------------------------

export async function bulkSaveDebitNotes(_prev: BulkDocState, formData: FormData): Promise<BulkDocState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { error: fileError, rows, byHeader } = await readBulkFile(formData);
  if (fileError) return { error: fileError, results: null };

  const [{ data: companies }, { data: parties }] = await Promise.all([
    supabase.from("companies").select("id, name").in("id", employee.companyIds),
    supabase.from("parties").select("id, name"),
  ]);
  const companyIdByName = new Map((companies ?? []).map((c) => [c.name.trim().toLowerCase(), c.id]));
  const partyIdByName = new Map((parties ?? []).map((p) => [p.name.trim().toLowerCase(), p.id]));

  const results: BulkDocResult[] = [];
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    const rowNum = i + 2;
    const companyName = cellStr(raw, byHeader, "Company Name");
    const partyName = cellStr(raw, byHeader, "Party Name");
    const label = companyName || partyName;

    const companyId = companyIdByName.get(companyName.trim().toLowerCase());
    if (!companyId) {
      results.push({ row: rowNum, label, docNo: null, error: `Company "${companyName}" not found or not accessible.` });
      continue;
    }
    const partyId = partyIdByName.get(partyName.trim().toLowerCase());
    if (!partyId) {
      results.push({ row: rowNum, label, docNo: null, error: `Party "${partyName}" not found.` });
      continue;
    }

    let orderId: string | null = null;
    const refNo = cellStr(raw, byHeader, "PO/RF/RG No");
    if (refNo) {
      const { order } = await resolveOrderByRefNo(supabase, employee, refNo);
      orderId = order?.id ?? null;
    }

    const result = await saveDebitNoteCore(employee, supabase, {
      companyId,
      debitNoteDate: sheetDate(raw, byHeader, "Debit Note Date") ?? "",
      againstInvoiceBillNo: cellStr(raw, byHeader, "Against Invoice/Bill No") || null,
      // Bulk-imported debit notes have no dropdown to pick a specific
      // bill_pass_register row from (the source file only has free text) —
      // billPassRegisterId stays null, same as a manually-entered note
      // that isn't linked to a bill yet; the "raised against" text above
      // still round-trips. No adjustment is applied from a bulk import
      // either — see saveDebitNoteCore's own comment on why that's a
      // separate, explicit action.
      billPassRegisterId: null,
      partyId,
      orderId,
      particulars: cellStr(raw, byHeader, "Particulars") || null,
      billNo: cellStr(raw, byHeader, "Bill No") || null,
      billDate: sheetDate(raw, byHeader, "Bill Date"),
      sqFt: cellStr(raw, byHeader, "SQ FT") ? Number(cellStr(raw, byHeader, "SQ FT")) : null,
      qty: cellStr(raw, byHeader, "Qty") ? Number(cellStr(raw, byHeader, "Qty")) : null,
      rate: cellStr(raw, byHeader, "Rate") ? Number(cellStr(raw, byHeader, "Rate")) : null,
      // 2026-08-29 — optional, same rate-difference reference fields as the
      // manual form (see DebitNoteParams's comment); a bulk row can leave
      // both blank and just fill Debit Amount directly, same as before.
      poRate: cellStr(raw, byHeader, "PO Rate") ? Number(cellStr(raw, byHeader, "PO Rate")) : null,
      billedRate: cellStr(raw, byHeader, "Billed Rate") ? Number(cellStr(raw, byHeader, "Billed Rate")) : null,
      debitAmount: Number(cellStr(raw, byHeader, "Debit Amount")) || 0,
      remark: cellStr(raw, byHeader, "Remark") || null,
      adjustTargetBillPassRegisterId: null,
      adjustAmount: null,
      adjustRemark: null,
    });

    results.push({ row: rowNum, label, docNo: result.docNo, error: result.error });
  }

  if (results.some((r) => !r.error)) revalidatePath("/dashboard/documents");
  return { error: null, results };
}

// ---- Refund ---------------------------------------------------------------

// 2026-08-27 — "jese order ki sheet bani hai vesi har section ki sheet
// banegi ... refund and any other all": the one true gap in the "every
// section gets a bulk-upload sheet like Orders has" ask — everything else
// named (Invoice generation, Credit Note, Debit Note, Freight/Courier
// Bill, Duty & Tax Bill, Purchase Bill) already had one. Drives the exact
// same saveOrderRefundCore (orders/actions.ts) the manual Cancel refund
// screen uses — nothing approximated for bulk.
export async function bulkSaveRefunds(_prev: BulkDocState, formData: FormData): Promise<BulkDocState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { error: fileError, rows, byHeader } = await readBulkFile(formData);
  if (fileError) return { error: fileError, results: null };

  const results: BulkDocResult[] = [];
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    const rowNum = i + 2;
    const refNo = cellStr(raw, byHeader, "PO/RF/RG No");
    const { error: lookupError, order } = await resolveOrderByRefNo(supabase, employee, refNo);
    if (lookupError || !order) {
      results.push({ row: rowNum, label: refNo, docNo: null, error: lookupError });
      continue;
    }

    const result = await saveOrderRefundCore(employee, supabase, {
      orderId: order.id,
      refundAmount: Number(cellStr(raw, byHeader, "Refund Amount")) || 0,
      refundCurrency: cellStr(raw, byHeader, "Refund Currency").toUpperCase() || "USD",
      refundDate: sheetDate(raw, byHeader, "Refund Date") ?? "",
      reason: cellStr(raw, byHeader, "Reason") || null,
    });

    results.push({ row: rowNum, label: refNo, docNo: result.success?.creditNoteNo ?? "Refund recorded", error: result.error });
  }

  if (results.some((r) => !r.error)) {
    revalidatePath("/dashboard/orders");
    revalidatePath("/dashboard/documents");
    revalidatePath("/dashboard/inventory");
  }
  return { error: null, results };
}

// ---- Washing Entry --------------------------------------------------------

export async function bulkSaveWashingEntries(_prev: BulkDocState, formData: FormData): Promise<BulkDocState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { error: fileError, rows, byHeader } = await readBulkFile(formData);
  if (fileError) return { error: fileError, results: null };

  const [{ data: companies }, { data: parties }, { data: stores }] = await Promise.all([
    supabase.from("companies").select("id, name").in("id", employee.companyIds),
    supabase.from("parties").select("id, name"),
    supabase.from("stores").select("id, name, company_id").in("company_id", employee.companyIds),
  ]);
  const companyIdByName = new Map((companies ?? []).map((c) => [c.name.trim().toLowerCase(), c.id]));
  const partyIdByName = new Map((parties ?? []).map((p) => [p.name.trim().toLowerCase(), p.id]));
  const storeIdByName = new Map((stores ?? []).map((s) => [s.name.trim().toLowerCase(), s.id]));

  const results: BulkDocResult[] = [];
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    const rowNum = i + 2;
    const companyName = cellStr(raw, byHeader, "Company Name");
    const partyName = cellStr(raw, byHeader, "Party Name");
    const label = companyName || partyName;

    const companyId = companyIdByName.get(companyName.trim().toLowerCase());
    if (!companyId) {
      results.push({ row: rowNum, label, docNo: null, error: `Company "${companyName}" not found or not accessible.` });
      continue;
    }
    const partyId = partyIdByName.get(partyName.trim().toLowerCase());
    if (!partyId) {
      results.push({ row: rowNum, label, docNo: null, error: `Party "${partyName}" not found.` });
      continue;
    }

    let orderId: string | null = null;
    const refNo = cellStr(raw, byHeader, "PO/RF/RG No");
    if (refNo) {
      const { order } = await resolveOrderByRefNo(supabase, employee, refNo);
      orderId = order?.id ?? null;
    }

    const storeName = cellStr(raw, byHeader, "Store Name");
    const storeId = storeName ? (storeIdByName.get(storeName.trim().toLowerCase()) ?? null) : null;

    const result = await saveWashingEntryCore(employee, supabase, {
      formData: new FormData(),
      companyId,
      partyId,
      chalanDate: sheetDate(raw, byHeader, "Chalan Date") ?? "",
      orderId,
      itemSize: cellStr(raw, byHeader, "Item Size") || null,
      pcs: cellStr(raw, byHeader, "Pcs") ? Number(cellStr(raw, byHeader, "Pcs")) : null,
      sqMtrFt: cellStr(raw, byHeader, "SQ MTR/FT") ? Number(cellStr(raw, byHeader, "SQ MTR/FT")) : null,
      rate: cellStr(raw, byHeader, "Rate") ? Number(cellStr(raw, byHeader, "Rate")) : null,
      debitCharges: cellStr(raw, byHeader, "Debit Charges") ? Number(cellStr(raw, byHeader, "Debit Charges")) : null,
      storeId,
    });

    results.push({ row: rowNum, label, docNo: result.docNo, error: result.error });
  }

  if (results.some((r) => !r.error)) revalidatePath("/dashboard/documents");
  return { error: null, results };
}

// ---- Purchase Bill --------------------------------------------------------

export async function bulkSavePurchaseBills(_prev: BulkDocState, formData: FormData): Promise<BulkDocState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { error: fileError, rows, byHeader } = await readBulkFile(formData);
  if (fileError) return { error: fileError, results: null };

  const { data: parties } = await supabase.from("parties").select("id, name");
  const partyIdByName = new Map((parties ?? []).map((p) => [p.name.trim().toLowerCase(), p.id]));

  const results: BulkDocResult[] = [];
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    const rowNum = i + 2;
    const vendorName = cellStr(raw, byHeader, "Vendor Party Name");
    const refNo = cellStr(raw, byHeader, "PO/RF/RG No");

    const vendorPartyId = partyIdByName.get(vendorName.trim().toLowerCase());
    if (!vendorPartyId) {
      results.push({ row: rowNum, label: refNo || vendorName, docNo: null, error: `Vendor party "${vendorName}" not found.` });
      continue;
    }

    const { error: lookupError, order } = await resolveOrderByRefNo(supabase, employee, refNo);
    if (lookupError || !order) {
      results.push({ row: rowNum, label: refNo, docNo: null, error: lookupError });
      continue;
    }

    const result = await savePurchaseBillCore(employee, supabase, {
      vendorPartyId,
      vendorInvoiceNo: cellStr(raw, byHeader, "Vendor Invoice No"),
      vendorInvoiceDate: sheetDate(raw, byHeader, "Vendor Invoice Date"),
      qty: Number(cellStr(raw, byHeader, "Qty")) || 0,
      sqFeet: Number(cellStr(raw, byHeader, "SQ Feet")) || 0,
      // Bulk CSV template has no unit column yet — "SQ Feet" header means
      // exactly that, same as always.
      qtyUnit: "FT",
      workDescription: cellStr(raw, byHeader, "Work Description") || null,
      unitRate: Number(cellStr(raw, byHeader, "Unit Rate")) || 0,
      orderId: order.id,
      // Bulk CSV template has no GST or Round Off columns yet — leave
      // unset, same as every bill entered before those features existed.
      gstRatePct: null,
      gstType: null,
      roundOffAmt: 0,
    });

    results.push({ row: rowNum, label: refNo, docNo: result.docNo, error: result.error });
  }

  if (results.some((r) => !r.error)) revalidatePath("/dashboard/documents");
  return { error: null, results };
}

// ---- Courier Bill (freight_bills header) -----------------------------------

export async function bulkSaveFreightBills(_prev: BulkDocState, formData: FormData): Promise<BulkDocState> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { error: fileError, rows, byHeader } = await readBulkFile(formData);
  if (fileError) return { error: fileError, results: null };

  const results: BulkDocResult[] = [];
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    const rowNum = i + 2;
    const invoiceNo = cellStr(raw, byHeader, "Invoice No");

    const result = await saveFreightBillCore(supabase, {
      invoiceNo,
      invoiceDate: sheetDate(raw, byHeader, "Invoice Date"),
      billWeightKg: cellStr(raw, byHeader, "Bill Weight (kg)") ? Number(cellStr(raw, byHeader, "Bill Weight (kg)")) : null,
      freightAmt: Number(cellStr(raw, byHeader, "Freight Amount")) || 0,
      fuelAmt: Number(cellStr(raw, byHeader, "Fuel Amount")) || 0,
      otherCharges: Number(cellStr(raw, byHeader, "Other Charges")) || 0,
    });

    results.push({ row: rowNum, label: invoiceNo, docNo: result.docNo, error: result.error });
  }

  if (results.some((r) => !r.error)) revalidatePath("/dashboard/documents");
  return { error: null, results };
}

// ---- Duty & Tax Bill (duty_tax_bills header) -------------------------------

export async function bulkSaveDutyBills(_prev: BulkDocState, formData: FormData): Promise<BulkDocState> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { error: fileError, rows, byHeader } = await readBulkFile(formData);
  if (fileError) return { error: fileError, results: null };

  const results: BulkDocResult[] = [];
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    const rowNum = i + 2;
    const invoiceNo = cellStr(raw, byHeader, "Invoice No");

    const result = await saveDutyBillCore(supabase, {
      invoiceNo,
      invoiceDate: sheetDate(raw, byHeader, "Invoice Date"),
      dutyTaxAmtUsd: cellStr(raw, byHeader, "Duty/Tax Amount USD") ? Number(cellStr(raw, byHeader, "Duty/Tax Amount USD")) : null,
      dutyTaxAmtInr: Number(cellStr(raw, byHeader, "Duty/Tax Amount INR")) || 0,
      gst18pctAmt: Number(cellStr(raw, byHeader, "GST 18% Amount")) || 0,
    });

    results.push({ row: rowNum, label: invoiceNo, docNo: result.docNo, error: result.error });
  }

  if (results.some((r) => !r.error)) revalidatePath("/dashboard/documents");
  return { error: null, results };
}

// =============================================================================
// CSB FILING (csb_filings) — 2026-08-14: customs CSB-V filing confirmation
// register, built from the user's "NYKO_MART_Output.xlsx" (an OCR/PDF-
// extraction output of CSB-V filing PDFs). Standalone header row, NOT
// FK-linked to sales_invoices/orders — invoice_no is free text, same
// pattern as freight_bills/duty_tax_bills above. See
// db/2026-08-14-csb-filings.sql for the full decision writeup. Both the
// single-entry form (saveCsbFiling) and the bulk xlsx upload
// (bulkSaveCsbFilings) share saveCsbFilingCore, same convention as every
// other doc type in this file.
// =============================================================================

export type CsbFilingParams = {
  csbNumber: string;
  exchangeRate: number | null;
  totalTaxableValue: number | null;
  taxableValueCurrency: string | null;
  fobValueInr: number | null;
  filingDate: string | null;
  egmNumber: string | null;
  egmDate: string | null;
  hawbNumber: string | null;
  invoiceNo: string | null;
  invoiceDate: string | null;
  entryByEmployeeId: string | null;
};

async function saveCsbFilingCore(
  supabase: ServiceClient,
  p: CsbFilingParams
): Promise<{ error: string | null; id: string | null; docNo: string | null }> {
  if (!p.csbNumber) return { error: "CSB Number is required.", id: null, docNo: null };

  const { data, error } = await supabase
    .from("csb_filings")
    .insert({
      csb_number: p.csbNumber,
      exchange_rate: p.exchangeRate,
      total_taxable_value: p.totalTaxableValue,
      taxable_value_currency: p.taxableValueCurrency,
      fob_value_inr: p.fobValueInr,
      filing_date: p.filingDate,
      egm_number: p.egmNumber,
      egm_date: p.egmDate,
      hawb_number: p.hawbNumber,
      invoice_no: p.invoiceNo,
      invoice_date: p.invoiceDate,
      entry_by_employee_id: p.entryByEmployeeId,
    })
    .select("id, csb_number")
    .single();

  if (error || !data) {
    const msg = error?.message.includes("duplicate key")
      ? "A CSB Filing with this CSB Number already exists."
      : error?.message;
    return { error: `Failed to save CSB Filing: ${msg ?? "unknown error"}`, id: null, docNo: null };
  }

  return { error: null, id: data.id, docNo: data.csb_number };
}

export async function saveCsbFiling(_prev: DocFormState, formData: FormData): Promise<DocFormState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const result = await saveCsbFilingCore(supabase, {
    csbNumber: str(formData, "csb_number"),
    exchangeRate: numOrNull(formData, "exchange_rate"),
    totalTaxableValue: numOrNull(formData, "total_taxable_value"),
    taxableValueCurrency: strOrNull(formData, "taxable_value_currency"),
    fobValueInr: numOrNull(formData, "fob_value_inr"),
    filingDate: strOrNull(formData, "filing_date"),
    egmNumber: strOrNull(formData, "egm_number"),
    egmDate: strOrNull(formData, "egm_date"),
    hawbNumber: strOrNull(formData, "hawb_number"),
    invoiceNo: strOrNull(formData, "invoice_no"),
    invoiceDate: strOrNull(formData, "invoice_date"),
    entryByEmployeeId: employee.id,
  });

  if (result.error) return initialFail(result.error);
  revalidatePath("/dashboard/documents");
  return { error: null, success: { id: result.id!, docNo: result.docNo ?? "" } };
}

export async function updateCsbFiling(_prev: DocEditState, formData: FormData): Promise<DocEditState> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const id = str(formData, "id");
  if (!id) return { error: "Missing CSB Filing.", success: false };
  const csbNumber = str(formData, "csb_number");
  if (!csbNumber) return { error: "CSB Number is required.", success: false };

  const { error } = await supabase
    .from("csb_filings")
    .update({
      csb_number: csbNumber,
      exchange_rate: numOrNull(formData, "exchange_rate"),
      total_taxable_value: numOrNull(formData, "total_taxable_value"),
      taxable_value_currency: strOrNull(formData, "taxable_value_currency"),
      fob_value_inr: numOrNull(formData, "fob_value_inr"),
      filing_date: strOrNull(formData, "filing_date"),
      egm_number: strOrNull(formData, "egm_number"),
      egm_date: strOrNull(formData, "egm_date"),
      hawb_number: strOrNull(formData, "hawb_number"),
      invoice_no: strOrNull(formData, "invoice_no"),
      invoice_date: strOrNull(formData, "invoice_date"),
    })
    .eq("id", id);

  if (error) {
    const msg = error.message.includes("duplicate key") ? "A CSB Filing with this CSB Number already exists." : error.message;
    return { error: msg, success: false };
  }
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

export async function deleteCsbFiling(id: string): Promise<SimpleResult> {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();
  const { error } = await supabase.from("csb_filings").delete().eq("id", id);
  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}

// ---- CSB Filing bulk upload ------------------------------------------------
// Accepts the same shape of xlsx as the user's "NYKO_MART_Output.xlsx"
// (columns A "File Name" and M "Goods Description" are simply not in
// CSB_FILING_COLUMNS below, so readBulkFile/cellStr ignore them if
// present — matching is by column HEADER TEXT, same as every other bulk
// doc type here, not by fixed column position).
export async function bulkSaveCsbFilings(_prev: BulkDocState, formData: FormData): Promise<BulkDocState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { error: fileError, rows, byHeader } = await readBulkFile(formData);
  if (fileError) return { error: fileError, results: null };

  const results: BulkDocResult[] = [];
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    const rowNum = i + 2;
    const csbNumber = cellStr(raw, byHeader, "CSB Number");

    const result = await saveCsbFilingCore(supabase, {
      csbNumber,
      exchangeRate: cellStr(raw, byHeader, "Exchange Rate") ? Number(cellStr(raw, byHeader, "Exchange Rate")) : null,
      totalTaxableValue: cellStr(raw, byHeader, "Total Taxable Value") ? Number(cellStr(raw, byHeader, "Total Taxable Value")) : null,
      taxableValueCurrency: cellStr(raw, byHeader, "Taxable Value Currency") || null,
      fobValueInr: cellStr(raw, byHeader, "FOB Value (In INR)") ? Number(cellStr(raw, byHeader, "FOB Value (In INR)")) : null,
      filingDate: sheetDate(raw, byHeader, "Filing Date"),
      egmNumber: cellStr(raw, byHeader, "EGM Number") || null,
      egmDate: sheetDate(raw, byHeader, "EGM Date"),
      hawbNumber: cellStr(raw, byHeader, "HAWB Number") || null,
      invoiceNo: cellStr(raw, byHeader, "Invoice Number") || null,
      invoiceDate: sheetDate(raw, byHeader, "Invoice Date"),
      entryByEmployeeId: employee.id,
    });

    results.push({ row: rowNum, label: csbNumber, docNo: result.docNo, error: result.error });
  }

  if (results.some((r) => !r.error)) revalidatePath("/dashboard/documents");
  return { error: null, results };
}

// =============================================================================
// SHIPMENT HANDOVER CHALAN — 2026-08-17. "SHIPMENT BHI AGAR JAYEGI KI AAJ
// FEDEX 5 SHIPMENT DI TO USKA BHI CHALAN KATE KI IS CHALAN NO SE 5 SHIPMENT
// FDEX KO GAYA" — groups however many existing orders (which already have
// an AWB/tracking) were physically handed to one courier at once under a
// single auto-numbered chalan (NM/SHC/26-27/0001, same
// reserve_next_number()/format_document_no() machinery as Washing Entry).
// Order lookup reuses lookupOrderForReconciliation's PO/RF/RG-or-AWB
// pattern. Each order can only be on ONE handover chalan ever
// (shipment_handover_chalan_lines' UNIQUE(order_id), same reasoning as
// freight_bill_awb_assignments — a shipment physically leaves once). See
// db/2026-08-17-material-out-and-shipment-handover-chalans.sql.
// =============================================================================

export type ChalanHandoverLookup = {
  error: string | null;
  order: { id: string; ref_no: string; company_id: string } | null;
  dispatch: { awb_no: string | null; courier_name: string | null } | null;
  alreadyHandedOver: boolean;
};

export async function lookupOrderForShipmentChalan(query: string): Promise<ChalanHandoverLookup> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const trimmed = query.trim();
  if (!trimmed) return { error: "Enter a PO/RF/RG or AWB number.", order: null, dispatch: null, alreadyHandedOver: false };

  let orderId: string | null = null;
  // 2026-10-22 — same exact-match/maybeSingle dead end as the other order
  // pickers; a partial ref or one duplicated across companies answered
  // "No order found". AWB fallback also uses limit(2) now, so a duplicated
  // AWB resolves instead of erroring out.
  const match = await resolveOrderByReference(supabase, trimmed, employee.companyIds);
  orderId = match.ok ? match.id : null;

  if (!orderId) {
    const { data: awbRows } = await supabase
      .from("dispatch_invoices")
      .select("order_id")
      .ilike("awb_no", trimmed)
      .limit(2);
    if (awbRows && awbRows.length > 0) orderId = awbRows[0].order_id;
  }
  if (!orderId) return { error: `No order found for "${trimmed}".`, order: null, dispatch: null, alreadyHandedOver: false };

  const { data: order } = await supabase.from("orders").select("id, ref_no, company_id").eq("id", orderId).maybeSingle();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return { error: `No order found for "${trimmed}".`, order: null, dispatch: null, alreadyHandedOver: false };
  }

  const { data: dispatch } = await supabase
    .from("dispatch_invoices")
    .select("awb_no, courier_name")
    .eq("order_id", order.id)
    .maybeSingle();

  const { data: existing } = await supabase
    .from("shipment_handover_chalan_lines")
    .select("id")
    .eq("order_id", order.id)
    .maybeSingle();

  return { error: null, order, dispatch: dispatch ?? null, alreadyHandedOver: !!existing };
}

export type ShipmentHandoverChalanState = {
  error: string | null;
  success: { chalanNo: string; results: { refNo: string; ok: boolean; error: string | null }[] } | null;
};

export async function createShipmentHandoverChalan(
  _prev: ShipmentHandoverChalanState,
  formData: FormData
): Promise<ShipmentHandoverChalanState> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const courierPartyId = str(formData, "courier_party_id");
  const chalanDate = strOrNull(formData, "chalan_date") ?? new Date().toISOString().slice(0, 10);
  const remark = strOrNull(formData, "remark");

  if (!courierPartyId) return { error: "Select a courier.", success: null };

  let orderIds: string[];
  try {
    orderIds = JSON.parse(str(formData, "order_ids_json") || "[]");
  } catch {
    return { error: "Invalid line data — please retry.", success: null };
  }
  if (!orderIds.length) return { error: "Add at least one shipment/order.", success: null };

  const { data: chalan, error: chalanError } = await supabase
    .from("shipment_handover_chalans")
    .insert({ company_id: employee.currentCompanyId, courier_party_id: courierPartyId, chalan_date: chalanDate, remark })
    .select("id, chalan_no")
    .single();

  if (chalanError || !chalan?.chalan_no) {
    return { error: `Failed to create chalan: ${chalanError?.message ?? "unknown error"}`, success: null };
  }

  const { data: orders } = await supabase.from("orders").select("id, ref_no").in("id", orderIds);
  const refNoById = new Map((orders ?? []).map((o) => [o.id, o.ref_no]));

  // Same "header already committed, keep going and report per-line" pattern
  // as Purchase Bill Multi / Material OUT Chalan — one order that's already
  // on another handover chalan (UNIQUE(order_id)) shouldn't hide whether
  // the rest of the day's shipments still went through.
  const results: { refNo: string; ok: boolean; error: string | null }[] = [];
  for (const orderId of orderIds) {
    const { error: lineError } = await supabase
      .from("shipment_handover_chalan_lines")
      .insert({ chalan_id: chalan.id, order_id: orderId });
    const label = refNoById.get(orderId) ?? orderId;
    if (lineError) {
      const msg = lineError.message.includes("duplicate key") ? "Already handed over on another chalan." : lineError.message;
      results.push({ refNo: label, ok: false, error: msg });
      continue;
    }
    results.push({ refNo: label, ok: true, error: null });
  }

  revalidatePath("/dashboard/documents");
  return { error: null, success: { chalanNo: chalan.chalan_no, results } };
}

export async function deleteShipmentHandoverChalan(chalanId: string): Promise<SimpleResult> {
  const employee = await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  const { data: chalan } = await supabase
    .from("shipment_handover_chalans")
    .select("id, company_id")
    .eq("id", chalanId)
    .single();
  if (!chalan) return { error: "Chalan not found.", success: false };
  if (!employee.companyIds.includes(chalan.company_id)) {
    return { error: "You don't have access to this chalan's company.", success: false };
  }

  // shipment_handover_chalan_lines has ON DELETE CASCADE, so deleting the
  // header alone also removes its lines — unlike Material OUT Chalan,
  // whose lines are real stock_out ledger rows that need explicit cleanup
  // to actually undo the stock movement, a handover line has no ledger
  // side effect of its own to unwind.
  const { error } = await supabase.from("shipment_handover_chalans").delete().eq("id", chalanId);
  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/documents");
  return { error: null, success: true };
}
