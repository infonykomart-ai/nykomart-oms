// 2026-12-02 — the Purchase Bill SHEET as a real PDF file.
//
// "jo invoice no ke upar link sheet generate hoti hai vahi print, whatsaap,
// telegram, email, pdf, save pdf par aani chahiye" — every share/print button on
// a purchase-bill statement produces THIS document: the same letterhead, the
// same one-row-per-item table, the same totals and ledger box as
// /dashboard/documents/purchase-bills/[id]/report.
//
// All numbers come from computePurchaseBillSheet() — the SAME function the page
// uses (loaded through loadPurchaseBillSheetById). Nothing is re-derived here,
// so the file and the screen cannot disagree.
//
// Layout (fixed 2026-12-02 after a visual check of invoice 343): A4 portrait,
// 15 columns with flex weights that sum inside the page box, so the table can no
// longer clip after "Unit" and the vendor block can no longer run off the edge.
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { Document, Page, Text, View, StyleSheet, Image, pdf } from "@react-pdf/renderer";
import type { SheetComputation, SheetCompanyTotal } from "@/lib/purchase-bill-sheet";

export type PurchaseBillSheetPdfData = {
  computation: SheetComputation;
  title: string;
  invoiceNo: string;
  invoiceDate: string | null;
  companyName: string;
  companyLogoUrl: string | null;
  companyAddress: string | null;
  companyContact: string;
  companyGstin: string | null;
  vendorName: string;
  vendorAddress: string | null;
  vendorPhone: string | null;
  vendorGst: string | null;
  multiCompany: boolean;
  ledger: { billed: number; credited: number; paid: number; balance: number } | null;
  companyPayments: Map<string, { paid: number; balance: number }> | null;
  remark: string | null;
};

const styles = StyleSheet.create({
  page: { padding: 22, fontSize: 6.4, fontFamily: "Helvetica", color: "#111827" },
  headerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    borderBottomWidth: 2,
    borderBottomColor: "#111827",
    paddingBottom: 5,
    marginBottom: 5,
  },
  leftCol: { flexDirection: "row", flex: 1, paddingRight: 8 },
  rightCol: { width: "36%", textAlign: "right", fontSize: 6 },
  logo: { width: 30, height: 30, objectFit: "contain", marginRight: 5 },
  companyName: { fontSize: 8.5, fontWeight: 700, textTransform: "uppercase", color: "#374151" },
  tiny: { fontSize: 5.6, color: "#4b5563", lineHeight: 1.35 },
  title: { fontSize: 11, fontWeight: 700, marginTop: 2 },
  vendorName: { fontSize: 7.5, fontWeight: 700 },
  tableHead: {
    flexDirection: "row",
    borderBottomWidth: 0.7,
    borderBottomColor: "#9ca3af",
    paddingBottom: 1.5,
    marginBottom: 0.5,
    fontSize: 4.8,
    color: "#6b7280",
    textTransform: "uppercase",
  },
  row: { flexDirection: "row", borderBottomWidth: 0.4, borderBottomColor: "#e5e7eb", paddingVertical: 1.4, fontSize: 5.1 },
  rowTotal: { flexDirection: "row", borderTopWidth: 1, borderTopColor: "#6b7280", paddingVertical: 2, fontSize: 5.4, fontWeight: 700 },
  right: { textAlign: "right" },
  // Columns: Type / Size is the ORDER's size; Sq Ft is the billed area.
  cSr: { flex: 0.3 },
  cCo: { flex: 0.85 },
  cPo: { flex: 0.95 },
  cItem: { flex: 1.55 },
  cSize: { flex: 0.8 },
  cQty: { flex: 0.35, textAlign: "right", paddingRight: 2 },
  cUnit: { flex: 0.35, paddingLeft: 2 },
  cSqft: { flex: 0.75, textAlign: "right" },
  cRate: { flex: 0.55, textAlign: "right" },
  cAmount: { flex: 0.75, textAlign: "right" },
  cGst: { flex: 0.8, textAlign: "right" },
  cTotal: { flex: 0.78, textAlign: "right" },
  cOrder: { flex: 0.8, textAlign: "right" },
  cShip: { flex: 0.5, textAlign: "right" },
  cCourier: { flex: 0.5, textAlign: "right" },
  cPct: { flex: 0.5, textAlign: "right" },
  twoCol: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 6,
    borderTopWidth: 0.7,
    borderTopColor: "#9ca3af",
    paddingTop: 4,
  },
  sRow: { flexDirection: "row", justifyContent: "flex-end", paddingVertical: 0.5 },
  sLabel: { color: "#4b5563" },
  gross: { fontSize: 8, fontWeight: 700, marginTop: 1 },
  box: { marginTop: 3, borderTopWidth: 0.4, borderTopColor: "#e5e7eb", paddingTop: 2 },
  footer: { marginTop: 8, fontSize: 5.4, color: "#6b7280" },
  note: { fontSize: 4.6, color: "#9ca3af", marginTop: 1 },
});

