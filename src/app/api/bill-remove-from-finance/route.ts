import { createServiceRoleClient } from "@/lib/supabase/server";
import { logAudit } from "@/lib/audit/log-audit";
import { requireCapability, UnauthorizedError, ForbiddenError } from "@/lib/auth/require-capability";

export async function POST(request: Request) {
  let employee;
  try {
    employee = await requireCapability("permissions_admin");
  } catch (err) {
    if (err instanceof UnauthorizedError) return new Response("Not signed in.", { status: 401 });
    if (err instanceof ForbiddenError) return new Response("Forbidden.", { status: 403 });
    throw err;
  }

  const { bill_pass_register_id } = await request.json();

  if (!bill_pass_register_id) {
    return new Response("Bill ID required", { status: 400 });
  }

  const supabase = createServiceRoleClient();

  // Fetch the bill to check its source and status
  const { data: bill, error: billError } = await supabase
    .from("bill_pass_register")
    .select("id, company_id, source, total_paid, invoice_no, vendor_invoice_no")
    .eq("id", bill_pass_register_id)
    .single();

  if (billError || !bill) {
    return new Response("Bill not found", { status: 404 });
  }

  if (!employee.companyIds.includes(bill.company_id)) {
    return new Response("You don't have access to this bill's company", { status: 403 });
  }

  // Block if payments recorded, unless Admin
  if (Number(bill.total_paid ?? 0) > 0 && !employee.capabilities.includes("permissions_admin")) {
    return new Response("Payments have been recorded against this bill, so it's locked", { status: 403 });
  }

  // Delete the bill_pass_register row
  const { error: deleteError } = await supabase.from("bill_pass_register").delete().eq("id", bill_pass_register_id);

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
    changes: { source: bill.source, total_paid: bill.total_paid, removedBy: employee.name },
  });

  return new Response("Bill removed from finance register", { status: 200 });
}