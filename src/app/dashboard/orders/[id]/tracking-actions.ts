"use server";

// 2026-10-26 — "AWB NO JAB SHIPMENT ME ADD HO GAYA TO ... TRACKING CHECK
// HOKAR STATUS SHOW HO JAYE JAB API USE HORI TRACKING KI".
//
// The nightly cron (/api/cron/poll-fedex-tracking) already asks every
// courier for every pending AWB. This action is the same check, on demand,
// for ONE order — using the shared pollTrackingTargets() path so the DB
// writes are identical.
//
// 2026-12-18 — now covers every courier we can track: FedEx, Aramex, DHL,
// UPS, Delhivery (pull API with the company's Account Setup token),
// Shipglobal and OnPoint (their public tracking endpoints). Only couriers
// with no tracking source at all (Shiprocket, Blue Dart, generic manual
// entries) are reported as "not checked".
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { pollTrackingTargets, type TrackingTarget } from "@/lib/couriers/poll-all-tracking";
import { pollableFamilyForCourierName } from "@/lib/couriers/tracking-poll";

export type TrackingRefreshState = { error: string | null; message: string | null };

export async function refreshOrderTracking(
  _prev: TrackingRefreshState,
  formData: FormData
): Promise<TrackingRefreshState> {
  const employee = await requireCapability("order_entry");
  const supabase = createServiceRoleClient();

  const orderId = String(formData.get("order_id") ?? "").trim();
  if (!orderId) return { error: "Missing order.", message: null };

  const { data: order } = await supabase
    .from("orders")
    .select("id, company_id, ref_no")
    .eq("id", orderId)
    .maybeSingle();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return { error: "Order not found (or not in a company you can access).", message: null };
  }

  const { data: shipments } = await supabase
    .from("order_shipments")
    .select("awb_no, courier_name")
    .eq("order_id", orderId);

  const awbRows = (shipments ?? []).filter((s) => !!s.awb_no);
  if (awbRows.length === 0) {
    return { error: "No AWB on this order yet — save one in the shipping form first.", message: null };
  }

  const targets: TrackingTarget[] = [];
  const notPollable: string[] = [];
  for (const row of awbRows) {
    const awb = row.awb_no as string;
    if (!pollableFamilyForCourierName(row.courier_name)) {
      notPollable.push(`${awb} (${row.courier_name ?? "courier not set"})`);
      continue;
    }
    targets.push({ awbNo: awb, courierName: row.courier_name, companyId: order.company_id });
  }

  const result = targets.length > 0 ? await pollTrackingTargets(supabase, targets) : null;

  revalidatePath(`/dashboard/orders/${orderId}`);
  revalidatePath("/dashboard/orders");
  revalidatePath("/dashboard/courier-booking");

  const skipNote =
    notPollable.length > 0
      ? ` Not checked automatically (no tracking API for these couriers — set their Tracking Status in the order's Shipping & Invoice Details form): ${notPollable.join(", ")}.`
      : "";

  if (!result) {
    return { error: null, message: skipNote.trim() };
  }

  const checkedCount = targets.length;
  const message = `${checkedCount} AWB checked — ${result.updated} status update(s) applied.${skipNote}`;
  if (result.errors.length > 0) {
    return { error: result.errors.join(" · "), message };
  }
  return { error: null, message };
}
