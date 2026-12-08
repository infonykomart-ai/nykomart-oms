"use server";

// 2026-09-13 — "sath me admin ke pass to kisi bill ko edit deleate modify ka
// option hona chahiye na, kyuki kai entry galat date me ho jati hai, kuch
// par payment galt dal jata hai or galat update ho jata hai" — the Party
// Ledger previously had NO way to fix a wrong bill/payment row at all: a
// bill typed on the wrong date, or a payment entered against the wrong
// bill, stayed wrong forever (short of raw SQL). These four actions add
// exactly that, gated on the existing `employee_admin` capability — the
// same gate the Employees admin screen uses, i.e. Admin/MD by default —
// NOT plain `bill_payment`, because editing money rows retroactively is a
// more sensitive act than recording a payment.
//
// Edit vs delete rules (deliberately different, mirroring
// bill-payment/actions.ts's existing source-gating):
//  - EDIT a bill: allowed for every row INCLUDING auto-mirrored ones
//    (source = purchase_bill/freight_bill/duty_tax_bill). That is a
//    conscious exception to updateBillPassRegisterEntry's source IS NULL
//    rule over there: the user explicitly asked for Admin to be able to
//    fix "galat date me ho jati hai" entries, and mirrored bills are the
//    majority of this ledger. Editing a MIRROR's own display/date/amount
//    fields here writes bill_pass_register directly (the mirror), not the
//    source document — the note shown in the UI says to prefer fixing the
//    Purchase/Courier/Duty Bill at its source screen when the amount
//    itself is wrong, so the two don't drift for long.
//  - DELETE a bill: manual/imported rows (source IS NULL) are deleted
//    directly. Auto-mirrored rows (purchase_bill/freight_bill/duty_tax_bill)
//    are UNLINKED here — the finance row(s) and their payments go, the source
//    Purchase/Courier/Duty bill is kept — the same rule Remove From Finance
//    uses (bill-payment/actions.ts). For a purchase bill that means the WHOLE
//    invoice (one row per item), resolved by resolveFinanceBillRows, never just
//    the clicked item row: the rest of the invoice would stay payable and the
//    source screen would still refuse to save. That is what makes a wrong
//    duty/courier/purchase entry fixable. Any other source
//    (salary_payment/employee_advance) has no such unlink path and stays
//    refused.
//  - EDIT/DELETE a payment: always allowed for Admin — a payment is a
//    standalone ledger event with no mirror anywhere. After either, the
//    bill's total_paid is recomputed FROM the payments ledger (same
//    never-trust-a-hand-typed-total rule as recordBillPayment), which also
//    fixes the reverse mistake the user described ("payment galt dal jata
//    hai or galat update ho jata hai").
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { logAudit } from "@/lib/audit/log-audit";
import { resolveFinanceBillRows, type FinanceBillRow } from "@/lib/ledger/bill-finance-rows";

export type LedgerAdminState = { error: string | null; success: boolean };

function str(formData: FormData, key: string): string {
  return String(formData.get(key) ?? "").trim();
}
function strOrNull(formData: FormData, key: string): string | null {
  const v = str(formData, key);
  return v ? v : null;
}

async function revalidateLedgers(supabase: ReturnType<typeof createServiceRoleClient>, partyId: string) {
  // Company can't change what the ledger shows beyond scoping, and this
  // view has a cross-company mode — revalidate broadly, same reasoning as
  // switchCompanyAction's deliberately-wide revalidate (see BRAIN.md §7).
  revalidatePath(`/dashboard/parties/${partyId}/ledger`);
  revalidatePath("/dashboard/parties");
  revalidatePath("/dashboard/bill-payment");
  void supabase;
}

