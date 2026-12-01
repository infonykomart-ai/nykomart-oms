// 2026-12-02 — the Purchase Bill SHEET as a real PDF file.
//
// "jo invoice no ke upar link sheet generate hoti hai vahi print, whatsaap,
// telegram, email, pdf, save pdf par aani chahiye" — every share/print button on
// a purchase-bill statement now produces THIS document: the same letterhead, the
// same one-row-per-item table (PO, item, type/size, qty, unit, sq ft, rate,
// amount, GST, total, order value, shipping, courier, purchase %), the same
// invoice totals and the same finance-ledger box as
// /dashboard/documents/purchase-bills/[id]/report. Before this the statement's
// PDF was a different layout for the same bill, so one invoice printed two ways.
//
// Numbers come from loadPurchaseBillSheet() — the same source rows and formulas
// the report page uses — so the sheet on screen and this file cannot disagree.
import React from "react";
import { Document, Page, Text, View, StyleSheet, Image, pdf } from "@react-pdf/renderer";
import type { PurchaseBillSheet } from "@/lib/purchase-bill-sheet";

const styles = StyleSheet.create({
  page: { padding: 26, fontSize: 7, fontFamily: "Helvetica", color: "#111827" },
  headerRow: { flexDirection: "row", justifyContent: "space-between", borderBottomWidth: 2, borderBottomColor: "#111827", paddingBottom: 6, marginBottom: 6 },
  logo: { width: 34, height: 34, objectFit: "contain", marginRight: 6 },
  companyName: { fontSize: 9, fontWeight: 700, textTransform: "uppercase", color: "#374151" },
  small: { fontSize: 6, color: "#4b5563" },
  title: { fontSize: 12, fontWeight: 700, marginTop: 3 },
  rightBlock: { textAlign: "right", fontSize: 6.5, lineHeight: 1.45 },
  vendorName: { fontSize: 8, fontWeight: 700 },
  tableHead: { flexDirection: "row", borderBottomWidth: 0.75, borderBottomColor: "#9ca3af", paddingBottom: 2, marginBottom: 1, fontSize: 5.2, color: "#6b7280", textTransform: "uppercase" },
  row: { flexDirection: "row", borderBottomWidth: 0.4, borderBottomColor: "#e5e7eb", paddingVertical: 1.6, fontSize: 5.6 },
  rowTotal: { flexDirection: "row", borderTopWidth: 1, borderTopColor: "#6b7280", paddingVertical: 2.5, fontSize: 6, fontWeight: 700 },
  cSr: { width: "3%" },
  cPo: { width: "8%" },
  cItem: { width: "15%" },
  cSize: { width: "8%" },
  cQty: { width: "4%", textAlign: "right" },
  cUnit: { width: "4%" },
  cSqft: { width: "8%", textAlign: "right" },
  cRate: { width: "7%", textAlign: "right" },
  cAmount: { width: "9%", textAlign: "right" },
  cGst: { width: "8%", textAlign: "right" },
  cTotal: { width: "9%", textAlign: "right" },
  cOrder: { width: "9%", textAlign: "right" },
  cShip: { width: "6%", textAlign: "right" },
  cCourier: { width: "6%", textAlign: "right" },
  cPct: { width: "7%", textAlign: "right" },
  note: { fontSize: 4.8, color: "#9ca3af" },
  twoCol: { flexDirection: "row", justifyContent: "space-between", marginTop: 8, borderTopWidth: 0.75, borderTopColor: "#9ca3af", paddingTop: 5 },
  summaryLine: { flexDirection: "row", justifyContent: "flex-end", gap: 6, paddingVertical: 0.8 },
  gross: { fontSize: 9, fontWeight: 700, marginTop: 2 },
  ledgerBox: { marginTop: 4, borderTopWidth: 0.5, borderTopColor: "#e5e7eb", paddingTop: 3 },
  footer: { marginTop: 10, fontSize: 5.8, color: "#6b7280" },
});

