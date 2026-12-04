-- 2026-12-05e — Employee Work Report RPC functions
-- Centralized activity logging for all OMS Core Functions
-- Two categories: Employee Activities and System Automation Activities

-- =============================================================================
-- log_employee_activity — Generic function to log any OMS activity
-- =============================================================================
-- Parameters:
--   p_employee_id       : Employee ID performing the action (NULL = system automation)
--   p_employee_name     : Employee name (denormalized)
--   p_module            : OMS module (orders, inventory, payments, shipping, finance, dispatch, photos, whatsapp, returns, hold, cancellation)
--   p_activity_type     : Type of activity (create, update, hold, cancel, return, stock_in, stock_update, reservation, deduction, release, invoice, credit_note, debit_note, refund, awb, courier, dispatch_invoice, closeup_photo, status_message, refund_processing)
--   p_order_id          : Related order ID (NULL if not applicable)
--   p_po_number         : PO/RF/RG number
--   p_transaction_id    : Related transaction ID (invoice_id, refund_id, etc.)
--   p_previous_data     : JSON of data before the activity
--   p_updated_data      : JSON of data after the activity
--   p_status            : 'success' or 'failed'
--   p_remarks           : Remarks/reason for the activity
--   p_report_type       : 'employee' or 'system'
--   p_system_id         : NULL for employee activities; links to system-generated entity
--
-- Returns:
--   The inserted employee_work_reports row ID
-- =============================================================================
CREATE OR REPLACE FUNCTION log_employee_activity(
  p_employee_id         uuid,
  p_employee_name       text,
  p_module              text,
  p_activity_type       text,
  p_order_id            uuid DEFAULT NULL,
  p_po_number           text DEFAULT NULL,
  p_transaction_id      text DEFAULT NULL,
  p_previous_data       jsonb DEFAULT '{}'::jsonb,
  p_updated_data        jsonb DEFAULT '{}'::jsonb,
  p_status              text DEFAULT 'success',
  p_remarks             text DEFAULT NULL,
  p_report_type         report_type DEFAULT 'employee',
  p_system_id           uuid DEFAULT NULL
)
RETURNS uuid AS $$
DECLARE
  v_employee_id_for_insert uuid;
  v_logged_by_employee_id_for_insert uuid;
  v_description text;
  v_report_type_final alias for p_report_type;
BEGIN
  -- Determine the employee IDs
  -- For employee activities: logged_by_employee_id = the acting employee, employee_id = the subject employee
  -- For system activities: logged_by_employee_id = NULL, employee_id = NULL (or can be set to context employee)
  
  IF p_report_type = 'employee' THEN
    v_employee_id_for_insert := p_employee_id;
    v_logged_by_employee_id_for_insert := p_employee_id;
  ELSE
    -- System automation: logged_by_employee_id stays NULL
    v_employee_id_for_insert := NULL;
    v_logged_by_employee_id_for_insert := NULL;
  END IF;

  -- Insert the employee work report
  -- The duplicate prevention unique constraint will handle: (employee_id, log_date, module, activity_type, system_id) WHERE report_type = 'employee'
  INSERT INTO employee_work_reports (
    logged_by_employee_id,
    employee_name,
    employee_id,
    report_type,
    system_id,
    module,
    activity_type,
    order_id,
    po_number,
    transaction_id,
    previous_data,
    updated_data,
    status,
    remarks,
    activity_date,
    activity_time
  ) VALUES (
    v_logged_by_employee_id_for_insert,
    p_employee_name,
    v_employee_id_for_insert,
    p_report_type,
    p_system_id,
    p_module,
    p_activity_type,
    p_order_id,
    p_po_number,
    p_transaction_id,
    p_previous_data,
    p_updated_data,
    p_status,
    p_remarks,
    CURRENT_DATE,
    NOW()
  )
  RETURNING id INTO RESULT;

  RETURN RESULT;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- =============================================================================
-- Convenience wrappers for each OMS module
-- =============================================================================

-- =============================================================================
-- Orders module logging
-- =============================================================================

