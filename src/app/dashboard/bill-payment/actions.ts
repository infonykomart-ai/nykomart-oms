"use server";

// Bill Payment (round 11) — the bill_payment dashboard tile ("Bill-payment
// entry (not yet built in the source system)" per its own seed comment)
// records an actual payment against an existing bill_pass_register row.
// bill_pass_register.total_paid used to be a plain hand-typed number with
// no audit trail; this adds a real payments ledger
// (bill_pass_register_payments — see
// db/2026-08-12-round11-unbuilt-dashboard-sections.sql) and recomputes
// total_paid as the SUM of it on every insert, so the two can never drift.
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { logAudit } from "@/lib/audit/log-audit";
import { resolveFinanceBillRows } from "@/lib/ledger/bill-finance-rows";
import { revalidatePath } from "next/cache";

export type RecordPaymentState = { error: string | null; success: boolean };

function str(formData: FormData, key: string): string {
  return String(formData.get(key) ?? "").trim();
}
function strOrNull(formData: FormData, key: string): string | null {
  const v = str(formData, key);
  return v ? v : null;
}

export async function recordBillPayment(_prev: RecordPaymentState, formData: FormData): Promise<RecordPaymentState> {
  const employee = await requireCapability("bill_payment");
  const supabase = createServiceRoleClient();

  const billId = str(formData, "bill_pass_register_id");
  const amountStr = str(formData, "amount");
  const amount = Number(amountStr);
  const paymentDate = str(formData, "payment_date");

  if (!billId) return { error: "Bill not specified.", success: false };
  if (!amountStr || !Number.isFinite(amount) || amount <= 0) {
    return { error: "Payment amount must be a positive number.", success: false };
  }
  if (!paymentDate) return { error: "Payment date is required.", success: false };

  const { data: bill, error: billError } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, balance_due")
    .eq("id", billId)
    .single();
  if (billError || !bill) return { error: "Bill not found.", success: false };
  if (!employee.companyIds.includes(bill.company_id)) {
    return { error: "You don't have access to this bill's company.", success: false };
  }
  if (Number(bill.balance_due) <= 0) {
    return { error: "This bill has no balance due.", success: false };
  }

  const { error: insertError } = await supabase.from("bill_pass_register_payments").insert({
    bill_pass_register_id: billId,
    amount,
    payment_date: paymentDate,
    payment_mode: strOrNull(formData, "payment_mode"),
    reference_no: strOrNull(formData, "reference_no"),
    remark: strOrNull(formData, "remark"),
    entered_by: employee.id,
  });
  if (insertError) return { error: insertError.message, success: false };

  // Recompute total_paid from the payments ledger (never trust an
  // incremented value client-side — a concurrent second payment could
  // race it) — see this file's header comment.
  const { data: payments } = await supabase
    .from("bill_pass_register_payments")
    .select("amount")
    .eq("bill_pass_register_id", billId);
  const totalPaid = (payments ?? []).reduce((sum, p) => sum + Number(p.amount), 0);

  const { error: updateError } = await supabase
    .from("bill_pass_register")
    .update({ total_paid: totalPaid, payment_by_employee_id: employee.id })
    .eq("id", billId);
  if (updateError) return { error: updateError.message, success: false };

  revalidatePath("/dashboard/bill-payment");
  return { error: null, success: true };
}

// -----------------------------------------------------------------------
// Bulk payment — 2026-08-17. "FEDEX KE YA UPS KE 5 BILL EK SATH PAYMENT
// KIYA HAI UN SABHI KO SELECT KAR KE EK SATH PAYMENT REFRANCE UPDATE KAR
// SAKE" — when several bills from the same party were paid together in one
// bank transaction, select all of them and enter the payment date/mode/
// reference/remark ONCE instead of repeating "Record Payment" per row. The
// amount is still per-bill (defaults to that bill's balance due, but stays
// editable in case only part of a bill was covered by that transaction),
// while date/mode/reference_no/remark are shared across every selected
// bill. Same "keep going, report per-item" tolerance as Purchase Bill
// Multi / the chalan forms — one bad row shouldn't roll back the rest,
// and the caller needs to see exactly which ones actually went through.
// -----------------------------------------------------------------------

