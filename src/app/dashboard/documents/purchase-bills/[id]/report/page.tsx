// 2026-10-22 — "ESI HI SHEET PURCHASE BILLS KI SHEET BANNI CHAHIYE OR LINK
// HONI CHAHIYE": Courier/Duty bills already had their own A4 report page, so
// Bill Payment's invoice number could not show a REAL purchase-bill sheet —
// Purchase Bills only had the field-list preview in Document Entry. This page
// is that sheet, in the same shape as freight-bills/[id]/report: bill header,
// one row per item (PO ref / item / size / qty / rate / amount / GST / total),
// and the invoice totals underneath.
//
// The row addressed here is ONE purchase_bills row, but a vendor invoice can
// legitimately cover several items/POs (several rows sharing
// vendor_party_id + vendor_invoice_no — see src/lib/bill-grouping.ts, and the
// UNIQUE (vendor_party_id, vendor_invoice_no, order_id) key in schema.sql).
// So the whole invoice is resolved from whichever row's id was opened, exactly
// like loadBillStatement does for the grouped statement — otherwise a
// multi-item invoice would print just its first item.
//
// 2026-10-24 — TWO fixes the user reported against this sheet:
//
//  1) "sheet generate karte waqt error aa raha hai" — the whole sheet used to
//     render Next's bare 404 page. Root cause: the SELECT named columns that
//     arrive with the newest one-time SQL file (purchase_bills.size_mode from
//     db/2026-10-24b-…, freight_bills/duty_tax_bills.round_off_amt from the
//     same file). PostgREST rejects the WHOLE query with 42703 when one named
//     column is missing, `billRaw` came back null and this page called
//     notFound() — so an un-run migration was indistinguishable from a
//     deleted bill. It now selects `*` (missing optional columns simply come
//     back absent and fall back to their pre-migration defaults) and a
//     genuinely missing row gets an explanation card, not a 404.
//
//  2) "agar PO 3 companies me ho to bill no par sheet sabhi PO ki bane…
//     bill me 20 entry hai to ye sabhi aaye" — the invoice was resolved by
//     (vendor_party_id, vendor_invoice_no) only, so a supplier filed once per
//     company (its own parties row in Nyko Mart / Rugara / CASA ARRA) split
//     the same invoice into 3 islands; the sheet silently printed just the
//     one it was opened from. Rows are now resolved by the VENDOR INVOICE
//     NUMBER across every company: the seed vendor's own rows plus every
//     other party with the same (normalised) supplier name. The sheet then
//     auto-adjusts — a Company column appears when the invoice spans more
//     than one company, and every total (entries, POs, GST, round off, gross,
//     order value, purchase %) is computed over ALL rows, with a per-company
//     breakdown underneath.
//
// GST per line follows the same rule the statement uses: gst_rate_pct is the
// CGST/SGST INDIVIDUAL rate (total = ×2) or the full rate for IGST; 0 means
// "No GST" (2026-10-20 migration), NULL keeps the historical flat-5%
// fallback so an old bill's lines still tie out to its stored invoice total.
import Link from "next/link";
import { headers } from "next/headers";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requireCapability, ForbiddenError, UnauthorizedError } from "@/lib/auth/require-capability";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { PrintArea, PrintButton } from "@/components/print-view";
import { AutoPrint } from "@/components/auto-print";
import { computePurchaseBillSheet, type SheetRow } from "@/lib/purchase-bill-sheet";
import { loadOrderShippingFigures } from "@/lib/orders/shipping-figures";
// 2026-12-02 — the sheet maths lives in computePurchaseBillSheet() now, so the
// helpers it used (purchaseAreaSqFt, convertArea, LengthUnit) are no longer
// imported here. AreaUnit stays: the report unit comes back typed.
import type { AreaUnit } from "@/lib/measurement";
import type { Database } from "@/types/database";

type Client = SupabaseClient<Database>;
type PurchaseBillRow = Database["public"]["Tables"]["purchase_bills"]["Row"];

const money = (n: number | null | undefined) =>
  n == null ? "—" : n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dash = (v: string | number | null | undefined) => (v == null || v === "" ? "—" : String(v));

