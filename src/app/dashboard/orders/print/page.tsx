import { notFound } from "next/navigation";
import Link from "next/link";
import { getAuthedEmployee } from "@/lib/auth/require-capability";
import { createClient } from "@/lib/supabase/server";
import { createOrdersListFilter, type OrdersSearchParams } from "@/lib/orders/list-filters";
import type { Database } from "@/types/database";
import { OrderPrintSheet } from "../[id]/order-view";
import { PrintArea, PrintButton } from "@/components/print-view";
import { isMissingSchemaPiece } from "@/lib/db/missing-column";

// 2026-08-26 — "ORDER SHEET JO BANI HAI USME EK SECTION VIEW KA OPTION HAI
// LEKIN PO SELECT KA OPTION NAHI HAI KISI PO KA JO EK SE JYADA SELECT KAR
// KE DENA HO TO AGAR PRINT DE TO KESE DENGE 1/2 2/2 TYPE KE": the Orders
// hub's "View"/"Download" only ever opened ONE order's print sheet
// (/dashboard/orders/[id]). This is the multi-order counterpart — the
// Orders table now has a checkbox column + "Print Selected" button that
// lands here with ?ids=id1,id2,id3 — fetches every selected order in one
// go and stacks their OrderPrintSheet cards one per page (page-break
// between each), with a "Page X of Y" footer on every sheet.
//
// Same auth/company-scoping shape as [id]/page.tsx: getAuthedEmployee()
// (no separate capability gate on read-only viewing), then every fetched
// order is filtered down to ones this employee's companyIds actually
// cover — an id slipped into the query string for a company this person
// can't see is silently dropped rather than erroring the whole batch.
export default async function OrdersPrintPage({
  searchParams,
}: {
  searchParams: Promise<OrdersSearchParams & { ids?: string; all?: string }>;
}) {
  const employee = await getAuthedEmployee();
  const sp = await searchParams;
  const printAll = sp.all === "1";
  const requestedIds = printAll
    ? []
    : (typeof sp.ids === "string" ? sp.ids : "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
  if (!printAll && !requestedIds.length) notFound();

  const supabase = await createClient();
  // 2026-12-24 — `?all=1` prints every order matching the Orders hub's
  // current filters (not only the selected ids / visible page); reads in
  // 500-row chunks so PostgREST's row ceiling cannot cut the list short.
  // 2026-12-25 (load) — only the columns the printed sheet reads. This used to
  // be select("*"), which sent every column of every matched order (all ~50)
  // over the wire; on a large print-all that was gigabytes of egress and logs.
  // The Stair Rug set columns are optional migrations, so if the database does
  // not have them yet (db/2026-11-02-stair-rug-set-quantity.sql), the same
  // read retries without them.
  type PrintedOrder = Database["public"]["Tables"]["orders"]["Row"];
  const PRINT_BASE_COLUMNS =
    "id, company_id, store_id, item_category_id, invoice_id, vendor_party_id, ref_no, ref_no_base, status, shipment_status, marketplace_order_no, order_date, po_date, delivery_date, dispatch_date, estimated_dispatch_date, buyer_name_address, contact_no, email_id, address_type, destination_country, buyer_address1, buyer_address2, buyer_address3, buyer_city, buyer_state, buyer_postal_code, sku_label, size_label, qty, colour, photo_type, photo_url, photo_urls, order_currency, order_value_original, order_value_usd, order_value_inr, exchange_rate_source, remark, entry_timestamp";
  const PRINT_ORDER_COLUMNS = `${PRINT_BASE_COLUMNS}, sets_count, pieces_per_set, dimension_length, dimension_width, dimension_unit`;
  type ReadError = { code?: string | null; message?: string | null; details?: string | null } | null;
  async function fetchOrders(): Promise<PrintedOrder[] | null> {
    if (!printAll) {
      for (const columns of [PRINT_ORDER_COLUMNS, PRINT_BASE_COLUMNS]) {
        const { data, error } = (await supabase
          .from("orders")
          .select(columns)
          .in("id", requestedIds)) as unknown as { data: PrintedOrder[] | null; error: ReadError };
        if (!error) return data ?? [];
        if (!isMissingSchemaPiece(error)) return [];
      }
      return [];
    }
    const filter = await createOrdersListFilter(supabase as never, employee, sp);
    const CHUNK = 500;
    async function fetchAll(columns: string): Promise<{ rows: PrintedOrder[] | null; error: ReadError }> {
      const rows: Record<string, unknown>[] = [];
      for (let from = 0; ; from += CHUNK) {
        let query = supabase
          .from("orders")
          .select(columns) as never as Parameters<typeof filter.apply>[0] & {
          order: (col: string, opts: { ascending: boolean }) => typeof query;
          range: (a: number, b: number) => Promise<{ data: unknown[] | null; error: ReadError }>;
        };
        query = filter.apply(query) as typeof query;
        const { data, error } = await query.order("entry_timestamp", { ascending: false }).range(from, from + CHUNK - 1);
        if (error) return { rows: null, error };
        const batch = (data ?? []) as Record<string, unknown>[];
        rows.push(...batch);
        if (batch.length < CHUNK) break;
      }
      return { rows: rows as unknown as PrintedOrder[], error: null };
    }
    const withStair = await fetchAll(PRINT_ORDER_COLUMNS);
    if (!withStair.error) return withStair.rows;
    if (!isMissingSchemaPiece(withStair.error)) return [];
    const fallback = await fetchAll(PRINT_BASE_COLUMNS);
    return fallback.rows;
  }
  const rawOrders = (await fetchOrders()) ?? [];
  const accessible = rawOrders.filter((o) => employee.companyIds.includes(o.company_id));
  if (!accessible.length) notFound();

  // Preserve the order the user selected/checked them in (the ?ids= order),
  // not whatever order Postgres happens to return them in.
  const byId = new Map(accessible.map((o) => [o.id, o]));
  const selected = printAll
    ? accessible
    : requestedIds.map((id) => byId.get(id)).filter((o): o is NonNullable<typeof o> => !!o);

  const companyIds = Array.from(new Set(selected.map((o) => o.company_id)));
  const storeIds = Array.from(new Set(selected.map((o) => o.store_id)));
  const categoryIds = Array.from(new Set(selected.map((o) => o.item_category_id)));
  const invoiceIds = Array.from(new Set(selected.filter((o) => o.invoice_id).map((o) => o.invoice_id as string)));
  const vendorIds = Array.from(new Set(selected.filter((o) => o.vendor_party_id).map((o) => o.vendor_party_id as string)));

  const [{ data: companies }, { data: stores }, { data: categories }, { data: invoices }, { data: vendors }] = await Promise.all([
    companyIds.length ? supabase.from("companies").select("id, name, logo_url").in("id", companyIds) : Promise.resolve({ data: [] }),
    storeIds.length ? supabase.from("stores").select("id, name").in("id", storeIds) : Promise.resolve({ data: [] }),
    categoryIds.length
      ? supabase.from("item_categories").select("id, name, hsn_code").in("id", categoryIds)
      : Promise.resolve({ data: [] }),
    invoiceIds.length
      ? supabase
          .from("sales_invoices")
          .select("id, invoice_no, master_invoice_no, invoice_date, csb_type, courier_company")
          .in("id", invoiceIds)
      : Promise.resolve({ data: [] }),
    vendorIds.length ? supabase.from("parties").select("id, name").in("id", vendorIds) : Promise.resolve({ data: [] }),
  ]);

  const companyById = new Map((companies ?? []).map((c) => [c.id, c]));
  const storeById = new Map((stores ?? []).map((s) => [s.id, s]));
  const categoryById = new Map((categories ?? []).map((c) => [c.id, c]));
  const invoiceById = new Map((invoices ?? []).map((inv) => [inv.id, inv]));
  const vendorById = new Map((vendors ?? []).map((v) => [v.id, v]));

  const skippedCount = printAll ? 0 : requestedIds.length - selected.length;

  // 2026-12-12 — "ek hi PO ke 1/2 aur 2/2 packages ek hi sheet me": group the
  // selected orders into PO batches (same company + store + base PO) and print
  // ONE sheet per batch, the packages as rows — the same shape the batch PDF
  // uses. A single order is a batch of one and prints exactly as before.
  const batches: { key: string; orders: typeof selected }[] = [];
  const batchIndex = new Map<string, number>();
  for (const order of selected) {
    const key = `${order.company_id}|${order.store_id ?? ""}|${order.ref_no_base || order.ref_no}`;
    const at = batchIndex.get(key);
    if (at === undefined) {
      batchIndex.set(key, batches.length);
      batches.push({ key, orders: [order] });
    } else {
      batches[at].orders.push(order);
    }
  }

  return (
    <div>
      <div className="mb-4 flex items-center justify-between print:hidden">
        <Link href="/dashboard/orders" className="text-sm text-slate-500 hover:underline">
          ← Back to Orders
        </Link>
        <div className="text-right">
          <PrintButton
            label={`🖨 Download PDF (${batches.length} sheet${batches.length === 1 ? "" : "s"} · ${selected.length} order${selected.length === 1 ? "" : "s"})`}
          />
          {skippedCount > 0 && (
            <p className="mt-1 text-xs text-amber-600">
              {skippedCount} of the {requestedIds.length} selected order{requestedIds.length === 1 ? "" : "s"} couldn&apos;t be shown
              (not found, or not in a company you have access to).
            </p>
          )}
        </div>
      </div>

      <PrintArea id="orders-print-multi-area">
        <div className="space-y-6 print:space-y-0">
          {batches.map((batch, idx) => {
            const order = batch.orders[0];
            const company = companyById.get(order.company_id);
            const category = categoryById.get(order.item_category_id);
            const invoice = order.invoice_id ? invoiceById.get(order.invoice_id) ?? null : null;
            const vendor = order.vendor_party_id ? vendorById.get(order.vendor_party_id) : null;
            return (
              <OrderPrintSheet
                key={batch.key}
                order={order}
                companyName={company?.name ?? ""}
                companyLogoUrl={company?.logo_url ?? null}
                storeName={storeById.get(order.store_id)?.name ?? ""}
                itemCategoryName={category?.name ?? ""}
                hsnCode={category?.hsn_code ?? ""}
                invoice={invoice}
                vendorName={vendor?.name ?? null}
                pageLabel={`Page ${idx + 1} of ${batches.length}`}
                pageBreakAfter={idx < batches.length - 1}
                packages={batch.orders.map((row) => {
                  const rowCategory = categoryById.get(row.item_category_id);
                  return {
                    order: row,
                    itemCategoryName: rowCategory?.name ?? "",
                    hsnCode: rowCategory?.hsn_code ?? "",
                  };
                })}
              />
            );
          })}
        </div>
      </PrintArea>
    </div>
  );
}
