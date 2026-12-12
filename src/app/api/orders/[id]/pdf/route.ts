// 2026-11-22d — Phase 4: GET /api/orders/[id]/pdf?type=order|invoice|tax-invoice|packing-list
//
// One order as a real PDF file (not window.print()): A4 portrait, company
// letterhead on every page, repeated table head, "Page X of Y". The data is
// read here with the SAME columns the order detail page shows, and the
// document model (src/lib/documents/order-document.ts) is pure, so the PDF
// cannot disagree with the screen.
//
// 2026-12-12 — "EK HI PDF POORE PO BATCH KA": for type=order, an order that
// belongs to a buyer batch (same ref_no_base, same store) is rendered with
// ALL of its packages in one document, not one file per package. A single
// order still gets exactly the same one-page sheet as before.
//
// Access is the order detail page's: any signed-in employee whose companyIds
// include the order's company. A foreign company gets 404, exactly like the
// page, so the route leaks nothing about other companies' orders.
import { NextResponse } from "next/server";
import { getAuthedEmployee } from "@/lib/auth/require-capability";
import { createClient } from "@/lib/supabase/server";
import {
  buildOrderBatchDocument,
  buildOrderDocument,
  documentFileName,
  isDocumentKind,
} from "@/lib/documents/order-document";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  let employee;
  try {
    employee = await getAuthedEmployee();
  } catch {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }

  const { id } = await context.params;
  const requested = new URL(request.url).searchParams.get("type") ?? "order";
  const kind = isDocumentKind(requested) ? requested : "order";

  const supabase = await createClient();
  // "*" for the same reason the detail loader uses it: a pending migration
  // must not blank the document.
  const { data: order } = await supabase.from("orders").select("*").eq("id", id).maybeSingle();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return NextResponse.json({ error: "Order not found." }, { status: 404 });
  }

  // The batch: every package of the same PO in the same store. Only the
  // Order Sheet merges them — an invoice PDF stays the invoice's own document.
  let batchOrders = [order];
  if (kind === "order" && order.ref_no_base) {
    let siblingsQuery = supabase
      .from("orders")
      .select("*")
      .eq("company_id", order.company_id)
      .eq("ref_no_base", order.ref_no_base);
    siblingsQuery = order.store_id
      ? siblingsQuery.eq("store_id", order.store_id)
      : siblingsQuery.is("store_id", null);
    const { data: siblings } = await siblingsQuery.order("ref_no", { ascending: true });
    if (siblings && siblings.length > 1) batchOrders = siblings;
  }

  const categoryIds = Array.from(
    new Set(batchOrders.map((row) => row.item_category_id).filter((value): value is string => !!value))
  );

  const [{ data: company }, { data: profile }, { data: store }, { data: categories }, { data: invoice }] =
    await Promise.all([
      supabase.from("companies").select("id, name, logo_url").eq("id", order.company_id).maybeSingle(),
      supabase.from("company_profiles").select("*").eq("company_id", order.company_id).maybeSingle(),
      order.store_id
        ? supabase.from("stores").select("id, name").eq("id", order.store_id).maybeSingle()
        : Promise.resolve({ data: null }),
      categoryIds.length
        ? supabase.from("item_categories").select("id, name, hsn_code").in("id", categoryIds)
        : Promise.resolve({ data: [] as { id: string; name: string; hsn_code: string | null }[] }),
      order.invoice_id
        ? supabase
            .from("sales_invoices")
            .select("invoice_no, invoice_date, master_invoice_no")
            .eq("id", order.invoice_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

  const hsnById = new Map((categories ?? []).map((category) => [category.id, category.hsn_code]));
  const hsnByRef: Record<string, string | null> = {};
  for (const row of batchOrders) {
    hsnByRef[row.ref_no] = row.item_category_id ? hsnById.get(row.item_category_id) ?? null : null;
  }

  const shared = {
    kind,
    company,
    profile,
    storeName: store?.name ?? null,
  };

  const model =
    batchOrders.length > 1
      ? buildOrderBatchDocument({ ...shared, orders: batchOrders, hsnByRef })
      : buildOrderDocument({
          ...shared,
          order,
          invoice,
          hsnCode: order.item_category_id ? hsnById.get(order.item_category_id) ?? null : null,
        });

  const { renderOrderDocumentPdf } = await import("@/lib/documents/order-pdf");
  const buffer = await renderOrderDocumentPdf(model);

  return new NextResponse(new Uint8Array(buffer), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${documentFileName(model)}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