/** Loose comparison key for invoice numbers / supplier names: case, padding and repeated spaces must not split one invoice. */
const normText = (v: string | null | undefined) => (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
/**
 * Escapes LIKE wildcards so an invoice number containing % or _ is matched
 * literally. Anything a wildcard still lets through is dropped by the
 * normalised comparison in loadInvoiceRows — this filter can only over-fetch,
 * never mis-group two invoices.
 */
const escapeLike = (v: string) => v.replace(/[\\%_]/g, (m) => `\\${m}`);

export default async function PurchaseBillReportPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  // 2026-12-02 — ?embed=1 hides the Back/Download bar when the statement
  // dialog frames this sheet; ?print=1 fires the print dialog once laid out
  // (the statement's Print / PDF buttons open this exact page).
  searchParams: Promise<{ embed?: string; print?: string }>;
}) {
  try {
    return await PurchaseBillReportInner({ id: (await params).id, searchParams: await searchParams });
  } catch (err) {
    if (err instanceof ForbiddenError || err instanceof UnauthorizedError) {
      return (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-6 text-sm text-amber-800">
          <p className="font-semibold">Access Denied</p>
          <p className="mt-1">{err.message}</p>
        </div>
      );
    }
    throw err;
  }
}

/** Shown instead of a bare 404 — a stale link must explain itself. */
function SheetProblem({ title, message }: { title: string; message: string }) {
  return (
    <div className="mx-auto max-w-2xl rounded-xl border border-amber-300 bg-amber-50 p-6 text-sm text-amber-900">
      <p className="text-base font-semibold">⚠ {title}</p>
      <p className="mt-2 leading-relaxed">{message}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Link
          href="/dashboard/bill-payment"
          className="rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100 hover:no-underline"
        >
          Open Bill Payment
        </Link>
        <Link
          href="/dashboard/documents"
          className="rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100 hover:no-underline"
        >
          Open Document Entry
        </Link>
      </div>
    </div>
  );
}

/**
 * Every purchase_bills row that belongs to the same vendor invoice — across
 * companies. See the 2026-10-24 (2) note above for why the vendor-name match
 * is needed and why it is still safe (the vendor invoice NUMBER has to match
 * too, so two unrelated bills can never be pulled together).
 */
async function loadInvoiceRows(supabase: Client, seed: PurchaseBillRow): Promise<PurchaseBillRow[]> {
  const invoiceNo = (seed.vendor_invoice_no ?? "").trim();
  if (!invoiceNo) return [seed];

  // parties is deliberately global (one supplier can be billed by more than
  // one company), but in practice the same supplier is often filed as a
  // separate row per company — those rows carry the same NAME.
  const { data: parties } = await supabase.from("parties").select("id, name");
  const seedNameKey = normText((parties ?? []).find((p) => p.id === seed.vendor_party_id)?.name);
  const vendorIds = Array.from(
    new Set([
      seed.vendor_party_id,
      ...(seedNameKey ? (parties ?? []).filter((p) => normText(p.name) === seedNameKey).map((p) => p.id) : []),
    ])
  );

  const { data } = await supabase
    .from("purchase_bills")
    .select("*")
    .in("vendor_party_id", vendorIds)
    .ilike("vendor_invoice_no", escapeLike(invoiceNo))
    .order("created_at", { ascending: true });

  // Same vendor invoice NUMBER and same bill KIND — a Printing bill and a
  // normal Purchase bill never share a sheet even if a vendor reused the
  // number. `bill_kind` arrives with db/2026-10-24b-…; before that file is
  // run every row IS a purchase bill, so a missing column reads as 'purchase'.
  const kindOf = (r: PurchaseBillRow) => (r as { bill_kind?: string | null }).bill_kind ?? "purchase";
  const seedKind = kindOf(seed);
  const rows = (data ?? []).filter((r) => normText(r.vendor_invoice_no) === normText(invoiceNo) && kindOf(r) === seedKind);
  // The seed row must always be on its own sheet, even if its invoice number
  // has since been edited to something that no longer matches.
  if (!rows.some((r) => r.id === seed.id)) rows.unshift(seed);
  return rows;
}