const inr = (n: number) => `Rs. ${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function SheetPdfDocument({ sheet }: { sheet: PurchaseBillSheet }) {
  return (
    <Document title={`${sheet.title} ${sheet.invoiceNo} — ${sheet.vendorName}`} author={sheet.companyName}>
      <Page size="A4" style={styles.page}>
        <View style={styles.headerRow}>
          <View style={{ flexDirection: "row", flex: 1 }}>
            {/* react-pdf's Image is a PDF primitive with no alt prop. */}
            {/* eslint-disable-next-line jsx-a11y/alt-text */}
            {sheet.companyLogoUrl ? <Image src={sheet.companyLogoUrl} style={styles.logo} /> : null}
            <View>
              <Text style={styles.companyName}>{sheet.companyName}</Text>
              {sheet.companyAddress ? <Text style={styles.small}>{sheet.companyAddress}</Text> : null}
              <Text style={styles.small}>
                {[sheet.companyGstin ? `GSTIN: ${sheet.companyGstin}` : null, sheet.companyContact].filter(Boolean).join(" · ")}
              </Text>
              <Text style={styles.title}>{sheet.title}</Text>
              <Text style={styles.small}>
                Invoice {sheet.invoiceNo} · {sheet.invoiceDate ?? "—"}
              </Text>
            </View>
          </View>
          <View style={styles.rightBlock}>
            <Text style={styles.vendorName}>{sheet.vendorName}</Text>
            {sheet.vendorAddress ? <Text>{sheet.vendorAddress}</Text> : null}
            {sheet.vendorPhone ? <Text>Phone: {sheet.vendorPhone}</Text> : null}
            {sheet.vendorGst ? <Text>GST: {sheet.vendorGst}</Text> : null}
          </View>
        </View>

        <View style={styles.tableHead}>
          <Text style={styles.cSr}>Sr.</Text>
          <Text style={styles.cPo}>PO No.</Text>
          <Text style={styles.cItem}>Item / Work</Text>
          <Text style={styles.cSize}>Type / Size</Text>
          <Text style={styles.cQty}>Qty</Text>
          <Text style={styles.cUnit}>Unit</Text>
          <Text style={styles.cSqft}>Sq Ft</Text>
          <Text style={styles.cRate}>Rate</Text>
          <Text style={styles.cAmount}>Amount</Text>
          <Text style={styles.cGst}>GST</Text>
          <Text style={styles.cTotal}>Total</Text>
          <Text style={styles.cOrder}>Order Value</Text>
          <Text style={styles.cShip}>Ship</Text>
          <Text style={styles.cCourier}>Courier</Text>
          <Text style={styles.cPct}>Purch %</Text>
        </View>

        {sheet.lines.map((l) => (
          <View key={l.sr} style={styles.row} wrap={false}>
            <Text style={styles.cSr}>{l.sr}</Text>
            <Text style={styles.cPo}>{l.refNo}</Text>
            <Text style={styles.cItem}>{l.description}</Text>
            <Text style={styles.cSize}>{l.sizeLabel}</Text>
            <Text style={styles.cQty}>{l.qty}</Text>
            <Text style={styles.cUnit}>{l.unit}</Text>
            <View style={styles.cSqft}>
              <Text>{l.sizeNote ? l.sizeNote.replace(/[()]/g, "") : ""}</Text>
            </View>
            <Text style={styles.cRate}>{num(l.rate)}</Text>
            <Text style={styles.cAmount}>{num(l.amount)}</Text>
            <Text style={styles.cGst}>
              {l.gstRatePct === 0 ? "No GST" : `${num(l.gstAmount)} (${l.gstLabel})`}
            </Text>
            <Text style={styles.cTotal}>{num(l.total)}</Text>
            <Text style={styles.cOrder}>{l.orderValue > 0 ? num(l.orderValue) : "—"}</Text>
            <Text style={styles.cShip}>{l.ourShipping != null ? num(l.ourShipping) : "—"}</Text>
            <Text style={styles.cCourier}>{l.courierShipping != null ? num(l.courierShipping) : "—"}</Text>
            <Text style={styles.cPct}>{l.purchasePct != null ? `${l.purchasePct.toFixed(1)}%` : "—"}</Text>
          </View>
        ))}

        {sheet.lines.length > 0 && (
          <View style={styles.rowTotal}>
            <Text style={{ width: "69%", textAlign: "right", paddingRight: 4 }}>TOTAL</Text>
            <Text style={styles.cAmount}>{num(sheet.subtotal)}</Text>
            <Text style={styles.cGst}>{num(sheet.gstTotal)}</Text>
            <Text style={styles.cTotal}>{num(sheet.subtotal + sheet.gstTotal)}</Text>
            <Text style={styles.cOrder}>{sheet.totalOrderValue > 0 ? num(sheet.totalOrderValue) : "—"}</Text>
            <Text style={styles.cShip}>{num(sheet.totalOurShipping)}</Text>
            <Text style={styles.cCourier}>{num(sheet.totalCourierShipping)}</Text>
            <Text style={styles.cPct}>{sheet.purchasePct != null ? `${sheet.purchasePct.toFixed(1)}%` : "—"}</Text>
          </View>
        )}

        <View style={styles.twoCol}>
          <View style={{ width: "52%" }}>
            <Text style={{ fontWeight: 700, marginBottom: 2 }}>Invoice Summary</Text>
            <Text style={styles.small}>
              {sheet.entries} entr{sheet.entries === 1 ? "y" : "ies"}
              {sheet.poCount > 0 ? ` · ${sheet.poCount} PO` : ""}
            </Text>
            <Text style={styles.small}>Vendor: {sheet.vendorName}</Text>
            <Text style={styles.small}>Invoice: {sheet.invoiceNo} · {sheet.invoiceDate ?? "—"}</Text>
            <Text style={styles.small}>Issued by: {sheet.companyName}</Text>
          </View>
          <View style={{ width: "46%" }}>
            <View style={styles.summaryLine}>
              <Text>SUBTOTAL (pre-GST): </Text>
              <Text>{inr(sheet.subtotal)}</Text>
            </View>
            <View style={styles.summaryLine}>
              <Text>GST: </Text>
              <Text>{inr(sheet.gstTotal)}</Text>
            </View>
            <View style={styles.summaryLine}>
              <Text>ROUND OFF: </Text>
              <Text>{inr(sheet.roundOff)}</Text>
            </View>
            <View style={styles.summaryLine}>
              <Text style={styles.gross}>GROSS TOTAL: </Text>
              <Text style={styles.gross}>{inr(sheet.grossTotal)}</Text>
            </View>
            {sheet.ledger ? (
              <View style={styles.ledgerBox}>
                <View style={styles.summaryLine}>
                  <Text>BILLED (finance): </Text>
                  <Text>{inr(sheet.ledger.billed)}</Text>
                </View>
                <View style={styles.summaryLine}>
                  <Text>CREDIT NOTES / ADJ: </Text>
                  <Text>{inr(sheet.ledger.credited)}</Text>
                </View>
                <View style={styles.summaryLine}>
                  <Text>PAID: </Text>
                  <Text>{inr(sheet.ledger.paid)}</Text>
                </View>
                <View style={styles.summaryLine}>
                  <Text style={{ fontWeight: 700 }}>BALANCE DUE: </Text>
                  <Text style={{ fontWeight: 700 }}>{inr(sheet.ledger.balance)}</Text>
                </View>
              </View>
            ) : (
              <Text style={styles.note}>Not sent to the finance ledger yet — no paid/balance yet.</Text>
            )}
            {sheet.poCount > 0 && (
              <View style={styles.ledgerBox}>
                <View style={styles.summaryLine}>
                  <Text>ORDER VALUE: </Text>
                  <Text>{inr(sheet.totalOrderValue)}</Text>
                </View>
                <View style={styles.summaryLine}>
                  <Text>OUR SHIPPING CHARGE: </Text>
                  <Text>{inr(sheet.totalOurShipping)}</Text>
                </View>
                <View style={styles.summaryLine}>
                  <Text>COURIER SHIPPING (incl. GST): </Text>
                  <Text>{inr(sheet.totalCourierShipping)}</Text>
                </View>
                <View style={styles.summaryLine}>
                  <Text style={{ fontWeight: 700 }}>PURCHASE % (of order value, incl. GST): </Text>
                  <Text style={{ fontWeight: 700 }}>{sheet.purchasePct != null ? `${sheet.purchasePct.toFixed(1)}%` : "—"}</Text>
                </View>
              </View>
            )}
          </View>
        </View>

        <View style={styles.footer}>
          {sheet.remark ? <Text>Remark: {sheet.remark}</Text> : null}
          <Text style={{ fontStyle: "italic", marginTop: 3 }}>
            This is a computer-generated {sheet.title.toLowerCase()} sheet from the Nyko Mart Order Management System — no signature required.
          </Text>
        </View>
      </Page>
    </Document>
  );
}

export async function renderPurchaseBillSheetPdf(sheet: PurchaseBillSheet): Promise<Buffer> {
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