/** Admin edit of one bill_pass_register row (mirror rows included — see header). */
export async function adminEditBill(_prev: LedgerAdminState, formData: FormData): Promise<LedgerAdminState> {
  const employee = await requireCapability("employee_admin");
  const supabase = createServiceRoleClient();

  const billId = str(formData, "bill_id");
  const partyId = str(formData, "party_id");
  if (!billId || !partyId) return { error: "Missing bill/party reference.", success: false };

  const { data: bill } = await supabase.from("bill_pass_register").select("id, company_id").eq("id", billId).single();
  if (!bill || !employee.companyIds.includes(bill.company_id)) {
    return { error: "Bill not found or not in a company you can access.", success: false };
  }

  const totalAmtStr = str(formData, "total_amt");
  const totalAmt = Number(totalAmtStr);
  if (!totalAmtStr || !Number.isFinite(totalAmt) || totalAmt < 0) {
    return { error: "Bill Amount must be a non-negative number.", success: false };
  }
  const creditNoteAmt = Number(str(formData, "credit_note_amt")) || 0;
  if (creditNoteAmt < 0) return { error: "Credit Note amount cannot be negative.", success: false };

  const { error } = await supabase
    .from("bill_pass_register")
    .update({
      invoice_no: strOrNull(formData, "invoice_no"),
      vendor_invoice_no: strOrNull(formData, "vendor_invoice_no"),
      invoice_date: strOrNull(formData, "invoice_date"),
      invoice_recv_date: strOrNull(formData, "invoice_recv_date"),
      total_amt: totalAmt,
      credit_note_amt: creditNoteAmt,
      remark: strOrNull(formData, "remark"),
    })
    .eq("id", billId);
  if (error) return { error: error.message, success: false };

  await revalidateLedgers(supabase, partyId);
  return { error: null, success: true };
}

/** Sources Admin may unlink from the Finance ledger (the source document is kept). */
const MIRROR_SOURCES = ["purchase_bill", "freight_bill", "duty_tax_bill"];

/**
 * 2026-12-08c — the ONE resolution used by both the delete and its preview, so
 * the confirmation can never describe something different from what goes.
 * Purchase Bill is one finance row PER ITEM (one document), so the whole
 * invoice is resolved — see resolveFinanceBillRows — and filtered to the
 * companies this login can reach. Courier/Duty resolve to their own row (plus
 * any legacy duplicate copy).
 */
async function resolveDeleteTargets(
  supabase: ReturnType<typeof createServiceRoleClient>,
  bill: FinanceBillRow,
  companyIds: string[]
): Promise<{ error: string | null; resolved: FinanceBillRow[]; targets: FinanceBillRow[] }> {
  if (bill.source && !MIRROR_SOURCES.includes(bill.source)) {
    return {
      error: `This is an auto-mirrored ${bill.source.replace(/_/g, " ")} entry — delete it at its source screen instead, so the two records stay in sync.`,
      resolved: [],
      targets: [],
    };
  }
  const resolved: FinanceBillRow[] = bill.source ? await resolveFinanceBillRows(supabase, bill) : [bill];
  const targets = resolved.filter((r) => companyIds.includes(r.company_id));
  if (targets.length === 0) {
    return { error: "This bill is not in a company you can access.", resolved, targets: [] };
  }
  return { error: null, resolved, targets };
}

export type BillDeletePreview =
  | { ok: false; error: string }
  | {
      ok: true;
      kind: "mirror" | "manual";
      invoiceLabel: string;
      itemRows: number;
      totalAmt: number;
      companies: { name: string; amount: number }[];
      paymentCount: number;
      paymentTotal: number;
      rowsKept: number;
      undated: boolean;
    };

/**
 * Exactly what `adminDeleteBill` would remove right now: how many item rows,
 * which companies (and how much of the invoice sits in each), the invoice
 * total and how many payments go. Read-only.
 */
export async function adminPreviewBillDelete(billId: string): Promise<BillDeletePreview> {
  const employee = await requireCapability("employee_admin");
  const supabase = createServiceRoleClient();

  const { data: bill } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, source, source_id, party_id, vendor_invoice_no, invoice_date, total_paid, invoice_no, total_amt")
    .eq("id", billId)
    .single();
  if (!bill || !employee.companyIds.includes(bill.company_id)) {
    return { ok: false, error: "Bill not found or not in a company you can access." };
  }

  const { error, resolved, targets } = await resolveDeleteTargets(supabase, bill, employee.companyIds);
  if (error) return { ok: false, error };

  const targetIds = Array.from(new Set(targets.map((r) => r.id)));
  const companyIds = Array.from(new Set(targets.map((r) => r.company_id)));
  const [{ data: amountRows }, { data: payments }, { data: companyRows }] = await Promise.all([
    supabase.from("bill_pass_register").select("id, company_id, total_amt").in("id", targetIds),
    supabase.from("bill_pass_register_payments").select("amount").in("bill_pass_register_id", targetIds),
    supabase.from("companies").select("id, name").in("id", companyIds),
  ]);
  const nameById = new Map((companyRows ?? []).map((c) => [c.id, c.name]));

  const byCompany = new Map<string, number>();
  let totalAmt = 0;
  for (const row of amountRows ?? []) {
    const amt = Number(row.total_amt ?? 0);
    totalAmt += amt;
    byCompany.set(row.company_id, (byCompany.get(row.company_id) ?? 0) + amt);
  }
  const paymentTotal = (payments ?? []).reduce((sum, p) => sum + Number(p.amount), 0);

  return {
    ok: true,
    kind: bill.source ? "mirror" : "manual",
    invoiceLabel: bill.vendor_invoice_no || bill.invoice_no || billId,
    itemRows: targetIds.length,
    totalAmt: Math.round(totalAmt * 100) / 100,
    companies: Array.from(byCompany.entries()).map(([id, amount]) => ({
      name: nameById.get(id) ?? "Unknown company",
      amount: Math.round(amount * 100) / 100,
    })),
    paymentCount: (payments ?? []).length,
    paymentTotal: Math.round(paymentTotal * 100) / 100,
    rowsKept: resolved.length - targetIds.length,
    undated: Boolean(bill.source) && !bill.invoice_date,
  };
}

