"use server";

import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { parseCountryFromAddress } from "@/lib/geo/parse-country";
import { runSnapshotBackup } from "@/lib/backup/run";
import { googleDriveConfigFromEnv, missingGoogleDriveEnvVars } from "@/lib/backup/gdrive";
import { syncStorageToGoogleDrive } from "@/lib/backup/storage-sync";

// Backup Export (2026-08-22) — admin-only, all-companies data export. See
// db/2026-08-22-backup-export-admin.sql for the capability grant and full
// rationale. Deliberately NOT scoped to employee.currentCompanyId/
// companyIds like every other report in this app (Invoices, Ad Spend,
// Party Ledger, ...) — this is a whole-business backup dump, gated on its
// own narrow capability instead (Admin/MD only).
//
// One row per order, joined with:
//  - sales_invoices (the GENERATED export invoice — CSB-V/CSB-IV — via
//    orders.invoice_id, same relationship the Invoices module itself
//    uses) for invoice_no/master_invoice_no/csb_type/etc.
//  - dispatch_invoices (the old "Dispatch & Invoice" sheet — 1 row per
//    order via dispatch_invoices.order_id) for the per-order financial/
//    shipment invoice fields (AWB, buyer country, sale/invoice amounts,
//    delivered status).
//
// Plain separate queries + client-side Map joins, not embedded-resource
// selects — same reason as every other page here (see
// require-capability.ts's own comment): the hand-rolled Database type
// doesn't carry full Relationships metadata for every join shape.
export type BackupExportRow = {
  companyName: string;
  storeName: string;
  refNo: string;
  orderDate: string;
  status: string;
  dispatchDate: string | null;
  marketplaceOrderNo: string | null;
  itemCategory: string;
  skuLabel: string | null;
  sizeLabel: string | null;
  qty: number;
  buyerNameAddress: string | null;
  contactNo: string | null;
  emailId: string | null;
  orderCurrency: string;
  orderValueOriginal: number;
  orderValueUsd: number | null;
  orderValueInr: number | null;
  // Generated sales invoice (orders.invoice_id -> sales_invoices)
  invInvoiceNo: string | null;
  invMasterInvoiceNo: string | null;
  invInvoiceDate: string | null;
  invCsbType: string | null;
  invCourierCompany: string | null;
  invDestinationCountry: string | null;
  invInvoiceValueUsd: number | null;
  invTaxableValueInr: number | null;
  // Dispatch & Invoice (dispatch_invoices, 1:1 via order_id)
  diInvoiceNo: string | null;
  diInvoiceDate: string | null;
  diAwbNo: string | null;
  diBuyerCountry: string | null;
  diCourierName: string | null;
  diOrgSaleAmtUsd: number | null;
  diOrgSaleAmtInr: number | null;
  diInvoiceAmtUsd: number | null;
  diInvoiceAmtInr: number | null;
  diTotalAmt: number | null;
  diDeliveredStatus: string | null;
  diDeliveredDate: string | null;
};

const PAGE_SIZE = 1000;

