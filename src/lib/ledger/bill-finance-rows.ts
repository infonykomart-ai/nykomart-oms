// 2026-12-07 — which Finance-Register rows make up ONE bill document.
//
// "Remove From Finance" started by deleting the single bill_pass_register row the
// user clicked. That is wrong for a Purchase/Printing invoice: it is stored as
// ONE finance row PER ITEM (see src/lib/bill-grouping.ts), and invoices posted
// before the one-invoice-one-company rule can even sit split across companies
// (see src/lib/ledger/bill-company.ts). Removing one row left the rest of the
// invoice — in this company and in the others — still payable and paid on.
//
// This resolves the whole document: every finance row of the same vendor
// invoice, in every company. Same identity the "Change company" mover uses
// (party + vendor invoice no. + invoice date, see moveBillFinanceCompany), so
// removing and moving can never disagree about what "this bill" is.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";

type Client = SupabaseClient<Database>;

export type FinanceBillRow = {
  id: string;
  company_id: string;
  source: string | null;
  source_id: string | null;
  party_id?: string | null;
  vendor_invoice_no?: string | null;
  invoice_date?: string | null;
  total_paid?: number | string | null;
};

/** PostgREST URL length safety — invoice item rows are looked up in batches. */
const ID_CHUNK = 100;

/** The Purchase Bill identity that defines ONE invoice document. */
export type PurchaseInvoiceSeed = {
  id: string;
  vendor_party_id?: string | null;
  vendor_invoice_no?: string | null;
  vendor_invoice_date?: string | null;
};

/** Loose comparison key for a supplier name: case, padding and repeated spaces must not split one vendor. */
const normalizeVendorName = (v: string | null | undefined) => (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Every purchase_bills item row of ONE vendor invoice document.
 *
 * ONE invoice = ONE document, identified by vendor + vendor invoice no. +
 * invoice date — the same identity the duplicate guard, the merge key and
 * "Change company" use. This is the ONLY place that rule is written down.
 *
 * 2026-12-09 — the vendor is matched by NAME, not only by party id. One
 * supplier is often filed as its own party row in each company, so the same
 * invoice carries a different vendor_party_id in Nyko Mart and in Rugara. A
 * party id match alone posted only half of such an invoice to Finance ("ek
 * bill me 12 PO hai, 5 ek company me aur 7 dusri company me"). The bill sheet
 * (loadPurchaseBillSheetById) already matches by name for this exact reason.
 *
 * The number is matched EXACTLY, never with ilike: a pattern like "76" would
 * also pick up "176" or "76/A", another vendor invoice entirely. The stored
 * number is already trimmed on save, so trimming the seed is enough.
 *
 * The DATE is required for the sibling lookup: a vendor reuses numbers across
 * financial years, so an undated seed resolves to just its own row rather than
 * guessing which year it belongs to.
 *
 * The seed row is always included (and first), so every caller can treat the
 * result as "this document" even when no sibling exists.
 */
export async function resolvePurchaseInvoiceItemIds(
  client: Client,
  seed: PurchaseInvoiceSeed
): Promise<string[]> {
  const invoiceNo = (seed.vendor_invoice_no ?? "").trim();
  if (!seed.vendor_party_id || !invoiceNo || !seed.vendor_invoice_date) return [seed.id];

  // Every party row that carries this supplier's name — one per company.
  const partyIds = new Set<string>([seed.vendor_party_id]);
  const { data: parties } = await client.from("parties").select("id, name");
  const seedName = normalizeVendorName((parties ?? []).find((p) => p.id === seed.vendor_party_id)?.name);
  if (seedName) {
    for (const p of parties ?? []) {
      if (normalizeVendorName(p.name) === seedName) partyIds.add(p.id);
    }
  }

  const { data: siblings } = await client
    .from("purchase_bills")
    .select("id")
    .in("vendor_party_id", Array.from(partyIds))
    .eq("vendor_invoice_no", invoiceNo)
    .eq("vendor_invoice_date", seed.vendor_invoice_date);
  return Array.from(new Set([seed.id, ...(siblings ?? []).map((s) => s.id)]));
}

/**
 * Every Finance-Register row that belongs to `bill`'s document.
 * Never partial: `bill` itself is always included, even when nothing else is
 * found (a manually typed bill, or a source row with no mirror left).
 */
export async function resolveFinanceBillRows(client: Client, bill: FinanceBillRow): Promise<FinanceBillRow[]> {
  let rows: FinanceBillRow[] | null = null;

  if (bill.source === "purchase_bill" && bill.source_id) {
    // ONE invoice = ONE document. Its purchase_bills item rows are matched on
    // party + invoice number + invoice date — exactly like moveBillFinanceCompany,
    // because a vendor can reuse a number in another financial year.
    const { data: pb } = await client
      .from("purchase_bills")
      .select("id, vendor_party_id, vendor_invoice_no, vendor_invoice_date")
      .eq("id", bill.source_id)
      .maybeSingle();
    const invoiceNo = (pb?.vendor_invoice_no ?? "").trim();
    if (pb?.vendor_party_id && invoiceNo) {
      // Party + exact number + required date — see resolvePurchaseInvoiceItemIds.
      // With no date, only this row (and its own finance mirror) is resolved.
      const itemIds = await resolvePurchaseInvoiceItemIds(client, pb);
      const collected: FinanceBillRow[] = [];
      for (let i = 0; i < itemIds.length; i += ID_CHUNK) {
        const { data } = await client
          .from("bill_pass_register")
          .select("id, company_id, source, source_id, party_id, vendor_invoice_no, invoice_date, total_paid")
          .eq("source", "purchase_bill")
          .in("source_id", itemIds.slice(i, i + ID_CHUNK));
        if (data) collected.push(...(data as FinanceBillRow[]));
      }
      if (collected.length > 0) rows = collected;
    }
  } else if (bill.source && bill.source_id) {
    // Courier / Duty / expense / salary / advance: one source row = one finance
    // row (uq_bill_pass_register_source is unique on source + source_id), but it
    // is read by source_id anyway so a legacy duplicate copy goes too.
    const { data } = await client
      .from("bill_pass_register")
      .select("id, company_id, source, source_id, party_id, vendor_invoice_no, invoice_date, total_paid")
      .eq("source", bill.source)
      .eq("source_id", bill.source_id);
    if (data && data.length > 0) rows = data as FinanceBillRow[];
  }

  const byId = new Map<string, FinanceBillRow>();
  byId.set(bill.id, bill);
  for (const r of rows ?? []) byId.set(r.id, r);
  return Array.from(byId.values());
}