/**
 * Admin delete of one bill. Manual/imported rows (source IS NULL) go directly;
 * an auto-mirrored row (purchase_bill/freight_bill/duty_tax_bill) is unlinked
 * from the Finance ledger instead — the WHOLE vendor invoice (every item row,
 * in the companies this login can reach) — keeping its source document.
 */
export async function adminDeleteBill(
  billId: string,
  partyId: string,
  confirmPaymentDeletion = false
): Promise<LedgerAdminState> {
  const employee = await requireCapability("employee_admin");
  const supabase = createServiceRoleClient();

  const { data: bill } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, source, source_id, party_id, vendor_invoice_no, invoice_date, total_paid, invoice_no")
    .eq("id", billId)
    .single();
  if (!bill || !employee.companyIds.includes(bill.company_id)) {
    return { error: "Bill not found or not in a company you can access.", success: false };
  }
  // 2026-12-08b — same resolution the preview dialog shows (resolveDeleteTargets):
  // the WHOLE vendor invoice for a purchase bill, every reachable company, so
  // the rest of it can't stay payable while the source screen refuses to save.
  const { error: targetError, targets } = await resolveDeleteTargets(supabase, bill, employee.companyIds);
  if (targetError) return { error: targetError, success: false };
  const targetIds = Array.from(new Set(targets.map((r) => r.id)));

  // 2026-12-08d — unlinking a PAID mirror destroys real payment history. The
  // preview dialog already states how many payments go; this makes the server
  // insist on a second, explicit acknowledgement for them, so the same click
  // that removes an unpaid mirror can't silently wipe the paid one.
  let paymentCount = 0;
  let paymentTotal = 0;
  if (bill.source) {
    const { data: pays } = await supabase
      .from("bill_pass_register_payments")
      .select("amount")
      .in("bill_pass_register_id", targetIds);
    paymentCount = (pays ?? []).length;
    paymentTotal = Math.round((pays ?? []).reduce((s, p) => s + Number(p.amount), 0) * 100) / 100;
    if (paymentCount > 0 && !confirmPaymentDeletion) {
      return {
        error: `${paymentCount} payment${paymentCount === 1 ? "" : "s"} (₹${paymentTotal.toLocaleString("en-IN")}) are recorded against this invoice. Tick “also delete these payments” to remove them together, or remove the payments first.`,
        success: false,
      };
    }
  }

  // Delete the bill's payment rows first (no ON DELETE CASCADE guaranteed
  // on this FK in every historical schema load — do it explicitly).
  const { error: payError } = await supabase
    .from("bill_pass_register_payments")
    .delete()
    .in("bill_pass_register_id", targetIds);
  if (payError) return { error: payError.message, success: false };

  const { error } = await supabase.from("bill_pass_register").delete().in("id", targetIds);
  if (error) return { error: error.message, success: false };

  // Only an unlink is logged — a manual row had no mirror to keep in sync.
  if (bill.source) {
    await logAudit(supabase, {
      companyId: bill.company_id,
      employeeId: employee.id,
      employeeName: employee.name,
      action: "bill_pass_register.removed_from_finance",
      entityType: "bill_pass_register",
      entityId: billId,
      entityLabel: bill.invoice_no ?? billId,
      changes: {
        source: bill.source,
        removedBy: employee.name,
        via: "party_ledger_admin_delete",
        removed_count: targetIds.length,
        removed_company_ids: Array.from(new Set(targets.map((r) => r.company_id))),
        removed_payment_count: paymentCount,
        removed_payment_total: paymentTotal,
      },
    });
  }

  await revalidateLedgers(supabase, partyId);
  return { error: null, success: true };
}

