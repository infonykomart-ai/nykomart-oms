import { createServiceRoleClient } from "@/lib/supabase/server";
import { logAudit } from "@/lib/audit/log-audit";
import { requireCapability, UnauthorizedError, ForbiddenError } from "@/lib/auth/require-capability";
import { resolveFinanceBillRows } from "@/lib/ledger/bill-finance-rows";

export async function POST(request: Request) {
  let employee;
  try {
    employee = await requireCapability("permissions_admin");
  } catch (err) {
    if (err instanceof UnauthorizedError) return new Response("Not signed in.", { status: 401 });
    if (err instanceof ForbiddenError) return new Response("Forbidden.", { status: 403 });
    throw err;
  }

  const { bill_pass_register_id, all_companies } = await request.json();

  if (!bill_pass_register_id) {
    return new Response("Bill ID required", { status: 400 });
  }

  const supabase = createServiceRoleClient();

  // Fetch the bill to check its source and status
  const { data: bill, error: billError } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, source, source_id, party_id, vendor_invoice_no, invoice_date, total_paid, invoice_no")
    .eq("id", bill_pass_register_id)
    .single();

  if (billError || !bill) {
    return new Response("Bill not found", { status: 404 });
  }

  if (!employee.companyIds.includes(bill.company_id)) {
    return new Response("You don't have access to this bill's company", { status: 403 });
  }

  // Only the finance mirrors of these sources (and manual entries) may be
  // removed here — an auto-created row is deleted, the source bill is kept.
  const removableSource =
    bill.source === "purchase_bill" ||
    bill.source === "freight_bill" ||
    bill.source === "duty_tax_bill" ||
    !bill.source;
  if (!removableSource) {
    return new Response(
      `Cannot remove this bill from finance — its source is "${bill.source}". Only purchase_bill, freight_bill, duty_tax_bill, and manual entries can be removed from the finance register.`,
      { status: 400 }
    );
  }

  // 2026-12-07 — "unlink from all companies": a Purchase/Printing invoice is
  // ONE document stored as one finance row PER ITEM, and older invoices can sit
  // split across companies. Removing only the clicked row left the rest of the
  // invoice payable in this and the other companies. With all_companies the
  // whole document is resolved and removed; otherwise just this row.
  const allCompanies = all_companies === true;
  const rows = allCompanies ? await resolveFinanceBillRows(supabase, bill) : [bill];
  const targets = rows.filter((r) => employee.companyIds.includes(r.company_id));

  if (targets.length === 0) {
    return new Response("This bill is not in a company you have access to", { status: 403 });
  }

  // Block if payments recorded on ANY row being removed, unless Admin
  if (
    targets.some((r) => Number(r.total_paid ?? 0) > 0) &&
    !employee.capabilities.includes("permissions_admin")
  ) {
    return new Response("Payments have been recorded against this bill, so it's locked", { status: 403 });
  }

  // Delete the bill_pass_register row(s)
  const removedIds = targets.map((r) => r.id);
  const { error: deleteError } = await supabase.from("bill_pass_register").delete().in("id", removedIds);

  if (deleteError) {
    return new Response(deleteError.message, { status: 500 });
  }

  // Log the removal to audit_log
  await logAudit(supabase, {
    companyId: bill.company_id,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "bill_pass_register.removed_from_finance",
    entityType: "bill_pass_register",
    entityId: bill_pass_register_id,
    entityLabel: bill.invoice_no ?? bill.vendor_invoice_no ?? bill_pass_register_id,
    changes: {
      source: bill.source,
      total_paid: bill.total_paid,
      removedBy: employee.name,
      all_companies: allCompanies,
      removed_count: removedIds.length,
      removed_company_ids: Array.from(new Set(targets.map((r) => r.company_id))),
    },
  });

  return new Response(
    allCompanies
      ? `Bill removed from the finance register in all companies (${removedIds.length} row${removedIds.length === 1 ? "" : "s"})`
      : "Bill removed from finance register",
    { status: 200 }
  );
}