export type BulkPaymentState = {
  error: string | null;
  success: { results: { billId: string; label: string; ok: boolean; error: string | null }[] } | null;
};

export async function recordBulkBillPayment(_prev: BulkPaymentState, formData: FormData): Promise<BulkPaymentState> {
  const employee = await requireCapability("bill_payment");
  const supabase = createServiceRoleClient();

  const paymentDate = str(formData, "payment_date");
  if (!paymentDate) return { error: "Payment date is required.", success: null };
  const paymentMode = strOrNull(formData, "payment_mode");
  const referenceNo = strOrNull(formData, "reference_no");
  const remark = strOrNull(formData, "remark");

  let billIds: string[];
  try {
    billIds = JSON.parse(str(formData, "bill_ids_json") || "[]");
  } catch {
    return { error: "Invalid selection — please retry.", success: null };
  }
  if (!billIds.length) return { error: "Select at least one bill.", success: null };

  const results: { billId: string; label: string; ok: boolean; error: string | null }[] = [];

  for (const billId of billIds) {
    const amountStr = str(formData, `amount_${billId}`);
    const amount = Number(amountStr);

    const { data: bill, error: billError } = await supabase
      .from("bill_pass_register")
      .select("id, company_id, balance_due, invoice_no, vendor_invoice_no")
      .eq("id", billId)
      .single();
    const label = bill?.invoice_no || bill?.vendor_invoice_no || billId;

    if (billError || !bill) {
      results.push({ billId, label, ok: false, error: "Bill not found." });
      continue;
    }
    if (!employee.companyIds.includes(bill.company_id)) {
      results.push({ billId, label, ok: false, error: "You don't have access to this bill's company." });
      continue;
    }
    if (!amountStr || !Number.isFinite(amount) || amount <= 0) {
      results.push({ billId, label, ok: false, error: "Amount must be a positive number." });
      continue;
    }
    if (Number(bill.balance_due) <= 0) {
      results.push({ billId, label, ok: false, error: "This bill has no balance due." });
      continue;
    }
    if (amount > Number(bill.balance_due) + 0.01) {
      results.push({ billId, label, ok: false, error: `Amount exceeds balance due (${Number(bill.balance_due).toFixed(2)}).` });
      continue;
    }

    const { error: insertError } = await supabase.from("bill_pass_register_payments").insert({
      bill_pass_register_id: billId,
      amount,
      payment_date: paymentDate,
      payment_mode: paymentMode,
      reference_no: referenceNo,
      remark,
      entered_by: employee.id,
    });
    if (insertError) {
      results.push({ billId, label, ok: false, error: insertError.message });
      continue;
    }

    // Same recompute-from-ledger approach as the single-bill path above.
    const { data: payments } = await supabase
      .from("bill_pass_register_payments")
      .select("amount")
      .eq("bill_pass_register_id", billId);
    const totalPaid = (payments ?? []).reduce((sum, p) => sum + Number(p.amount), 0);

    const { error: updateError } = await supabase
      .from("bill_pass_register")
      .update({ total_paid: totalPaid, payment_by_employee_id: employee.id })
      .eq("id", billId);

    results.push({ billId, label, ok: !updateError, error: updateError?.message ?? null });
  }

  revalidatePath("/dashboard/bill-payment");
  return { error: null, success: { results } };
}

// -----------------------------------------------------------------------
// Remove a Bill Pass Register entry from the Finance ledger — 2026-12-05.
// Users sometimes send wrong bills to finance and need a way to remove them.
// This action unlinks a bill_pass_register row from finance, with different
// handling based on source type:
//   - source = 'purchase_bill' / 'freight_bill' / 'duty_tax_bill': deletes the
//     auto-mirrored row (keeps the source purchase/courier bill intact)
//   - source IS NULL (manual/imported): deletes the row directly
// Admin capability required — same gate as other finance operations.
// -----------------------------------------------------------------------