-- Log order creation by employee
CREATE OR REPLACE FUNCTION log_order_create(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_ref_no           text,
  p_module           text DEFAULT 'orders'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'create',
  p_order_id          => p_order_id,
  p_po_number         => p_ref_no,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log order update by employee
CREATE OR REPLACE FUNCTION log_order_update(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_ref_no           text,
  p_previous_data    jsonb,
  p_updated_data     jsonb,
  p_module           text DEFAULT 'orders'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'update',
  p_order_id          => p_order_id,
  p_po_number         => p_ref_no,
  p_previous_data     => p_previous_data,
  p_updated_data      => p_updated_data,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log order hold by employee
CREATE OR REPLACE FUNCTION log_order_hold(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_ref_no           text,
  p_module           text DEFAULT 'orders'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'hold',
  p_order_id          => p_order_id,
  p_po_number         => p_ref_no,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log order cancellation by employee
CREATE OR REPLACE FUNCTION log_order_cancel(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_ref_no           text,
  p_module           text DEFAULT 'orders'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'cancel',
  p_order_id          => p_order_id,
  p_po_number         => p_ref_no,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log order return by employee
CREATE OR REPLACE FUNCTION log_order_return(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_ref_no           text,
  p_module           text DEFAULT 'orders'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'return',
  p_order_id          => p_order_id,
  p_po_number         => p_ref_no,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- =============================================================================
-- Inventory module logging
-- =============================================================================

-- Log stock in
CREATE OR REPLACE FUNCTION log_stock_in(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid DEFAULT NULL,
  p_po_number        text DEFAULT NULL,
  p_module           text DEFAULT 'inventory'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'stock_in',
  p_order_id          => p_order_id,
  p_po_number         => p_po_number,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log stock update
CREATE OR REPLACE FUNCTION log_stock_update(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid DEFAULT NULL,
  p_po_number        text DEFAULT NULL,
  p_module           text DEFAULT 'inventory'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'stock_update',
  p_order_id          => p_order_id,
  p_po_number         => p_po_number,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log reservation
CREATE OR REPLACE FUNCTION log_reservation(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_po_number        text,
  p_module           text DEFAULT 'inventory'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'reservation',
  p_order_id          => p_order_id,
  p_po_number         => p_po_number,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log deduction
CREATE OR REPLACE FUNCTION log_deduction(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid DEFAULT NULL,
  p_po_number        text DEFAULT NULL,
  p_module           text DEFAULT 'inventory'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'deduction',
  p_order_id          => p_order_id,
  p_po_number         => p_po_number,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log stock release
CREATE OR REPLACE FUNCTION log_stock_release(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid DEFAULT NULL,
  p_po_number        text DEFAULT NULL,
  p_module           text DEFAULT 'inventory'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'release',
  p_order_id          => p_order_id,
  p_po_number         => p_po_number,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- =============================================================================
-- Payments module logging
-- =============================================================================

-- Log invoice generation
CREATE OR REPLACE FUNCTION log_invoice_generate(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_invoice_id       uuid,
  p_module           text DEFAULT 'payments'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'invoice',
  p_order_id          => p_order_id,
  p_transaction_id    => p_invoice_id,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log credit note creation
CREATE OR REPLACE FUNCTION log_credit_note(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_ref_no           text,
  p_module           text DEFAULT 'payments'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'credit_note',
  p_order_id          => p_order_id,
  p_po_number         => p_ref_no,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log debit note creation
CREATE OR REPLACE FUNCTION log_debit_note(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_ref_no           text,
  p_module           text DEFAULT 'payments'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'debit_note',
  p_order_id          => p_order_id,
  p_po_number         => p_ref_no,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log refund processing
CREATE OR REPLACE FUNCTION log_refund_process(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_ref_no           text,
  p_module           text DEFAULT 'payments'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'refund',
  p_order_id          => p_order_id,
  p_po_number         => p_ref_no,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- =============================================================================
-- Shipping module logging
-- =============================================================================

-- Log AWB assignment
CREATE OR REPLACE FUNCTION log_awb_assignment(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_awb_number       text,
  p_module           text DEFAULT 'shipping'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'awb',
  p_order_id          => p_order_id,
  p_transaction_id    => p_awb_number,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log courier assignment
CREATE OR REPLACE FUNCTION log_courier_assignment(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_module           text DEFAULT 'shipping'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'courier',
  p_order_id          => p_order_id,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- =============================================================================
-- Dispatch module logging
-- =============================================================================

-- Log dispatch invoice generation
CREATE OR REPLACE FUNCTION log_dispatch_invoice(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_module           text DEFAULT 'dispatch'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'dispatch_invoice',
  p_order_id          => p_order_id,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log dispatch completion
CREATE OR REPLACE FUNCTION log_dispatch_completion(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_module           text DEFAULT 'dispatch'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'dispatch_completion',
  p_order_id          => p_order_id,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- =============================================================================
-- Photos module logging
-- =============================================================================

-- Log close-up photo upload
CREATE OR REPLACE FUNCTION log_closeup_photo(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_module           text DEFAULT 'photos'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'closeup_photo',
  p_order_id          => p_order_id,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- =============================================================================
-- WhatsApp module logging
-- =============================================================================

-- Log status message sent
CREATE OR REPLACE FUNCTION log_whatsapp_message(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_module           text DEFAULT 'whatsapp'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'status_message',
  p_order_id          => p_order_id,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- =============================================================================
-- Returns module logging
-- =============================================================================

-- Log return processing
CREATE OR REPLACE FUNCTION log_return_processing(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_ref_no           text,
  p_module           text DEFAULT 'returns'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'return_processing',
  p_order_id          => p_order_id,
  p_po_number         => p_ref_no,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- Log return cancellation
CREATE OR REPLACE FUNCTION log_return_cancel(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_ref_no           text,
  p_module           text DEFAULT 'returns'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'cancel', -- reuse 'cancel' activity_type for returns context
  p_order_id          => p_order_id,
  p_po_number         => p_ref_no,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- =============================================================================
-- Hold module logging
-- =============================================================================

-- Log hold action
CREATE OR REPLACE FUNCTION log_hold_action(
  p_employee_id      uuid,
  p_employee_name    text,
  p_order_id         uuid,
  p_ref_no           text,
  p_module           text DEFAULT 'hold'
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => p_employee_id,
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => 'hold',
  p_order_id          => p_order_id,
  p_po_number         => p_ref_no,
  p_report_type       => 'employee',
  p_system_id         => p_order_id
);

-- =============================================================================
-- Automation: System-generated activity logging
-- =============================================================================

-- System automatically logs activities that happen without direct employee action
-- This is called from backend triggers/RPCs when system events occur
CREATE OR REPLACE FUNCTION log_system_activity(
  p_employee_name    text,     -- The employee whose workflow is affected (or 'SYSTEM')
  p_module           text,
  p_activity_type    text,
  p_order_id         uuid DEFAULT NULL,
  p_po_number        text DEFAULT NULL,
  p_transaction_id   text DEFAULT NULL,
  p_previous_data    jsonb DEFAULT '{}'::jsonb,
  p_updated_data     jsonb DEFAULT '{}'::jsonb,
  p_module_specific  jsonb DEFAULT '{}'::jsonb -- additional module-specific data
)
RETURNS uuid AS
SELECT log_employee_activity(
  p_employee_id       => NULL,         -- System automation: no employee who performed it
  p_employee_name     => p_employee_name,
  p_module            => p_module,
  p_activity_type     => p_activity_type,
  p_order_id          => p_order_id,
  p_po_number         => p_po_number,
  p_transaction_id    => p_transaction_id,
  p_previous_data     => p_previous_data,
  p_updated_data      => p_updated_data,
  p_status            => 'success',
  p_remarks           => NULL,
  p_report_type       => 'system',     -- System automation category
  p_system_id         => p_order_id    -- Links to the source entity
);
$$ LANGUAGE sql SECURITY DEFINER;

-- Grant execution permissions
GRANT EXECUTE ON FUNCTION log_employee_activity(uuid, text, text, text, uuid, text, text, jsonb, jsonb, text, text, report_type, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION log_order_create(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_order_update(uuid, text, uuid, text, jsonb, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION log_order_hold(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_order_cancel(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_order_return(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_stock_in(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_stock_update(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_reservation(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_deduction(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_stock_release(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_invoice_generate(uuid, text, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION log_credit_note(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_debit_note(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_refund_process(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_awb_assignment(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_courier_assignment(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION log_dispatch_invoice(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION log_dispatch_completion(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION log_closeup_photo(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION log_whatsapp_message(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION log_return_processing(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_return_cancel(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_hold_action(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION log_system_activity(text, text, text, uuid, text, text, jsonb, jsonb) TO service_role;