/** Admin edit of one payment row; recomputes the bill's total_paid from the ledger. */
export async function adminEditPayment(_prev: LedgerAdminState, formData: FormData): Promise<LedgerAdminState> {
  const employee = await requireCapability("employee_admin");
  const supabase = createServiceRoleClient();

  const paymentId = str(formData, "payment_id");
  const partyId = str(formData, "party_id");
  if (!paymentId || !partyId) return { error: "Missing payment/party reference.", success: false };

  const { data: payment } = await supabase
    .from("bill_pass_register_payments")
    .select("id, bill_pass_register_id")
    .eq("id", paymentId)
    .single();
  if (!payment) return { error: "Payment not found.", success: false };

  const { data: bill } = await supabase
    .from("bill_pass_register")
    .select("company_id")
    .eq("id", payment.bill_pass_register_id)
    .single();
  if (!bill || !employee.companyIds.includes(bill.company_id)) {
    return { error: "Payment's bill not in a company you can access.", success: false };
  }

  const amountStr = str(formData, "amount");
  const amount = Number(amountStr);
  if (!amountStr || !Number.isFinite(amount) || amount <= 0) {
    return { error: "Amount must be a positive number.", success: false };
  }
  const paymentDate = str(formData, "payment_date");
  if (!paymentDate) return { error: "Payment date is required.", success: false };

  const { error } = await supabase
    .from("bill_pass_register_payments")
    .update({
      amount,
      payment_date: paymentDate,
      payment_mode: strOrNull(formData, "payment_mode"),
      reference_no: strOrNull(formData, "reference_no"),
      remark: strOrNull(formData, "remark"),
    })
    .eq("id", paymentId);
  if (error) return { error: error.message, success: false };

  await recomputeTotalPaid(supabase, payment.bill_pass_register_id);
  await revalidateLedgers(supabase, partyId);
  return { error: null, success: true };
}

/**
 * 2026-09-15 — batch edit for a MERGED payment line. The ledger now
 * collapses an invoice's same-(date, mode, UTR) payment rows into one
 * line ("13 payments merged"); the Admin edit form on that line edits the
 * WHOLE batch: one total amount + shared date/mode/UTR/remark. The total
 * is re-split across the batch's rows proportionally to their current
 * split (rounding drift absorbed by the largest row), and every affected
 * bill's total_paid is recomputed from the ledger afterwards.
 */
export async function adminEditPaymentBatch(_prev: LedgerAdminState, formData: FormData): Promise<LedgerAdminState> {
  const employee = await requireCapability("employee_admin");
  const supabase = createServiceRoleClient();

  const ids = str(formData, "payment_ids").split(",").map((s) => s.trim()).filter(Boolean);
  const partyId = str(formData, "party_id");
  if (ids.length === 0 || !partyId) return { error: "Missing payment/party reference.", success: false };

  const amountStr = str(formData, "amount");
  const amount = Number(amountStr);
  if (!amountStr || !Number.isFinite(amount) || amount <= 0) {
    return { error: "Amount must be a positive number.", success: false };
  }
  const paymentDate = str(formData, "payment_date");
  if (!paymentDate) return { error: "Payment date is required.", success: false };

  const { data: rows } = await supabase
    .from("bill_pass_register_payments")
    .select("id, amount, bill_pass_register_id")
    .in("id", ids);
  if (!rows || rows.length !== ids.length) return { error: "Some payments in this batch were not found.", success: false };

  const billIds = Array.from(new Set(rows.map((r) => r.bill_pass_register_id)));
  const { data: bills } = await supabase.from("bill_pass_register").select("id, company_id").in("id", billIds);
  const allowed = new Set((bills ?? []).filter((b) => employee.companyIds.includes(b.company_id)).map((b) => b.id));
  if (rows.some((r) => !allowed.has(r.bill_pass_register_id))) {
    return { error: "Payment's bill not in a company you can access.", success: false };
  }

  if (amount < 0.01 * rows.length) {
    return { error: `Amount too small to split across ${rows.length} payment rows.`, success: false };
  }
  const split = splitBatchAmount(amount, rows.map((r) => Number(r.amount)));
  const sharedFields = {
    payment_date: paymentDate,
    payment_mode: strOrNull(formData, "payment_mode"),
    reference_no: strOrNull(formData, "reference_no"),
    remark: strOrNull(formData, "remark"),
  };
  for (let i = 0; i < rows.length; i++) {
    const { error } = await supabase
      .from("bill_pass_register_payments")
      .update({ amount: split[i], ...sharedFields })
      .eq("id", rows[i].id);
    if (error) return { error: error.message, success: false };
  }

  for (const billId of billIds) await recomputeTotalPaid(supabase, billId);
  await revalidateLedgers(supabase, partyId);
  return { error: null, success: true };
}