export type RemoveBillState = { error: string | null; success: boolean };

export async function removeBillFromFinance(_prev: RemoveBillState, formData: FormData): Promise<RemoveBillState> {
  const employee = await requireCapability("permissions_admin");
  const supabase = createServiceRoleClient();

  const billId = str(formData, "bill_pass_register_id");
  // 2026-12-07 — "unlink from all companies": remove this invoice's WHOLE
  // finance footprint (every item row, in every company this login can reach)
  // instead of just the row clicked. See src/lib/ledger/bill-finance-rows.ts.
  const allCompanies = str(formData, "all_companies") === "1";
  if (!billId) return { error: "Bill not specified.", success: false };

  const { data: bill, error: billError } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, source, source_id, party_id, vendor_invoice_no, invoice_date, total_paid, invoice_no")
    .eq("id", billId)
    .single();
  if (billError || !bill) return { error: "Bill not found.", success: false };
  if (!employee.companyIds.includes(bill.company_id)) {
    return { error: "You don't have access to this bill's company.", success: false };
  }

  // Decide whether we can delete the mirror row or must block.
  // source = 'purchase_bill' / 'freight_bill' / 'duty_tax_bill' are auto-created,
  // so we delete their mirror row (source row stays intact).
  // source IS NULL means manual entry — safe to delete directly.
  // Any other source is refused to prevent accidental data loss.
  let mirrorDeleteOk = false;
  if (bill.source === "purchase_bill" || bill.source === "freight_bill" || bill.source === "duty_tax_bill") {
    mirrorDeleteOk = true;
  } else if (!bill.source) {
    mirrorDeleteOk = true;
  }
  if (!mirrorDeleteOk) {
    return {
      error: `Cannot remove this bill from finance — its source is "${bill.source}". Only purchase_bill, freight_bill, duty_tax_bill, and manual entries can be removed from the finance register.`,
      success: false,
    };
  }

  // Which rows go? One row, or the whole document across every company.
  const rows = allCompanies ? await resolveFinanceBillRows(supabase, bill) : [bill];
  const targets = rows.filter((r) => employee.companyIds.includes(r.company_id));
  if (targets.length === 0) {
    return { error: "This bill is not in a company you have access to.", success: false };
  }

  // 2026-12-05 — blocks if payments recorded, to preserve audit integrity.
  // Only Admin can override if truly needed.
  if (
    targets.some((r) => Number(r.total_paid ?? 0) > 0) &&
    !employee.capabilities.includes("permissions_admin")
  ) {
    return {
      error: "Payments have been recorded against this bill, so it's locked — only an Admin can remove it.",
      success: false,
    };
  }

  // For auto-created bills (purchase_bill/freight_bill/duty_tax_bill) this
  // deletes the mirrored bill_pass_register row(s) only — the source
  // purchase_bills / freight_bills row is kept. Manual entries delete directly.
  const removedIds = targets.map((r) => r.id);
  const { error } = await supabase.from("bill_pass_register").delete().in("id", removedIds);
  if (error) return { error: error.message, success: false };

  // 2026-12-05 — log the removal to audit_log for the Admin trail.
  await logAudit(supabase, {
    companyId: bill.company_id,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "bill_pass_register.removed_from_finance",
    entityType: "bill_pass_register",
    entityId: billId,
    entityLabel: bill.invoice_no ?? bill.vendor_invoice_no ?? billId,
    changes: {
      source: bill.source,
      total_paid: bill.total_paid,
      removedBy: employee.name,
      all_companies: allCompanies,
      removed_count: removedIds.length,
      removed_company_ids: Array.from(new Set(targets.map((r) => r.company_id))),
    },
  });

  revalidatePath("/dashboard/bill-payment");
  return { error: null, success: true };
}

