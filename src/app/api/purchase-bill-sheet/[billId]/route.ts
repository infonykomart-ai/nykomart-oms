import { NextResponse } from "next/server";
import { loadBillStatement } from "@/lib/bill-statement";
import { loadPurchaseBillSheetForStatement } from "@/lib/purchase-bill-sheet";
import { createServiceRoleClient } from "@/lib/supabase/server";

// 2026-12-02 — GET /api/purchase-bill-sheet/[billId]?format=pdf
//
// The Purchase Bill SHEET as a PDF file — the same document the invoice number
// opens at /dashboard/documents/purchase-bills/[id]/report, computed by the same
// function (computePurchaseBillSheet), so the file and the screen cannot
// disagree.
//
// [billId] is the bill_pass_register id the dialog already holds; the access
// gate is loadBillStatement() (session + company scope + bill lookup), the same
// one every other statement entry point uses. 401/403/404 come back before any
// byte of PDF is generated.
export async function GET(request: Request, { params }: { params: Promise<{ billId: string }> }) {
  const { billId } = await params;
  const result = await loadBillStatement(billId);
  if (!result.ok) {
    return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
  }

  const loaded = await loadPurchaseBillSheetForStatement(createServiceRoleClient(), result.data);
  if (!loaded) {
    return NextResponse.json(
      { ok: false, error: "This bill has no Purchase Bill sheet — open its own document instead." },
      { status: 404 }
    );
  }

  const wantsPdf = new URL(request.url).searchParams.get("format") === "pdf";
  if (!wantsPdf) {
    return NextResponse.json({
      ok: true,
      computation: loaded.computation,
      title: loaded.title,
      invoiceNo: loaded.invoiceNo,
    });
  }

  const { renderPurchaseBillSheetPdf } = await import("@/lib/purchase-bill-sheet-pdf");
  const buffer = await renderPurchaseBillSheetPdf({
    computation: loaded.computation,
    title: loaded.title,
    invoiceNo: loaded.invoiceNo,
    invoiceDate: loaded.invoiceDate,
    companyName: loaded.company?.name ?? result.data.companyName,
    companyLogoUrl: loaded.company?.logo_url ?? null,
    companyAddress: loaded.profile?.address ?? null,
    companyContact: [loaded.profile?.phone ? `Ph: ${loaded.profile.phone}` : null, loaded.profile?.email]
      .filter(Boolean)
      .join(" · "),
    companyGstin: loaded.profile?.gstin ?? null,
    vendorName: loaded.party?.name ?? result.data.party.name,
    vendorAddress: loaded.party?.address ?? result.data.party.address,
    vendorPhone: loaded.party?.contact_no ?? result.data.party.contact_no,
    vendorGst: loaded.party?.gst ?? result.data.party.gst,
    multiCompany: loaded.multiCompany,
    // The ledger box is the group's totals from bill_pass_register — the same
    // numbers the report page's BILLED / PAID / BALANCE lines show.
    ledger:
      result.data.bill.total_amt > 0 || result.data.bill.balance_due > 0
        ? {
            billed: result.data.bill.total_amt,
            credited: result.data.bill.credit_note_amt + result.data.bill.adj_amt,
            paid: result.data.bill.total_paid,
            balance: result.data.bill.balance_due,
          }
        : null,
    companyPayments: null,
    remark: result.data.bill.remark,
  });

  const filename = `purchase-bill-${(loaded.invoiceNo || billId).replace(/[^a-zA-Z0-9._-]+/g, "_")}.pdf`;
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}
