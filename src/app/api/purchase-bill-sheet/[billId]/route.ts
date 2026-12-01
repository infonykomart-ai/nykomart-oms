import { NextResponse } from "next/server";
import { loadBillStatement } from "@/lib/bill-statement";
import { loadPurchaseBillSheet } from "@/lib/purchase-bill-sheet";
import { createServiceRoleClient } from "@/lib/supabase/server";

// 2026-12-02 — GET /api/purchase-bill-sheet/[billId]?format=pdf
//
// The Purchase Bill SHEET as a PDF file — the same document the invoice number
// opens at /dashboard/documents/purchase-bills/[id]/report. The statement
// dialog's Print / WhatsApp / Telegram / Email / Save PDF buttons use it so one
// invoice no longer prints two different documents.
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

  const sheet = await loadPurchaseBillSheet(createServiceRoleClient(), result.data);
  if (!sheet) {
    return NextResponse.json(
      { ok: false, error: "This bill has no Purchase Bill sheet — open its own document instead." },
      { status: 404 }
    );
  }

  const wantsPdf = new URL(request.url).searchParams.get("format") === "pdf";
  if (!wantsPdf) return NextResponse.json({ ok: true, sheet });

  const { renderPurchaseBillSheetPdf } = await import("@/lib/purchase-bill-sheet-pdf");
  const buffer = await renderPurchaseBillSheetPdf(sheet);
  const filename = `purchase-bill-${(sheet.invoiceNo || billId).replace(/[^a-zA-Z0-9._-]+/g, "_")}.pdf`;
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}