/**
 * react-pdf cannot open a site-relative path (it tried C:\rugaralogo.png, so the
 * logo silently vanished from every PDF). A local /logo.png is handed over as a
 * filesystem path from public/; a remote URL is passed through.
 */
function resolveLogo(url: string | null): string | Buffer | null {
  if (!url) return null;
  if (/^https?:/i.test(url)) return url;
  const file = path.join(process.cwd(), "public", url.replace(/^\//, ""));
  // react-pdf treats every string as a URL (a local path becomes "fetch
  // failed"), so a file on disk is handed over as bytes.
  if (!fs.existsSync(file)) return null;
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

const inr = (n: number) => `Rs. ${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function SheetPdfDocument({ sheet }: { sheet: PurchaseBillSheetPdfData }) {
  const { computation: c } = sheet;
  const cols = c.lines.some((l) => l.companyId !== (c.lines[0]?.companyId ?? null));
  return (
    <Document title={`${sheet.title} ${sheet.invoiceNo} — ${sheet.vendorName}`} author={sheet.companyName}>
      <Page size="A4" style={styles.page}>
        <View style={styles.headerRow}>
          <View style={styles.leftCol}>
            {/* react-pdf's Image is a PDF primitive with no alt prop. */}
            {resolveLogo(sheet.companyLogoUrl) ? (
              // eslint-disable-next-line jsx-a11y/alt-text -- react-pdf Image has no alt prop
              <Image src={resolveLogo(sheet.companyLogoUrl) as string | Buffer} style={styles.logo} />
            ) : null}
            <View style={{ flex: 1 }}>
              <Text style={styles.companyName}>{sheet.companyName}</Text>
              {sheet.companyAddress ? <Text style={styles.tiny}>{sheet.companyAddress}</Text> : null}
              <Text style={styles.tiny}>
                {[sheet.companyGstin ? `GSTIN: ${sheet.companyGstin}` : null, sheet.companyContact].filter(Boolean).join(" · ")}
              </Text>
              <Text style={styles.title}>{sheet.title}</Text>
              <Text style={styles.tiny}>
                Invoice {sheet.invoiceNo} · {sheet.invoiceDate ?? "—"}
              </Text>
            </View>
          </View>
          <View style={styles.rightCol}>
            <Text style={styles.vendorName}>{sheet.vendorName}</Text>
            {sheet.vendorAddress ? <Text>{sheet.vendorAddress}</Text> : null}
            {sheet.vendorPhone ? <Text>Phone: {sheet.vendorPhone}</Text> : null}
            {sheet.vendorGst ? <Text>GST: {sheet.vendorGst}</Text> : null}
          </View>
        </View>

        {sheet.multiCompany ? (
          <Text style={{ ...styles.tiny, marginBottom: 3 }}>
            This bill is issued by {sheet.companyName}. The same invoice number also exists in the other companies —
            every entry is included ({c.lines.length} entries · {c.countedPOs} PO{c.countedPOs === 1 ? "" : "s"}).
          </Text>
        ) : null}

        <View style={styles.tableHead} fixed>
          <Text style={styles.cSr}>Sr.</Text>
          {cols ? <Text style={styles.cCo}>Company</Text> : null}
          <Text style={styles.cPo}>PO No.</Text>
          <Text style={styles.cItem}>Item / Work</Text>
          <Text style={styles.cSize}>Type / Size</Text>
          <Text style={styles.cQty}>Qty</Text>
          <Text style={styles.cUnit}>Unit</Text>
          <Text style={styles.cSqft}>{c.sizeColumnLabel}</Text>
          <Text style={styles.cRate}>Rate</Text>
          <Text style={styles.cAmount}>Amount</Text>
          <Text style={styles.cGst}>GST</Text>
          <Text style={styles.cTotal}>Total</Text>
          <Text style={styles.cOrder}>Order Value</Text>
          <Text style={styles.cShip}>Ship</Text>
          <Text style={styles.cCourier}>Courier</Text>
          <Text style={styles.cPct}>Purch %</Text>
        </View>

        {c.lines.map((l) => (
          <View key={l.id} style={styles.row} wrap={false}>
            <Text style={styles.cSr}>{l.sr}</Text>
            {cols ? <Text style={styles.cCo}>{l.companyName}</Text> : null}
            <Text style={styles.cPo}>{l.refNo}</Text>
            <Text style={styles.cItem}>{l.description}</Text>
            <Text style={styles.cSize}>{l.typeSize}</Text>
            <Text style={styles.cQty}>{l.qty}</Text>
            <Text style={styles.cUnit}>{l.unitDisplay}</Text>
            <View style={styles.cSqft}>
              <Text>{l.sizeDisplay}</Text>
              {l.sizeSubNote ? <Text style={styles.note}>{l.sizeSubNote}</Text> : null}
            </View>
            <Text style={styles.cRate}>{num(l.rate)}</Text>
            <Text style={styles.cAmount}>{num(l.amount)}</Text>
            <Text style={styles.cGst}>
              {l.gstRatePct === 0 ? "No GST" : num(l.gstAmount)}
              {l.gstRatePct != null && l.gstRatePct !== 0 ? ` (${l.gstType === "IGST" ? l.gstRatePct : l.gstRatePct * 2}%)` : ""}
            </Text>
            <Text style={styles.cTotal}>{num(l.lineTotal)}</Text>
            <Text style={styles.cOrder}>{l.orderValue > 0 ? num(l.orderValue) : "—"}</Text>
            <Text style={styles.cShip}>{l.ourShipping != null ? num(l.ourShipping) : "—"}</Text>
            <Text style={styles.cCourier}>{l.courierShipping != null ? num(l.courierShipping) : "—"}</Text>
            <Text style={styles.cPct}>{l.purchasePct != null ? `${l.purchasePct.toFixed(1)}%` : "—"}</Text>
          </View>
        ))}

        {c.lines.length > 0 && (
          <View style={styles.rowTotal}>
            <Text style={{ flex: cols ? 4.45 : 3.6, textAlign: "right", paddingRight: 4 }}>TOTAL</Text>
            <Text style={styles.cSqft} />
            <Text style={styles.cRate} />
            <Text style={styles.cAmount}>{num(c.subtotal)}</Text>
            <Text style={styles.cGst}>{c.isGst ? num(c.gstTotal) : "—"}</Text>
            <Text style={styles.cTotal}>{num(c.subtotal + c.gstTotal)}</Text>
            <Text style={styles.cOrder}>{c.totalOrderValue > 0 ? num(c.totalOrderValue) : "—"}</Text>
            <Text style={styles.cShip}>{num(c.totalOurShipping)}</Text>
            <Text style={styles.cCourier}>{num(c.totalCourierShipping)}</Text>
            <Text style={styles.cPct}>{c.overallPurchasePct != null ? `${c.overallPurchasePct.toFixed(1)}%` : "—"}</Text>
          </View>
        )}

        <View style={styles.twoCol}>
          <View style={{ width: "48%" }}>
            <Text style={{ fontWeight: 700, marginBottom: 1.5 }}>Invoice Summary</Text>
            <Text style={styles.tiny}>
              {c.lines.length} entr{c.lines.length === 1 ? "y" : "ies"}
              {c.countedPOs > 0 ? ` · ${c.countedPOs} PO` : ""}
              {c.companyTotalsList.length > 1 ? ` · ${c.companyTotalsList.length} companies` : ""}
            </Text>
            <Text style={styles.tiny}>Vendor: {sheet.vendorName}</Text>
            <Text style={styles.tiny}>Invoice: {sheet.invoiceNo} · {sheet.invoiceDate ?? "—"}</Text>
            {c.companyTotalsList.length > 1 ? (
              <View style={styles.box}>
                <Text style={{ fontWeight: 700, marginBottom: 1 }}>Company-wise</Text>
                <View style={{ flexDirection: "row", borderBottomWidth: 0.4, borderBottomColor: "#d1d5db" }}>
                  <Text style={{ flex: 2, fontSize: 4.8 }}>Company</Text>
                  <Text style={{ flex: 0.7, fontSize: 4.8, textAlign: "right" }}>Entries</Text>
                  <Text style={{ flex: 1, fontSize: 4.8, textAlign: "right" }}>Pre-GST</Text>
                  <Text style={{ flex: 1, fontSize: 4.8, textAlign: "right" }}>Total</Text>
                </View>
                {c.companyTotalsList.map((co: SheetCompanyTotal) => (
                  <View key={co.id ?? "none"} style={{ flexDirection: "row" }}>
                    <Text style={{ flex: 2, fontSize: 5 }}>{co.name}</Text>
                    <Text style={{ flex: 0.7, fontSize: 5, textAlign: "right" }}>{co.entries}</Text>
                    <Text style={{ flex: 1, fontSize: 5, textAlign: "right" }}>{num(co.subtotal)}</Text>
                    <Text style={{ flex: 1, fontSize: 5, textAlign: "right" }}>{num(co.total)}</Text>
                  </View>
                ))}
              </View>
            ) : null}
            {sheet.ledger ? <Text style={{ ...styles.note, marginTop: 3 }}>Billed / paid / balance: see the box on the right.</Text> : null}
          </View>

          <View style={{ width: "48%" }}>
            <View style={styles.sRow}>
              <Text style={styles.sLabel}>SUBTOTAL (pre-GST): </Text>
              <Text>{inr(c.subtotal)}</Text>
            </View>
            <View style={styles.sRow}>
              <Text style={styles.sLabel}>GST: </Text>
              <Text>{inr(c.gstTotal)}</Text>
            </View>
            <View style={styles.sRow}>
              <Text style={styles.sLabel}>ROUND OFF: </Text>
              <Text>{inr(c.roundOff)}</Text>
            </View>
            <View style={styles.sRow}>
              <Text style={styles.gross}>GROSS TOTAL: </Text>
              <Text style={styles.gross}>{inr(c.grossTotal)}</Text>
            </View>
            {sheet.ledger ? (
              <View style={styles.box}>
                <View style={styles.sRow}>
                  <Text style={styles.sLabel}>BILLED (finance): </Text>
                  <Text>{inr(sheet.ledger.billed)}</Text>
                </View>
                <View style={styles.sRow}>
                  <Text style={styles.sLabel}>CREDIT NOTES / ADJ: </Text>
                  <Text>{inr(sheet.ledger.credited)}</Text>
                </View>
                <View style={styles.sRow}>
                  <Text style={styles.sLabel}>PAID: </Text>
                  <Text>{inr(sheet.ledger.paid)}</Text>
                </View>
                <View style={styles.sRow}>
                  <Text style={{ fontWeight: 700 }}>BALANCE DUE: </Text>
                  <Text style={{ fontWeight: 700 }}>{inr(sheet.ledger.balance)}</Text>
                </View>
              </View>
            ) : (
              <Text style={styles.note}>Not sent to the finance ledger yet — no paid/balance yet.</Text>
            )}
            {c.countedPOs > 0 ? (
              <View style={styles.box}>
                <View style={styles.sRow}>
                  <Text style={styles.sLabel}>ORDER VALUE: </Text>
                  <Text>{inr(c.totalOrderValue)}</Text>
                </View>
                <View style={styles.sRow}>
                  <Text style={styles.sLabel}>OUR SHIPPING CHARGE: </Text>
                  <Text>{inr(c.totalOurShipping)}</Text>
                </View>
                <View style={styles.sRow}>
                  <Text style={styles.sLabel}>COURIER SHIPPING (incl. GST): </Text>
                  <Text>{inr(c.totalCourierShipping)}</Text>
                </View>
                <View style={styles.sRow}>
                  <Text style={{ fontWeight: 700 }}>PURCHASE % (of order value, incl. GST): </Text>
                  <Text style={{ fontWeight: 700 }}>{c.overallPurchasePct != null ? `${c.overallPurchasePct.toFixed(1)}%` : "—"}</Text>
                </View>
              </View>
            ) : null}
          </View>
        </View>

        <View style={styles.footer}>
          {sheet.remark ? <Text>Remark: {sheet.remark}</Text> : null}
          <Text style={{ fontStyle: "italic", marginTop: 2 }}>
            This is a computer-generated {sheet.title.toLowerCase()} sheet from the Nyko Mart Order Management System — no
            signature required.
          </Text>
        </View>
      </Page>
    </Document>
  );
}

export async function renderPurchaseBillSheetPdf(sheet: PurchaseBillSheetPdfData): Promise<Buffer> {
  const instance = pdf(<SheetPdfDocument sheet={sheet} />);
  const blob = await instance.toBuffer();
  return await streamToBuffer(blob as unknown as NodeJS.ReadableStream);
}

function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}
