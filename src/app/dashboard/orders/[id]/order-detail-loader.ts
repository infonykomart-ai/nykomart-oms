// 2026-10-19 — shared loader for the order detail view. Both the page
// (/dashboard/orders/[id], full app shell) and the dialog-sized sheet
// (/order-sheet/[id], rendered inside the Orders list's A4 dialog) need the
// exact same data. Keeping one loader means the dialog can never show
// different numbers than the page it replaces.
import { getAuthedEmployee } from "@/lib/auth/require-capability";
import { createClient } from "@/lib/supabase/server";
import { getOrderStatusSummaries } from "@/lib/orders/order-status-summary";
import { listVendorAssignments } from "../vendor-assignment-actions";
import { isMissingSchemaPiece } from "@/lib/db/missing-column";
import { extractCloseUpPhotoUrls } from "@/lib/whatsapp/reference-photos";

export async function loadOrderDetail(id: string) {
  const employee = await getAuthedEmployee();
  const supabase = await createClient();

  // 2026-11-02 — "*" rather than a named list: the detail sheet now also
  // shows the Stair Rug set fields, and those columns may not exist yet on a
  // database where db/2026-11-02-stair-rug-set-quantity.sql is pending. A
  // named list would make PostgREST reject the whole row (blank detail page);
  // "*" returns what the table actually has and the view falls back to a
  // plain quantity.
  const { data: order } = await supabase
    .from("orders")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (!order || !employee.companyIds.includes(order.company_id)) return null;

  const [{ data: company }, { data: store }, { data: itemCategory }, { data: invoice }, { data: debitNotes }, { data: creditNotes }, statusByOrder, { data: parties }, vendorAssignments, { data: dispatchSummary }, { data: refunds }, { data: currencies }, { data: courierRows }] =
    await Promise.all([
      supabase.from("companies").select("id, name, logo_url").eq("id", order.company_id).single(),
      supabase.from("stores").select("id, name").eq("id", order.store_id).single(),
      supabase.from("item_categories").select("id, name, hsn_code").eq("id", order.item_category_id).single(),
      order.invoice_id
        ? supabase
            .from("sales_invoices")
            .select("id, invoice_no, master_invoice_no, invoice_date, csb_type, courier_company")
            .eq("id", order.invoice_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      supabase.from("debit_notes").select("id, debit_note_no, debit_note_date, debit_amount").eq("order_id", id).order("debit_note_date", { ascending: false }),
      supabase.from("credit_notes").select("id, cn_no, credit_note_date, refund_amount").eq("order_id", id).order("credit_note_date", { ascending: false }),
      getOrderStatusSummaries(supabase, [
        {
          id: order.id,
          vendor_party_id: order.vendor_party_id,
          advance_tracking: order.advance_tracking,
          final_tracking: order.final_tracking,
        },
      ]),
      supabase.from("parties").select("id, name").order("name"),
      listVendorAssignments(id),
      supabase
        .from("dispatch_invoices")
        .select(
          "invoice_no, invoice_date, courier_name, awb_no, shipping_weight_kg, length_cm, width_cm, height_cm, volumetric_weight, delivered_status, delivered_date, last_update_date"
        )
        .eq("order_id", id)
        .maybeSingle(),
      supabase
        .from("order_refunds")
        .select("id, refund_amount, refund_currency, refund_date, reason, refund_qty, payment_mode, reference_no, remarks, refund_basis_percent, order_value_refund_amount, shipping_refund_amount, duty_refund_amount, created_at, updated_at")
        .eq("order_id", id)
        .order("refund_date", { ascending: false }),
      supabase.from("currencies").select("code, name").order("code"),
      supabase
        .from("courier_shipments")
        .select("courier, manual_courier_name, status, awb_no, label_url")
        .eq("order_id", id),
    ]);

  // 2026-10-26 — the shipment/package rows are the SOURCE OF TRUTH for an
  // order's AWB/weight/dimensions (order_shipments + order_packages;
  // dispatch_invoices is only their order-level mirror). The shipping form
  // used to pre-fill from that mirror alone, so whenever the mirror lagged (a
  // manual save that only touched an existing shipment, an older row, a failed
  // resync) every field looked empty again. Reading the real rows here keeps
  // the form in step with whatever any writer — courier booking, Order
  // Shipments & Packages, manual entry — saved.
  //
  // Read tolerantly: forwarding_no is one of the columns listed, and on a
  // database where db/2026-10-26-order-shipment-forwarding-no.sql has not been
  // run PostgREST rejects the whole select — which would blank every shipment
  // on this page. The base columns are retried instead
  // (src/lib/db/missing-column.ts).
  type ShipmentRow = {
    id: string;
    shipment_no: number;
    awb_no: string | null;
    forwarding_no: string | null;
    courier_name: string | null;
    delivered_status: "Delivered" | "NOT Delivered" | null;
    delivered_date: string | null;
    last_update_date: string | null;
  };
  const shipmentsFull = await supabase
    .from("order_shipments")
    .select("id, shipment_no, awb_no, forwarding_no, courier_name, delivered_status, delivered_date, last_update_date")
    .eq("order_id", id)
    .order("shipment_no");
  let shipmentRows: ShipmentRow[];
  if (shipmentsFull.error && isMissingSchemaPiece(shipmentsFull.error)) {
    const shipmentsBase = await supabase
      .from("order_shipments")
      .select("id, shipment_no, awb_no, courier_name, delivered_status, delivered_date, last_update_date")
      .eq("order_id", id)
      .order("shipment_no");
    shipmentRows = (shipmentsBase.data ?? []).map((s) => ({ ...s, forwarding_no: null }));
  } else {
    shipmentRows = shipmentsFull.data ?? [];
  }

  const shipmentIds = shipmentRows.map((s) => s.id);
  const { data: packageRows } = shipmentIds.length
    ? await supabase
        .from("order_packages")
        .select("order_shipment_id, package_no, weight_kg, length_cm, width_cm, height_cm, volumetric_weight")
        .in("order_shipment_id", shipmentIds)
    : { data: [] };
  const packages = packageRows ?? [];

  function joinDistinct(values: (string | null)[]): string | null {
    const distinct = Array.from(new Set(values.filter((v): v is string => !!v)));
    return distinct.length ? distinct.join(", ") : null;
  }

  const totalWeight = packages.reduce((sum, p) => sum + (p.weight_kg ? Number(p.weight_kg) : 0), 0);
  const totalVolumetric = packages.reduce((sum, p) => sum + (p.volumetric_weight ? Number(p.volumetric_weight) : 0), 0);
  const anyWeight = packages.some((p) => p.weight_kg != null);
  const firstShipment = shipmentRows.find((s) => s.shipment_no === 1) ?? shipmentRows[0] ?? null;
  const firstPackage = firstShipment
    ? packages.find((p) => p.order_shipment_id === firstShipment.id && p.package_no === 1) ??
      packages.find((p) => p.order_shipment_id === firstShipment.id) ??
      null
    : null;

  const shipmentsForView = shipmentRows.map((s) => {
    const pkgs = packages.filter((p) => p.order_shipment_id === s.id);
    const weight = pkgs.reduce((sum, p) => sum + (p.weight_kg ? Number(p.weight_kg) : 0), 0);
    const volumetric = pkgs.reduce((sum, p) => sum + (p.volumetric_weight ? Number(p.volumetric_weight) : 0), 0);
    const first = pkgs.find((p) => p.package_no === 1) ?? pkgs[0] ?? null;
    const courierRow =
      (courierRows ?? []).find((c) => !!s.awb_no && c.awb_no === s.awb_no) ?? (courierRows ?? [])[0] ?? null;
    return {
      id: s.id,
      shipmentNo: s.shipment_no,
      awbNo: s.awb_no,
      forwardingNo: s.forwarding_no,
      courierName: s.courier_name,
      deliveredStatus: s.delivered_status,
      deliveredDate: s.delivered_date,
      lastUpdateDate: s.last_update_date,
      weightKg: pkgs.some((p) => p.weight_kg != null) ? Math.round(weight * 1000) / 1000 : null,
      volumetricWeightKg: pkgs.some((p) => p.volumetric_weight != null) ? Math.round(volumetric * 100) / 100 : null,
      lengthCm: first?.length_cm != null ? Number(first.length_cm) : null,
      widthCm: first?.width_cm != null ? Number(first.width_cm) : null,
      heightCm: first?.height_cm != null ? Number(first.height_cm) : null,
      labelUrl: courierRow?.label_url ?? null,
      bookingStatus: courierRow?.status ?? null,
      bookingCourier: courierRow?.manual_courier_name ?? courierRow?.courier ?? null,
    };
  });

  const statusSummary = statusByOrder[order.id];

  // 2026-11-20 — newest WhatsApp reference-photo attempt for this order.
  // Read tolerantly: on a database where db/2026-11-20-whatsapp-reference-
  // photos.sql has not been run yet the table is missing, and that must only
  // hide this card — never blank the order detail page.
  const { data: referencePhotoLog, error: referencePhotoLogError } = await supabase
    .from("order_whatsapp_messages")
    .select(
      "id, event_id, delivery_status, error_message, sent_at, created_at, retry_count, attachment_photo_ids, whatsapp_message_ids"
    )
    .eq("order_id", id)
    .eq("message_type", "reference_photo")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  // 2026-11-25 — newest automatic order-status WhatsApp message. Read
  // tolerantly like the reference-photo log above: a database without
  // db/2026-11-25-whatsapp-order-status.sql simply shows no line here.
  const { data: statusMessage, error: statusMessageError } = await supabase
    .from("order_whatsapp_messages")
    .select("delivery_status, new_status, created_at, error_message")
    .eq("order_id", id)
    .eq("message_type", "order_status")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  // 2026-12-12 — how many packages this PO has. The PDF route merges the whole
  // batch into ONE file, so the button can say so instead of looking like a
  // single-package download.
  let batchSize = 1;
  if (order.ref_no_base) {
    let batchQuery = supabase
      .from("orders")
      .select("id", { count: "exact", head: true })
      .eq("company_id", order.company_id)
      .eq("ref_no_base", order.ref_no_base);
    batchQuery = order.store_id ? batchQuery.eq("store_id", order.store_id) : batchQuery.is("store_id", null);
    const { count } = await batchQuery;
    batchSize = count && count > 1 ? count : 1;
  }

  return {
    order,
    batchSize,
    companyName: company?.name ?? "",
    companyLogoUrl: company?.logo_url ?? null,
    storeName: store?.name ?? "",
    itemCategoryName: itemCategory?.name ?? "",
    hsnCode: itemCategory?.hsn_code ?? "",
    invoice: invoice ?? null,
    vendorName: statusSummary?.purchasedFromName
      ? `${statusSummary.purchasedFromName}${statusSummary.purchasedFromIsPlanned ? " (planned)" : ""}`
      : null,
    statusSummary: statusSummary ?? null,
    debitNotes: (debitNotes ?? []).map((d) => ({ ...d, debit_amount: Number(d.debit_amount) })),
    creditNotes: (creditNotes ?? []).map((c) => ({ ...c, refund_amount: Number(c.refund_amount) })),
    vendorAssignmentParties: parties ?? [],
    vendorAssignmentCycles: vendorAssignments,
    // 2026-10-26 — real shipment/package rows win, the dispatch_invoices
    // mirror is the fallback (see the shipment query's comment above). This
    // is what makes the form auto-fill whatever was already saved, no matter
    // which screen saved it.
    shippingDefaults: {
      awb_no: joinDistinct(shipmentRows.map((s) => s.awb_no)) ?? dispatchSummary?.awb_no ?? null,
      forwarding_no: joinDistinct(shipmentRows.map((s) => s.forwarding_no)),
      courier_name: joinDistinct(shipmentRows.map((s) => s.courier_name)) ?? dispatchSummary?.courier_name ?? null,
      invoice_no: dispatchSummary?.invoice_no ?? invoice?.invoice_no ?? null,
      invoice_date: dispatchSummary?.invoice_date ?? invoice?.invoice_date ?? null,
      weight_kg: anyWeight
        ? Math.round(totalWeight * 1000) / 1000
        : dispatchSummary?.shipping_weight_kg != null
          ? Number(dispatchSummary.shipping_weight_kg)
          : null,
      length_cm:
        firstPackage?.length_cm != null
          ? Number(firstPackage.length_cm)
          : dispatchSummary?.length_cm != null
            ? Number(dispatchSummary.length_cm)
            : null,
      width_cm:
        firstPackage?.width_cm != null
          ? Number(firstPackage.width_cm)
          : dispatchSummary?.width_cm != null
            ? Number(dispatchSummary.width_cm)
            : null,
      height_cm:
        firstPackage?.height_cm != null
          ? Number(firstPackage.height_cm)
          : dispatchSummary?.height_cm != null
            ? Number(dispatchSummary.height_cm)
            : null,
    },
    /** Every AWB/package on this order, plus its courier-API tracking state. */
    shipments: shipmentsForView,
    /** Order-level shipment summary (dispatch_invoices mirror + totals). */
    dispatchSummary: {
      awbNo: joinDistinct(shipmentRows.map((s) => s.awb_no)) ?? dispatchSummary?.awb_no ?? null,
      // 2026-10-26 — the forwarder's own number lives only on
      // order_shipments (dispatch_invoices never mirrors it), so this is the
      // join of every shipment's value with no mirror fallback.
      forwardingNo: joinDistinct(shipmentRows.map((s) => s.forwarding_no)),
      courierName: joinDistinct(shipmentRows.map((s) => s.courier_name)) ?? dispatchSummary?.courier_name ?? null,
      invoiceNo: dispatchSummary?.invoice_no ?? null,
      invoiceDate: dispatchSummary?.invoice_date ?? null,
      weightKg: anyWeight
        ? Math.round(totalWeight * 1000) / 1000
        : dispatchSummary?.shipping_weight_kg != null
          ? Number(dispatchSummary.shipping_weight_kg)
          : null,
      volumetricWeightKg: totalVolumetric > 0 ? Math.round(totalVolumetric * 100) / 100 : null,
      lengthCm: firstPackage?.length_cm != null ? Number(firstPackage.length_cm) : null,
      widthCm: firstPackage?.width_cm != null ? Number(firstPackage.width_cm) : null,
      heightCm: firstPackage?.height_cm != null ? Number(firstPackage.height_cm) : null,
      deliveredStatus: dispatchSummary?.delivered_status ?? null,
      deliveredDate: dispatchSummary?.delivered_date ?? null,
      lastUpdateDate: dispatchSummary?.last_update_date ?? null,
    },
    canManageOrders: employee.capabilities.includes("order_entry"),
    // 2026-11-20 — Close-Up / Reference photos live in orders.photo_urls
    // after the main photo (see src/lib/whatsapp/reference-photos.ts).
    closeUpPhotoCount: extractCloseUpPhotoUrls(order).length,
    referencePhotoLog: referencePhotoLogError || !referencePhotoLog ? null : referencePhotoLog,
    /** Newest automatic status message (Hold / Cancel / Process), if any. */
    statusMessage: statusMessageError || !statusMessage ? null : statusMessage,
    refunds: (refunds ?? []).map((r) => ({ ...r, refund_amount: Number(r.refund_amount) })),
    currencies: currencies ?? [],
  };
}
