"use server";

// 2026-12-18 — per-row "Check" button on Courier Ops -> Track Shipments.
// Same shared poller as the cron and the order page's "Check tracking now":
// asks the courier for this shipment's AWB right now and revalidates so the
// Order Status column updates immediately.
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { pollTrackingTargets } from "@/lib/couriers/poll-all-tracking";
import { pollableFamilyForCourierName } from "@/lib/couriers/tracking-poll";

export type ShipmentCheckState = { error: string | null; message: string | null };

const COURIER_LABEL: Record<string, string> = {
  fedex: "FedEx",
  ups: "UPS",
  aramex: "Aramex",
  delhivery: "Delhivery",
  shiprocket: "Shiprocket",
  dhl: "DHL",
  bluedart: "Blue Dart",
  other: "Other",
};

export async function refreshShipmentTracking(
  _prev: ShipmentCheckState,
  formData: FormData
): Promise<ShipmentCheckState> {
  const employee = await requireCapability("courier_booking_shipment");
  const supabase = createServiceRoleClient();
  const shipmentId = String(formData.get("shipment_id") ?? "").trim();
  if (!shipmentId) return { error: "Missing shipment.", message: null };

  const { data: shipment } = await supabase
    .from("courier_shipments")
    .select("id, order_id, courier, manual_courier_name, awb_no, forwarding_no")
    .eq("id", shipmentId)
    .maybeSingle();
  if (!shipment) return { error: "Shipment not found.", message: null };

  const { data: order } = await supabase
    .from("orders")
    .select("id, company_id")
    .eq("id", shipment.order_id)
    .maybeSingle();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return { error: "Shipment not found (or not in a company you can access).", message: null };
  }

  const courierName =
    shipment.courier === "other"
      ? shipment.manual_courier_name
      : COURIER_LABEL[String(shipment.courier ?? "")] ?? String(shipment.courier ?? "");

  // Prefer the carrier AWB; fall back to the forwarder reference and the
  // order_shipments rows for this order, since that is where status lives.
  const { data: orderShipments } = await supabase
    .from("order_shipments")
    .select("awb_no, courier_name")
    .eq("order_id", shipment.order_id);

  const awbs: string[] = [];
  if (shipment.awb_no) awbs.push(shipment.awb_no);
  if (awbs.length === 0) {
    for (const os of orderShipments ?? []) {
      if (os.awb_no && !awbs.includes(os.awb_no)) awbs.push(os.awb_no);
    }
  }
  if (awbs.length === 0 && shipment.forwarding_no) awbs.push(shipment.forwarding_no);
  if (awbs.length === 0) {
    return { error: "No AWB / forwarding number on this shipment yet.", message: null };
  }

  const targets = awbs
    .filter((awb) => pollableFamilyForCourierName(courierName ?? "") !== null)
    .map((awb) => ({ awbNo: awb, courierName: courierName ?? null, companyId: order.company_id }));

  if (targets.length === 0) {
    return {
      error: null,
      message: `${courierName ?? "This courier"} has no tracking API — set the status in the order's Shipping & Invoice Details form.`,
    };
  }

  const result = await pollTrackingTargets(supabase, targets);
  revalidatePath("/dashboard/courier-booking");
  revalidatePath("/dashboard/orders");
  revalidatePath(`/dashboard/orders/${shipment.order_id}`);

  const message = `${targets.length} AWB checked — ${result.updated} status update(s) applied.`;
  if (result.errors.length > 0) return { error: result.errors.join(" · "), message };
  return { error: null, message };
}
