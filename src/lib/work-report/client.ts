/**
 * Employee Work Report RPC helpers
 * 2026-12-05e — wraps the 35+ new RPC functions for centralized activity logging.
 * All functions wrap calls in try/catch so a logging failure can NEVER block or
 * slow down the primary OMS action. Errors are caught and silently swallowed,
 * matching the codebase convention (e.g. WhatsApp notify, audit logging).
 *
 * Import from "@/lib/work-report/client" in any action file.
 */

import { createServiceRoleClient } from "@/lib/supabase/server";
import type { Json } from "@/types/database";

/**
 * Ensures an employee work report exists for an order update activity.
 * Never blocks the calling action — errors are caught and logged to console.
 */
export async function logOrderCreate(
  employeeId: string,
  employeeName: string,
  orderId: string,
  refNo: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_order_create", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_ref_no: refNo,
    });
    if (error) console.error(`[work-report] logOrderCreate failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logOrderCreate exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for an order update activity.
 * Never blocks the calling action — errors are caught and silently swallowed.
 *
 * The RPC requires both snapshots: pass what changed where the caller has it,
 * otherwise the row records the update without a diff.
 */
export async function logOrderUpdate(
  employeeId: string,
  employeeName: string,
  orderId: string,
  refNo: string,
  previousData?: Json | null,
  updatedData?: Json | null
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_order_update", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_ref_no: refNo,
      p_previous_data: previousData ?? {},
      p_updated_data: updatedData ?? {},
    });
    if (error) console.error(`[work-report] logOrderUpdate failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logOrderUpdate exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for a hold activity.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logOrderHold(
  employeeId: string,
  employeeName: string,
  orderId: string,
  refNo: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_order_hold", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_ref_no: refNo,
    });
    if (error) console.error(`[work-report] logOrderHold failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logOrderHold exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for a cancellation activity.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logOrderCancel(
  employeeId: string,
  employeeName: string,
  orderId: string,
  refNo: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_order_cancel", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_ref_no: refNo,
    });
    if (error) console.error(`[work-report] logOrderCancel failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logOrderCancel exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for a return activity.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logOrderReturn(
  employeeId: string,
  employeeName: string,
  orderId: string,
  refNo: string | null
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_order_return", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_ref_no: refNo,
    });
    if (error) console.error(`[work-report] logOrderReturn failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logOrderReturn exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for stock-in activity.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logStockIn(
  employeeId: string,
  employeeName: string,
  orderId: string | null,
  poNumber: string | null
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_stock_in", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_po_number: poNumber,
    });
    if (error) console.error(`[work-report] logStockIn failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logStockIn exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for stock update activity.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logStockUpdate(
  employeeId: string,
  employeeName: string,
  orderId: string | null,
  poNumber: string | null
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_stock_update", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_po_number: poNumber,
    });
    if (error) console.error(`[work-report] logStockUpdate failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logStockUpdate exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for a reservation activity.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logReservation(
  employeeId: string,
  employeeName: string,
  orderId: string,
  poNumber: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_reservation", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_po_number: poNumber,
    });
    if (error) console.error(`[work-report] logReservation failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logReservation exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for a deduction activity.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logDeduction(
  employeeId: string,
  employeeName: string,
  orderId: string | null,
  poNumber: string | null
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_deduction", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_po_number: poNumber,
    });
    if (error) console.error(`[work-report] logDeduction failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logDeduction exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for a stock release activity.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logStockRelease(
  employeeId: string,
  employeeName: string,
  orderId: string | null,
  poNumber: string | null
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_stock_release", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_po_number: poNumber,
    });
    if (error) console.error(`[work-report] logStockRelease failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logStockRelease exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for invoice generation.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logInvoiceGenerate(
  employeeId: string,
  employeeName: string,
  orderId: string | null,
  invoiceId: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_invoice_generate", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_invoice_id: invoiceId,
    });
    if (error) console.error(`[work-report] logInvoiceGenerate failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logInvoiceGenerate exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for credit note creation.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logCreditNote(
  employeeId: string,
  employeeName: string,
  orderId: string,
  refNo: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_credit_note", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_ref_no: refNo,
    });
    if (error) console.error(`[work-report] logCreditNote failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logCreditNote exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for debit note creation.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logDebitNote(
  employeeId: string,
  employeeName: string,
  orderId: string,
  refNo: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_debit_note", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_ref_no: refNo,
    });
    if (error) console.error(`[work-report] logDebitNote failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logDebitNote exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for refund processing.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logRefundProcess(
  employeeId: string,
  employeeName: string,
  orderId: string,
  refNo: string | null
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_refund_process", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_ref_no: refNo,
    });
    if (error) console.error(`[work-report] logRefundProcess failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logRefundProcess exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for AWB assignment.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logAwbAssignment(
  employeeId: string,
  employeeName: string,
  orderId: string,
  awbNumber: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_awb_assignment", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_awb_number: awbNumber,
    });
    if (error) console.error(`[work-report] logAwbAssignment failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logAwbAssignment exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for courier assignment.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logCourierAssignment(
  employeeId: string,
  employeeName: string,
  orderId: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_courier_assignment", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
    });
    if (error) console.error(`[work-report] logCourierAssignment failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logCourierAssignment exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for dispatch invoice generation.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logDispatchInvoice(
  employeeId: string,
  employeeName: string,
  orderId: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_dispatch_invoice", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
    });
    if (error) console.error(`[work-report] logDispatchInvoice failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logDispatchInvoice exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for dispatch completion.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logDispatchCompletion(
  employeeId: string,
  employeeName: string,
  orderId: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_dispatch_completion", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
    });
    if (error) console.error(`[work-report] logDispatchCompletion failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logDispatchCompletion exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for close-up photo upload.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logCloseupPhoto(
  employeeId: string,
  employeeName: string,
  orderId: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_closeup_photo", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
    });
    if (error) console.error(`[work-report] logCloseupPhoto failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logCloseupPhoto exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for WhatsApp status message.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logWhatsAppMessage(
  employeeId: string,
  employeeName: string,
  orderId: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_whatsapp_message", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
    });
    if (error) console.error(`[work-report] logWhatsAppMessage failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logWhatsAppMessage exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for return processing.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logReturnProcessing(
  employeeId: string,
  employeeName: string,
  orderId: string,
  refNo: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_return_processing", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_ref_no: refNo,
    });
    if (error) console.error(`[work-report] logReturnProcessing failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logReturnProcessing exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for a cancelled return.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logReturnCancel(
  employeeId: string,
  employeeName: string,
  orderId: string,
  refNo: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_return_cancel", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_ref_no: refNo,
    });
    if (error) console.error(`[work-report] logReturnCancel failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logReturnCancel exception:`, e);
  }
}

/**
 * Ensures an employee work report exists for hold action.
 * Never blocks the calling action — errors are caught and silently swallowed.
 */
export async function logHoldAction(
  employeeId: string,
  employeeName: string,
  orderId: string,
  refNo: string
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_hold_action", {
      p_employee_id: employeeId,
      p_employee_name: employeeName,
      p_order_id: orderId,
      p_ref_no: refNo,
    });
    if (error) console.error(`[work-report] logHoldAction failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logHoldAction exception:`, e);
  }
}

/**
 * Ensures a system-generated work report exists (for backend triggers,
 * cron jobs, automation events, etc.).
 * Never blocks — errors are silently caught.
 */
export async function logSystemActivity(
  employeeName: string,
  module: string,
  activityType: string,
  orderId: string | null,
  poNumber: string | null,
  transactionId: string | null,
  previousData?: Json | null,
  updatedData?: Json | null
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { error } = await supabase.rpc("log_system_activity", {
      p_employee_name: employeeName,
      p_module: module,
      p_activity_type: activityType,
      p_order_id: orderId,
      p_po_number: poNumber,
      p_transaction_id: transactionId,
      p_previous_data: previousData ?? {},
      p_updated_data: updatedData ?? {},
    });
    if (error) console.error(`[work-report] logSystemActivity failed: ${error.message}`);
  } catch (e) {
    console.error(`[work-report] logSystemActivity exception:`, e);
  }
}