/** Batch delete for a merged payment line — removes every underlying row at once. */
export async function adminDeletePaymentBatch(paymentIds: string, partyId: string): Promise<LedgerAdminState> {
  const employee = await requireCapability("employee_admin");
  const supabase = createServiceRoleClient();

  const ids = paymentIds.split(",").map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0) return { error: "Missing payment reference.", success: false };

  const { data: rows } = await supabase
    .from("bill_pass_register_payments")
    .select("id, bill_pass_register_id")
    .in("id", ids);
  if (!rows || rows.length !== ids.length) return { error: "Some payments in this batch were not found.", success: false };

  const billIds = Array.from(new Set(rows.map((r) => r.bill_pass_register_id)));
  const { data: bills } = await supabase.from("bill_pass_register").select("id, company_id").in("id", billIds);
  const allowed = new Set((bills ?? []).filter((b) => employee.companyIds.includes(b.company_id)).map((b) => b.id));
  if (rows.some((r) => !allowed.has(r.bill_pass_register_id))) {
    return { error: "Payment's bill not in a company you can access.", success: false };
  }

  const { error } = await supabase.from("bill_pass_register_payments").delete().in("id", ids);
  if (error) return { error: error.message, success: false };

  for (const billId of billIds) await recomputeTotalPaid(supabase, billId);
  await revalidateLedgers(supabase, partyId);
  return { error: null, success: true };
}

// Proportional re-split of a new batch total across its rows, keeping each
// row's current share (all rows are > 0 by the table's CHECK constraint) and
// letting the largest row absorb the paise of rounding drift so the parts
// always sum back to exactly `total`.
function splitBatchAmount(total: number, weights: number[]): number[] {
  const wsum = weights.reduce((a, b) => a + b, 0) || 1;
  const raw = weights.map((w) => Math.max(0.01, Math.round(((total * w) / wsum) * 100) / 100));
  const drift = Math.round((total - raw.reduce((a, b) => a + b, 0)) * 100) / 100;
  const maxIdx = raw.indexOf(Math.max(...raw));
  raw[maxIdx] = Math.round((raw[maxIdx] + drift) * 100) / 100;
  return raw;
}

/** Admin delete of one payment; recomputes the bill's total_paid from the ledger. */
export async function adminDeletePayment(paymentId: string, partyId: string): Promise<LedgerAdminState> {
  const employee = await requireCapability("employee_admin");
  const supabase = createServiceRoleClient();

  const { data: payment } = await supabase
    .from("bill_pass_register_payments")
    .select("id, bill_pass_register_id")
    .eq("id", paymentId)
    .single();
  if (!payment) return { error: "Payment not found.", success: false };

  const { data: bill } = await supabase
    .from("bill_pass_register")
    .select("company_id")
    .eq("id", payment.bill_pass_register_id)
    .single();
  if (!bill || !employee.companyIds.includes(bill.company_id)) {
    return { error: "Payment's bill not in a company you can access.", success: false };
  }

  const { error } = await supabase.from("bill_pass_register_payments").delete().eq("id", paymentId);
  if (error) return { error: error.message, success: false };

  await recomputeTotalPaid(supabase, payment.bill_pass_register_id);
  await revalidateLedgers(supabase, partyId);
  return { error: null, success: true };
}

async function recomputeTotalPaid(supabase: ReturnType<typeof createServiceRoleClient>, billId: string) {
  // Same sum-from-ledger rule as recordBillPayment — balance_due is a
  // GENERATED column off total_paid, so fixing total_paid here fixes the
  // paid/pending status colors on the ledger automatically.
  const { data: payments } = await supabase
    .from("bill_pass_register_payments")
    .select("amount")
    .eq("bill_pass_register_id", billId);
  const totalPaid = (payments ?? []).reduce((sum, p) => sum + Number(p.amount), 0);
  await supabase.from("bill_pass_register").update({ total_paid: totalPaid }).eq("id", billId);
}