async function PurchaseBillReportInner({ id, searchParams }: { id: string; searchParams: { embed?: string; print?: string } }) {
  await requireCapability("doc_entry");
  const supabase = createServiceRoleClient();

  // `*` on purpose — see the 2026-10-24 (1) header note. A not-yet-run
  // migration must not be able to turn this sheet into a 404.
  const { data: seed, error: seedError } = await supabase.from("purchase_bills").select("*").eq("id", id).maybeSingle();

  if (seedError) {
    return (
      <SheetProblem
        title="This purchase bill could not be loaded"
        message={`The database refused the request: ${seedError.message}`}
      />
    );
  }
  if (!seed) {
    return (
      <SheetProblem
        title="This purchase bill entry no longer exists"
        message="The finance ledger still points at this Purchase Bill, but the entry itself is gone (deleted or replaced after the bill was posted). Re-save the bill from Document Entry to relink it — an un-run one-time SQL file never causes this."
      />
    );
  }

  const rows = await loadInvoiceRows(supabase, seed);

  // 2026-11-05 — report display unit from OMS Settings → Measurement. Only
  // measured rows use it; manual/legacy rows keep their historical rendering.
  const { data: measurementSettings } = seed.company_id
    ? await supabase
        .from("company_measurement_settings")
        .select("default_report_unit")
        .eq("company_id", seed.company_id)
        .maybeSingle()
    : { data: null };
  const reportUnit = (measurementSettings?.default_report_unit as AreaUnit) ?? "SQ_FT";

  const orderIds = Array.from(new Set(rows.map((r) => r.order_id).filter((v): v is string => !!v)));
  const companyIds = Array.from(new Set(rows.map((r) => r.company_id).filter((v): v is string => !!v)));

  const [{ data: party }, { data: companies }, { data: orders }, { data: profiles }] = await Promise.all([
    supabase.from("parties").select("id, name, address, contact_no, email, gst").eq("id", seed.vendor_party_id).maybeSingle(),
    companyIds.length
      ? supabase.from("companies").select("id, name, logo_url").in("id", companyIds)
      : Promise.resolve({ data: [] as { id: string; name: string; logo_url: string | null }[] }),
    orderIds.length ? supabase.from("orders").select("id, ref_no, size_label").in("id", orderIds) : Promise.resolve({ data: [] }),
    companyIds.length
      ? supabase
          .from("company_profiles")
          .select("company_id, address, phone, whatsapp, email, gstin")
          .in("company_id", companyIds)
      : Promise.resolve({ data: [] as { company_id: string; address: string | null; phone: string | null; whatsapp: string | null; email: string | null; gstin: string | null }[] }),
  ]);

  const companyNameById = new Map((companies ?? []).map((c) => [c.id, c.name] as const));
  const companyLogoById = new Map((companies ?? []).map((c) => [c.id, c.logo_url] as const));
  const profileById = new Map((profiles ?? []).map((p) => [p.company_id, p] as const));
  const orderRef = new Map((orders ?? []).map((o) => [o.id, o.ref_no] as const));
  const orderSize = new Map((orders ?? []).map((o) => [o.id, o.size_label] as const));

  // 2026-10-24b — a "Printing" bill reuses purchase_bills, so name the sheet
  // after what it actually is (printing = job work billed against a PO).
  const sheetTitle = ((seed as { bill_kind?: string | null }).bill_kind ?? "purchase") === "printing" ? "Printing Bill" : "Purchase Bill";

  const multiCompany = companyIds.length > 1;
  // 2026-10-24 — "jo bill jis company me add hua hai report me usi company ka
  // letterhead aaye": the letterhead is ALWAYS the company this bill row
  // belongs to (bill_pass_register.company_id → purchase_bills.company_id),
  // never the company picked in the top-nav switcher, and never blank just
  // because the same invoice number also exists in the other companies. The
  // other companies' entries are still listed, but the document is issued by
  // the company whose bill this is — so the Company column and the per-company
  // table carry the rest.
  const headerCompanyId = seed.company_id ?? companyIds[0] ?? null;
  const headerCompany = headerCompanyId ? { id: headerCompanyId, name: companyNameById.get(headerCompanyId) ?? "—", logo_url: companyLogoById.get(headerCompanyId) ?? null } : null;
  const headerProfile = headerCompanyId ? profileById.get(headerCompanyId) ?? null : null;
  const headerContact = [
    headerProfile?.gstin ? `GSTIN: ${headerProfile.gstin}` : null,
    headerProfile?.phone ? `Ph: ${headerProfile.phone}` : null,
    headerProfile?.email,
  ]
    .filter(Boolean)
    .join(" · ");

  // 2026-10-24 — "PURCHASE BILL SHEET JO GENRATE HO RAHI HAI, USME KUCH DATA OR
  // CHAHIYE JAISE FREIGHT SHEET ME AATA HAI: SHIPPING CHARGES, SHIPPING
  // CHARGES COURIER, ORDER VALUE, PURCHASE %". All four are LIVE reads of the
  // order and its courier bill (src/lib/orders/shipping-figures.ts) — nothing
  // is copied onto purchase_bills, so correcting an order's value/country or
  // a courier bill's charges is reflected the very next time this sheet is
  // opened.
  const figures = await loadOrderShippingFigures(supabase, orderIds);

  // 2026-10-24 — "sheet par paid / balance bhi dikhe": the finance-ledger rows
  // this bill was posted as (one per item per company). Read-only totals — the
  // source of truth stays bill_pass_register, so the sheet can never disagree
  // with Bill Payment / the Party Ledger. Missing rows simply means the bill
  // has not been sent to Finance yet.
  const { data: ledgerRows } = await supabase
    .from("bill_pass_register")
    .select("company_id, total_amt, credit_note_amt, adj_amt, total_paid, balance_due")
    .eq("source", "purchase_bill")
    .in("source_id", rows.map((r) => r.id));
  const payableByCompany = new Map<string, { paid: number; credited: number; balance: number; billed: number }>();
  let ledgerPaid = 0;
  let ledgerCredited = 0;
  let ledgerBalance = 0;
  let ledgerBilled = 0;
  for (const l of ledgerRows ?? []) {
    const key = l.company_id ?? "none";
    const bucket = payableByCompany.get(key) ?? { paid: 0, credited: 0, balance: 0, billed: 0 };
    bucket.paid += Number(l.total_paid ?? 0);
    bucket.credited += Number(l.credit_note_amt ?? 0) + Number(l.adj_amt ?? 0);
    bucket.balance += Number(l.balance_due ?? 0);
    bucket.billed += Number(l.total_amt ?? 0);
    payableByCompany.set(key, bucket);
    ledgerPaid += Number(l.total_paid ?? 0);
    ledgerCredited += Number(l.credit_note_amt ?? 0) + Number(l.adj_amt ?? 0);
    ledgerBalance += Number(l.balance_due ?? 0);
    ledgerBilled += Number(l.total_amt ?? 0);
  }
  const hasLedger = (ledgerRows ?? []).length > 0;

  // 2026-12-02 — every number on this sheet comes from computePurchaseBillSheet()
  // (src/lib/purchase-bill-sheet.ts), the same function the statement dialog and
  // the shareable PDF call. It used to be computed here AND in the PDF, which is
  // how the two documents drifted apart.
  const {
    lines,
    subtotal,
    gstTotal,
    roundOff,
    grossTotal,
    isGst,
    sizeColumnLabel,
    totalOrderValue,
    totalOurShipping,
    totalCourierShipping,
    overallPurchasePct,
    countedPOs,
    companyTotalsList,
  } = computePurchaseBillSheet({
    rows: rows as SheetRow[],
    figures,
    orderRef,
    orderSize,
    companyNameById,
    reportUnit,
  });

  // Inside the A4 preview dialog this page is embedded with ?embed=1
  // (src/components/print-dialog.tsx) → x-embed; the dialog supplies its own
  // Print/Close footer, so the page's own Back/Download bar is dropped there.
  const embedded = (await headers()).get("x-embed") === "1" || searchParams.embed === "1";

  return (
    <div>
      {searchParams.print === "1" && <AutoPrint />}
      {!embedded && (
        <div className="mb-4 flex items-center justify-between print:hidden">
          <Link href="/dashboard/documents" className="text-sm text-slate-500 hover:underline">
            ← Back to Document Entry
          </Link>
          <PrintButton label="🖨 Download PDF" />
        </div>
      )}

      <PrintArea id="purchase-bill-report-area" companyName={headerCompany?.name} companyLogoUrl={headerCompany?.logo_url ?? undefined}>
        <div className="rounded-xl border border-slate-200 bg-white p-6 text-xs text-slate-900 print:border-0 print:p-0">
          <div className="mb-4 flex items-start justify-between gap-6 border-b-2 border-slate-800 pb-3">
            <div className="flex items-start gap-3">
              {headerCompany?.logo_url && (
                // eslint-disable-next-line @next/next/no-img-element -- print document; a plain <img> keeps the logo out of next/image's optimizer
                <img src={headerCompany.logo_url} alt={headerCompany.name} className="h-10 w-10 object-contain" />
              )}
              <div className="leading-tight">
                {/* 2026-10-24 — full letterhead of the company this bill was
                    entered under: name, address, GSTIN/phone/email, then the
                    document title. Same shape as the Courier/Duty sheets, so
                    all three bills print an identical letterhead. */}
                {headerCompany?.name && <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{headerCompany.name}</p>}
                {headerProfile?.address && (
                  <p className="max-w-[22rem] whitespace-pre-wrap text-[10px] text-slate-500">{headerProfile.address}</p>
                )}
                {headerContact && <p className="text-[10px] text-slate-500">{headerContact}</p>}
                <h1 className="mt-1 text-lg font-bold text-slate-900">{sheetTitle}</h1>
                <p className="text-slate-500">
                  Invoice {seed.vendor_invoice_no || "—"} · {seed.vendor_invoice_date ?? "—"}
                </p>
              </div>
            </div>
            <div className="text-right text-slate-600">
              <p className="font-semibold text-slate-900">{party?.name ?? "—"}</p>
              {party?.address && <p className="max-w-[15rem] whitespace-pre-wrap text-[11px]">{party.address}</p>}
              {party?.contact_no && <p className="text-[11px]">Phone: {party.contact_no}</p>}
              {party?.gst && <p className="text-[11px]">GST: {party.gst}</p>}
            </div>
          </div>

          {/* 2026-10-24 (2) — the cross-company note: the reader must be able to
              tell why this one sheet lists more POs than the company they came
              from. Prints too, so the vendor sees the same scope. */}
          {multiCompany && (
            <p className="mb-3 rounded border border-sky-200 bg-sky-50 px-3 py-1.5 text-[11px] text-sky-900 print:border-slate-300 print:bg-transparent">
              This bill is issued by <strong>{headerCompany?.name ?? "—"}</strong>. The same invoice number also exists in the
              other companies — every entry is included: {rows.length} entries · {countedPOs} PO
              {countedPOs === 1 ? "" : "s"} · {companyTotalsList.map((c) => c.name).join(", ")}
            </p>
          )}

          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-slate-300 text-[10px] uppercase text-slate-500">
                <th className="py-1 pr-2">Sr.</th>
                {multiCompany && <th className="py-1 pr-2">Company</th>}
                <th className="py-1 pr-2">PO No.</th>
                <th className="py-1 pr-2">Item / Work</th>
                <th className="py-1 pr-2">Type / Size</th>
                <th className="py-1 pr-2 text-right">Qty</th>
                <th className="py-1 pr-2">Unit</th>
                <th className="py-1 pr-2 text-right">{sizeColumnLabel}</th>
                <th className="py-1 pr-2 text-right">Rate</th>
                <th className="py-1 pr-2 text-right">Amount</th>
                <th className="py-1 pr-2 text-right">GST</th>
                <th className="py-1 pr-2 text-right">Total</th>
                <th className="py-1 pr-2 text-right">Order Value</th>
                <th className="py-1 pr-2 text-right">Shipping</th>
                <th className="py-1 pr-2 text-right">Courier</th>
                <th className="py-1 pr-2 text-right">Purchase %</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((r) => (
                <tr key={r.id} className="border-b border-slate-100 text-slate-700">
                  <td className="py-1 pr-2">{r.sr}</td>
                  {multiCompany && <td className="py-1 pr-2 text-slate-500">{r.companyName}</td>}
                  <td className="py-1 pr-2 font-medium text-slate-900">{r.refNo}</td>
                  <td className="py-1 pr-2">{dash(r.description)}</td>
                  {/* 2026-12-02 — the order's size when there is one, else the size
                      entered on the bill itself — never a blank cell. */}
                  <td className="py-1 pr-2">{r.typeSize}</td>
                  <td className="py-1 pr-2 text-right">{r.qty}</td>
                  {/* 2026-12-02 — "FT" belongs to the Sq Ft column; an area row
                      shows the counted unit (pcs) here. */}
                  <td className="py-1 pr-2">{r.unitDisplay}</td>
                  {/* 2026-12-02 — printed from the shared computation
                      (sizeDisplay / sizeSubNote), so this cell, the dialog and the
                      PDF cannot show a different Sq Ft rule. */}
                  <td className="py-1 pr-2 text-right">
                    {r.sizeDisplay}
                    {r.sizeSubNote && <div className="text-[9px] font-normal text-slate-400">{r.sizeSubNote}</div>}
                  </td>
                  <td className="py-1 pr-2 text-right">{money(r.rate)}</td>
                  <td className="py-1 pr-2 text-right">{money(r.amount)}</td>
                  <td className="py-1 pr-2 text-right">
                    {r.gstRatePct === 0 ? "No GST" : money(r.gstAmount)}
                    {r.gstRatePct !== 0 && r.gstRatePct != null && (
                      <span className="text-[9px] text-slate-400">
                        {" "}
                        ({r.gstType === "IGST" ? r.gstRatePct : r.gstRatePct * 2}%)
                      </span>
                    )}
                  </td>
                  <td className="py-1 pr-2 text-right font-semibold">{money(r.lineTotal)}</td>
                  <td className="py-1 pr-2 text-right">{r.orderValue > 0 ? money(r.orderValue) : "—"}</td>
                  <td className="py-1 pr-2 text-right text-slate-500">{r.ourShipping != null ? money(r.ourShipping) : "—"}</td>
                  <td className={`py-1 pr-2 text-right ${r.courierBillSourced ? "text-slate-900" : "text-slate-400"}`}>
                    {r.courierShipping != null ? money(r.courierShipping) : "—"}
                  </td>
                  <td className="py-1 pr-2 text-right font-medium">{r.purchasePct != null ? `${r.purchasePct.toFixed(1)}%` : "—"}</td>
                </tr>
              ))}
              {lines.length === 0 && (
                <tr>
                  <td colSpan={multiCompany ? 16 : 15} className="py-3 text-center text-slate-400">
                    No items on this invoice.
                  </td>
                </tr>
              )}
              {lines.length > 0 && (
                <tr className="border-t-2 border-slate-400 font-bold text-slate-900">
                  <td colSpan={multiCompany ? 9 : 8} className="py-1 pr-2 text-right">
                    TOTAL
                  </td>
                  <td className="py-1 pr-2 text-right">{money(subtotal)}</td>
                  <td className="py-1 pr-2 text-right">{isGst ? money(gstTotal) : "—"}</td>
                  <td className="py-1 pr-2 text-right">{money(subtotal + gstTotal)}</td>
                  <td className="py-1 pr-2 text-right">{totalOrderValue > 0 ? money(totalOrderValue) : "—"}</td>
                  <td className="py-1 pr-2 text-right">{money(totalOurShipping)}</td>
                  <td className="py-1 pr-2 text-right">{money(totalCourierShipping)}</td>
                  <td className="py-1 pr-2 text-right">{overallPurchasePct != null ? `${overallPurchasePct.toFixed(1)}%` : "—"}</td>
                </tr>
              )}
            </tbody>
          </table>

          <div className="mt-4 grid grid-cols-2 gap-6 border-t border-slate-300 pt-3">
            <div className="text-[11px] text-slate-600">
              <p className="mb-1 font-semibold text-slate-700">Invoice Summary</p>
              <p>
                {lines.length} entr{lines.length === 1 ? "y" : "ies"}
                {countedPOs > 0 && ` · ${countedPOs} PO`}
                {companyTotalsList.length > 1 && ` · ${companyTotalsList.length} companies`}
              </p>
              {seed.company_id == null && !multiCompany && <p className="text-amber-700">⚠ No company linked on this bill</p>}
              {party?.email && <p>Email: {party.email}</p>}

              {/* Per-company split — only when the invoice really spans companies. */}
              {multiCompany && (
                <div className="mt-2 border-t border-slate-200 pt-2">
                  <p className="mb-1 font-semibold text-slate-700">Company-wise</p>                      <table className="w-full border-collapse text-left text-[10px]">
                    <thead>
                      <tr className="text-slate-500">
                        <th className="py-0.5 pr-2">Company</th>
                        <th className="py-0.5 pr-2 text-right">Entries</th>
                        <th className="py-0.5 pr-2 text-right">POs</th>
                        <th className="py-0.5 pr-2 text-right">Pre-GST</th>
                        <th className="py-0.5 pr-2 text-right">GST</th>
                        <th className="py-0.5 pr-2 text-right">Total</th>
                        {hasLedger && <th className="py-0.5 pr-2 text-right">Paid</th>}
                        {hasLedger && <th className="py-0.5 text-right">Balance</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {companyTotalsList.map((c) => {
                        const pay = c.id ? payableByCompany.get(c.id) : undefined;
                        return (
                          <tr key={c.id ?? "none"} className="text-slate-700">
                            <td className="py-0.5 pr-2">{c.name}</td>
                            <td className="py-0.5 pr-2 text-right">{c.entries}</td>
                            <td className="py-0.5 pr-2 text-right">{c.poCount}</td>
                            <td className="py-0.5 pr-2 text-right">{money(c.subtotal)}</td>
                            <td className="py-0.5 pr-2 text-right">{money(c.gst)}</td>
                            <td className="py-0.5 pr-2 text-right font-semibold">{money(c.total)}</td>
                            {hasLedger && <td className="py-0.5 pr-2 text-right text-emerald-700">{money(pay?.paid ?? 0)}</td>}
                            {hasLedger && (
                              <td className={`py-0.5 text-right font-semibold ${(pay?.balance ?? 0) > 0 ? "text-amber-800" : "text-slate-500"}`}>
                                {money(pay?.balance ?? 0)}
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            <div className="text-right">
              <p className="text-slate-600">SUBTOTAL (pre-GST): ₹{money(subtotal)}</p>
              <p className="text-slate-600">GST: ₹{money(gstTotal)}</p>
              <p className="text-slate-600">ROUND OFF: ₹{money(roundOff)}</p>
              <p className="mt-1 text-sm font-bold text-slate-900">GROSS TOTAL: ₹{money(grossTotal)}</p>
              {hasLedger && (
                <div className="mt-1 border-t border-slate-200 pt-1">
                  <p className="text-slate-600">BILLED (finance): ₹{money(ledgerBilled)}</p>
                  <p className="text-slate-600">CREDIT NOTES / ADJ: ₹{money(ledgerCredited)}</p>
                  <p className="text-slate-600">PAID: ₹{money(ledgerPaid)}</p>
                  <p className={`font-semibold ${ledgerBalance > 0.005 ? "text-amber-800" : "text-emerald-700"}`}>
                    BALANCE DUE: ₹{money(ledgerBalance)}
                  </p>
                </div>
              )}
              {!hasLedger && <p className="mt-1 text-[10px] text-slate-400">Not sent to the finance ledger yet — no paid/balance yet.</p>}
              {countedPOs > 0 && (
                <div className="mt-2 border-t border-slate-200 pt-2">
                  <p className="text-slate-600">ORDER VALUE: ₹{money(totalOrderValue)}</p>
                  <p className="text-slate-600">OUR SHIPPING CHARGE: ₹{money(totalOurShipping)}</p>
                  <p className="text-slate-600">COURIER SHIPPING CHARGE (incl. GST): ₹{money(totalCourierShipping)}</p>
                  <p className="font-semibold text-slate-900">
                    PURCHASE % (of order value, incl. GST): {overallPurchasePct != null ? `${overallPurchasePct.toFixed(1)}%` : "—"}
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      </PrintArea>
    </div>
  );
}