// Legacy: updateBillPassRegisterEntry unchanged below
// -----------------------------------------------------------------------
// Edit a Bill Pass Register entry — 2026-08-17. "SABHI PARKAR KE BILL"
// (all bill types) needed an update option; Bill Pass Register had none at
// all before this (only "record a payment"). Deliberately restricted to
// rows where source IS NULL — i.e. manually typed in, or imported (like
// today's NYKO-PNB/RUGARA-PNB bank-ledger import), directly on this table.
// Rows with source = 'purchase_bill' / 'freight_bill' / 'duty_tax_bill' /
// 'salary_payment' / 'employee_advance' are auto-mirrored FROM another
// table (see schema.sql's comment on bill_pass_register.source) — editing
// the mirror here instead of the real source row would desync the two, so
// those should be edited at their source (Purchase Bill already has an
// edit form; Courier/Duty Bill now do too, as of this same round).
// total_paid is intentionally not editable here either — it's tracked only
// through the payment ledger above (recordBillPayment/recordBulkBillPayment),
// same reasoning as the payment-import SQL generated earlier today: never
// let a hand-typed number silently overwrite what the itemized ledger says.
// -----------------------------------------------------------------------
export type EditBillState = { error: string | null; success: boolean };

export async function updateBillPassRegisterEntry(_prev: EditBillState, formData: FormData): Promise<EditBillState> {
  const employee = await requireCapability("bill_payment");
  const supabase = createServiceRoleClient();

  const billId = str(formData, "bill_pass_register_id");
  if (!billId) return { error: "Bill not specified.", success: false };

  const { data: bill, error: billError } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, source, total_paid")
    .eq("id", billId)
    .single();
  if (billError || !bill) return { error: "Bill not found.", success: false };
  if (!employee.companyIds.includes(bill.company_id)) {
    return { error: "You don't have access to this bill's company.", success: false };
  }
  // 2026-09-13 — "agar us bill ke against payment refrence add ho gaya ya
  // uska payment ho gaya ho to phir uski entry edit SIRF ADMIN se ho, baki
  // ki entry chalu rahe": once any payment is recorded against a bill the
  // entry is payment-locked — editing it would change what those payments
  // were computed against. Non-Admin viewers never see the Edit button
  // (bill-payment-list.tsx), and this server-side re-check stops a
  // hand-crafted submit even if the UI were bypassed.
  if (Number(bill.total_paid ?? 0) > 0 && !employee.capabilities.includes("permissions_admin")) {
    return {
      error: "Payments have been recorded against this bill, so its entry is locked — only an Admin can edit it.",
      success: false,
    };
  }
  if (bill.source) {
    return {
      error: `This entry was auto-created from a ${bill.source.replace("_", " ")} — edit it there instead, not here (keeps the two in sync).`,
      success: false,
    };
  }

  const totalAmtStr = str(formData, "total_amt");
  const totalAmt = Number(totalAmtStr);
  if (!totalAmtStr || !Number.isFinite(totalAmt) || totalAmt < 0) {
    return { error: "Total Amt must be a non-negative number.", success: false };
  }

  const { error } = await supabase
    .from("bill_pass_register")
    .update({
      invoice_no: strOrNull(formData, "invoice_no"),
      vendor_invoice_no: strOrNull(formData, "vendor_invoice_no"),
      invoice_date: strOrNull(formData, "invoice_date"),
      invoice_recv_date: strOrNull(formData, "invoice_recv_date"),
      total_amt: totalAmt,
      credit_note_amt: Number(str(formData, "credit_note_amt")) || 0,
      party_id: strOrNull(formData, "party_id"),
      party_type: strOrNull(formData, "party_type"),
      remark: strOrNull(formData, "remark"),
    })
    .eq("id", billId);
  if (error) return { error: error.message, success: false };

  revalidatePath("/dashboard/bill-payment");
  return { error: null, success: true };
}