// Supabase/PostgREST caps a single response at its configured max rows
// (1000 by default, and this project never overrides db.max_rows — see
// every other list page here just using a flat .limit()). A whole-business
// export can easily exceed that, so page through with .range() until a
// page comes back short.
async function fetchAllPages<T>(
  run: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>
): Promise<T[]> {
  const out: T[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await run(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(typeof error === "object" && error && "message" in error ? String((error as { message: unknown }).message) : "Query failed");
    const page = data ?? [];
    out.push(...page);
    if (page.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return out;
}

// Cloud Backup (2026-10-23) — manual run of the same weekly snapshot the
// GitHub Actions schedule triggers (see api/cron/backup-snapshot/route.ts and
// src/lib/backup/run.ts). Same `data_export_admin` capability as everything
// else on this page; the pipeline reads the whole database and all Supabase
// Storage files and only ever WRITES new files to Google Drive (restore is
// deliberately download-only).
export async function runBackupNow(): Promise<{ ok: boolean; message: string }> {
  await requireCapability("data_export_admin");
  const result = await runSnapshotBackup({ trigger: "manual" });
  if (!result.ok) {
    return { ok: false, message: `Backup failed (${result.stage}): ${result.error}` };
  }
  const s = result.manifest.storage;
  const storageText = s
    ? ` Files: ${s.uploaded} uploaded, ${s.skipped} already synced${s.failed ? `, ${s.failed} failed` : ""}${s.remaining ? `, ${s.remaining} remaining` : ""}${s.error ? ` (${s.error})` : ""}.${!s.done && s.remaining ? " Click Sync files to Drive to continue." : ""}`
    : "";
  // The stored-run list lives on the page this action is called from.
  revalidatePath("/dashboard/admin/backup");
  return {
    ok: true,
    message: `Backup ${result.runId} saved to Google Drive — ${result.manifest.tables.length} tables, ${result.manifest.totalRows.toLocaleString("en-IN")} rows.${storageText}`,
  };
}

// Batched manual storage sync: uploads at most one bounded batch per click, so
// a large first-time upload never hits a serverless timeout. Click again while
// files remain; the weekly GitHub Action loops automatically.
export async function syncDriveFilesNow(): Promise<{ ok: boolean; message: string }> {
  await requireCapability("data_export_admin");
  const config = googleDriveConfigFromEnv();
  if (!config) {
    return {
      ok: false,
      message: `Google Drive backup is not configured. Add ${missingGoogleDriveEnvVars().join(", ")} in Settings -> Environment.`,
    };
  }
  const s = await syncStorageToGoogleDrive(config);
  revalidatePath("/dashboard/admin/backup");
  const parts = [
    `${s.uploaded} uploaded`,
    `${s.skipped} already synced`,
    `${s.remaining} remaining`,
  ];
  if (s.failed) parts.push(`${s.failed} failed`);
  if (s.error) parts.push(s.error);
  const finish = s.done ? " All Supabase files are now on Google Drive." : s.remaining > 0 ? " Click again to continue." : "";
  return {
    ok: !s.error && s.failed === 0,
    message: `Google Drive storage sync — ${parts.join(", ")}.${finish}`,
  };
}

export async function getBackupExportRows(): Promise<BackupExportRow[]> {
  await requireCapability("data_export_admin");
  const supabase = createServiceRoleClient();

  const [orders, dispatchInvoices, salesInvoices, companies, stores, itemCategories] = await Promise.all([
    fetchAllPages((from, to) =>
      supabase
        .from("orders")
        .select(
          "id, company_id, store_id, ref_no, order_date, status, dispatch_date, marketplace_order_no, item_category_id, sku_label, size_label, qty, buyer_name_address, contact_no, email_id, order_currency, order_value_original, order_value_usd, order_value_inr, invoice_id"
        )
        .order("order_date", { ascending: false })
        .range(from, to)
    ),
    fetchAllPages((from, to) =>
      supabase
        .from("dispatch_invoices")
        .select(
          "order_id, invoice_no, invoice_date, awb_no, buyer_country, courier_name, org_sale_amt_usd, org_sale_amt_inr, invoice_amt_usd, invoice_amt_inr, total_amt, delivered_status, delivered_date"
        )
        .range(from, to)
    ),
    fetchAllPages((from, to) =>
      supabase
        .from("sales_invoices")
        .select("id, invoice_no, master_invoice_no, invoice_date, csb_type, courier_company, destination_country, invoice_value_usd, taxable_value_inr")
        .range(from, to)
    ),
    supabase.from("companies").select("id, name"),
    supabase.from("stores").select("id, name"),
    supabase.from("item_categories").select("id, name"),
  ]);

  const companyName = new Map((companies.data ?? []).map((c) => [c.id, c.name]));
  const storeName = new Map((stores.data ?? []).map((s) => [s.id, s.name]));
  const itemCategoryName = new Map((itemCategories.data ?? []).map((c) => [c.id, c.name]));
  const dispatchByOrder = new Map(dispatchInvoices.map((d) => [d.order_id, d]));
  const invoiceById = new Map(salesInvoices.map((i) => [i.id, i]));

  return orders.map((o): BackupExportRow => {
    const di = dispatchByOrder.get(o.id);
    const inv = o.invoice_id ? invoiceById.get(o.invoice_id) : undefined;
    return {
      companyName: companyName.get(o.company_id) ?? "",
      storeName: storeName.get(o.store_id) ?? "",
      refNo: o.ref_no,
      orderDate: o.order_date,
      status: o.status,
      dispatchDate: o.dispatch_date,
      marketplaceOrderNo: o.marketplace_order_no,
      itemCategory: itemCategoryName.get(o.item_category_id) ?? "",
      skuLabel: o.sku_label,
      sizeLabel: o.size_label,
      qty: o.qty,
      buyerNameAddress: o.buyer_name_address,
      contactNo: o.contact_no,
      emailId: o.email_id,
      orderCurrency: o.order_currency,
      orderValueOriginal: o.order_value_original,
      orderValueUsd: o.order_value_usd,
      orderValueInr: o.order_value_inr,
      invInvoiceNo: inv?.invoice_no ?? null,
      invMasterInvoiceNo: inv?.master_invoice_no ?? null,
      invInvoiceDate: inv?.invoice_date ?? null,
      invCsbType: inv?.csb_type ?? null,
      invCourierCompany: inv?.courier_company ?? null,
      invDestinationCountry: inv?.destination_country ?? null,
      invInvoiceValueUsd: inv?.invoice_value_usd ?? null,
      invTaxableValueInr: inv?.taxable_value_inr ?? null,
      diInvoiceNo: di?.invoice_no ?? null,
      diInvoiceDate: di?.invoice_date ?? null,
      diAwbNo: di?.awb_no ?? null,
      diBuyerCountry: di?.buyer_country ?? null,
      diCourierName: di?.courier_name ?? null,
      diOrgSaleAmtUsd: di?.org_sale_amt_usd ?? null,
      diOrgSaleAmtInr: di?.org_sale_amt_inr ?? null,
      diInvoiceAmtUsd: di?.invoice_amt_usd ?? null,
      diInvoiceAmtInr: di?.invoice_amt_inr ?? null,
      diTotalAmt: di?.total_amt ?? null,
      diDeliveredStatus: di?.delivered_status ?? null,
      diDeliveredDate: di?.delivered_date ?? null,
    };
  });
}

// Buyer Country Backfill (2026-08-22) — one-time (but safely re-runnable)
// migration button for the ~645 existing orders that predate
// orders.buyer_country (see db/2026-08-22-orders-buyer-country.sql and
// src/lib/geo/parse-country.ts). New/edited orders get this computed
// automatically from now on (createOrderCore/updateOrder) — this is only
// for the backlog that already existed before that code shipped.
//
// Processes ONE bounded batch per call (not the whole backlog in one
// request) — same reason every other heavy admin operation here respects
// Vercel's Hobby-plan 60s function cap (see api/cron/*'s own
// maxDuration comments): thousands of rows × network round-trips could
// exceed it in a single invocation. The button
// (buyer-country-backfill-button.tsx) calls this repeatedly until
// `remaining` reaches 0, so from the admin's perspective it's still one
// click.
//
// Idempotent and safe to re-run: only ever touches rows where
// buyer_country IS STILL NULL. A row the parser can't resolve is set to
// '' (empty string), not left NULL — otherwise it would never look
// "processed" and would be re-selected (and re-fail) every single batch,
// forever. NULL only ever means "never attempted yet".
const BACKFILL_BATCH_SIZE = 500;
const BACKFILL_UPDATE_CONCURRENCY = 25;

export type BackfillBuyerCountryResult = {
  processedThisBatch: number;
  matchedThisBatch: number;
  remaining: number;
  error: string | null;
};

export async function backfillBuyerCountry(): Promise<BackfillBuyerCountryResult> {
  await requireCapability("data_export_admin");
  const supabase = createServiceRoleClient();

  const { data: batch, error: selectError } = await supabase
    .from("orders")
    .select("id, buyer_name_address")
    .is("buyer_country", null)
    .not("buyer_name_address", "is", null)
    .limit(BACKFILL_BATCH_SIZE);

  if (selectError) return { processedThisBatch: 0, matchedThisBatch: 0, remaining: 0, error: selectError.message };
  if (!batch || batch.length === 0) return { processedThisBatch: 0, matchedThisBatch: 0, remaining: 0, error: null };

  let matchedThisBatch = 0;
  const updates = batch.map((row) => {
    const country = parseCountryFromAddress(row.buyer_name_address) ?? "";
    if (country) matchedThisBatch++;
    return { id: row.id, country };
  });

  // Chunked concurrent single-row updates — see header comment on why
  // this isn't a single bulk upsert (orders has several NOT NULL columns
  // with no default, which a partial-object upsert would trip over even
  // though every id here already exists and would really just UPDATE).
  for (let i = 0; i < updates.length; i += BACKFILL_UPDATE_CONCURRENCY) {
    const chunk = updates.slice(i, i + BACKFILL_UPDATE_CONCURRENCY);
    const results = await Promise.all(
      chunk.map(({ id, country }) => supabase.from("orders").update({ buyer_country: country }).eq("id", id))
    );
    const failed = results.find((r) => r.error);
    if (failed?.error) return { processedThisBatch: 0, matchedThisBatch: 0, remaining: 0, error: failed.error.message };
  }

  const { count: remaining } = await supabase
    .from("orders")
    .select("id", { count: "exact", head: true })
    .is("buyer_country", null)
    .not("buyer_name_address", "is", null);

  return { processedThisBatch: batch.length, matchedThisBatch, remaining: remaining ?? 0, error: null };
}
