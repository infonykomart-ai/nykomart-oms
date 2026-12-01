// 2026-12-02 — "jo invoice no ke upar link sheet generate hoti hai vahi print,
// whatsaap, telegram, email, pdf, save pdf par aani chahiye".
//
// The invoice-number link opens /dashboard/documents/purchase-bills/[id]/report
// — the Purchase Bill A4 sheet (one row per item, order value, shipping,
// purchase %, then the invoice totals and the finance ledger box). The bill
// statement dialog's buttons produced a DIFFERENT document from the same bill,
// so the same invoice printed two ways depending on which button was used.
//
// This loader produces the sheet's numbers once, from the same source rows the
// report page reads, so the PDF / print / share paths can render that sheet
// instead of a second, different statement. It deliberately mirrors the report
// page's formulas (qty × size × rate, GST as round(amount × pct) / 100, purchase
// % on the GST-inclusive line value) rather than re-deriving anything.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { BillStatementData } from "@/lib/bill-statement";
import { loadOrderShippingFigures } from "@/lib/orders/shipping-figures";
import { purchaseAreaSqFt } from "@/lib/length-units";
import type { Database } from "@/types/database";

type Client = SupabaseClient<Database>;
type PurchaseBillRow = Database["public"]["Tables"]["purchase_bills"]["Row"];

export type SheetLine = {
  sr: number;
  refNo: string;
  description: string;
  sizeLabel: string;
  sizeNote: string | null;
  qty: number;
  unit: string;
  rate: number;
  amount: number;
  gstRatePct: number | null;
  gstLabel: string;
  gstAmount: number;
  total: number;
  orderValue: number;
  ourShipping: number | null;
  courierShipping: number | null;
  purchasePct: number | null;
};

export type PurchaseBillSheet = {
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
  lines: SheetLine[];
  entries: number;
  poCount: number;
  subtotal: number;
  gstTotal: number;
  roundOff: number;
  grossTotal: number;
  totalOrderValue: number;
  totalOurShipping: number;
  totalCourierShipping: number;
  purchasePct: number | null;
  ledger: { billed: number; credited: number; paid: number; balance: number } | null;
  remark: string | null;
};

const money2 = (n: number) => Math.round(n * 100) / 100;
const SQ_UNIT_WORD: Record<string, string> = { FT: "ft", MTR: "mtr", INCH: "in", YARD: "yd", CM: "cm" };

/**
 * The sheet behind a bill statement — same rows, same formulas, same totals as
 * /dashboard/documents/purchase-bills/[id]/report. Returns null for a bill that
 * is not a purchase bill (courier/duty keep their own statement document).
 */
export async function loadPurchaseBillSheet(
  supabase: Client,
  data: BillStatementData
): Promise<PurchaseBillSheet | null> {
  if (data.bill.source !== "purchase_bill" || !data.bill.source_id) return null;
  const ids = data.poLines.map((l) => l.purchaseBillId).filter(Boolean);
  if (ids.length === 0) return null;

  const { data: rowsRaw } = await supabase.from("purchase_bills").select("*").in("id", ids);
  const rows = (rowsRaw ?? []) as PurchaseBillRow[];
  if (rows.length === 0) return null;

  const orderIds = Array.from(new Set(rows.map((r) => r.order_id).filter((v): v is string => !!v)));
  const figures = await loadOrderShippingFigures(supabase, orderIds);

  const lines: SheetLine[] = rows.map((r, i) => {
    const qty = Number(r.qty);
    const size = Number(r.sq_feet ?? 0);
    const rate = Number(r.unit_rate);
    const amount = qty * size * rate;
    const storedRate = r.gst_rate_pct != null ? Number(r.gst_rate_pct) : null;
    const totalRatePct = storedRate != null ? (r.gst_type === "IGST" ? storedRate : storedRate * 2) : 5;
    const gstAmount = Math.round(amount * totalRatePct) / 100;
    const fig = r.order_id ? figures.get(r.order_id) : undefined;
    const orderValue = fig?.orderValueInr ?? 0;
    const measured = r.length_value != null && r.width_value != null && r.area_value != null;
    const asBilled = (r.size_mode ?? "area") === "as_billed";
    const sqFt = purchaseAreaSqFt(size, r.qty_unit);
    const unitWord = SQ_UNIT_WORD[r.qty_unit ?? "FT"] ?? r.qty_unit ?? "FT";

    // Same display rule as the sheet: a measured row prints its area in the
    // company's report unit (sq ft here), an as-billed row prints the figure as
    // entered, a legacy row prints its sq ft conversion with the raw value noted.
    let sizeLabel: string;
    let sizeNote: string | null = null;
    if (measured) {
      sizeLabel = money2(Number(r.area_value)).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      sizeNote = "SQ FT";
    } else if (asBilled) {
      sizeLabel = `${money2(size).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${unitWord}`;
    } else if (sqFt != null) {
      sizeLabel = money2(sqFt).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      if ((r.qty_unit ?? "FT") !== "FT") sizeNote = `(${money2(size)} sq ${unitWord})`;
    } else {
      sizeLabel = "—";
    }

    return {
      sr: i + 1,
      refNo: data.poLines.find((l) => l.purchaseBillId === r.id)?.refNo ?? "—",
      description: r.work_description ?? "—",
      sizeLabel,
      sizeNote,
      qty,
      unit: r.qty_unit ?? "FT",
      rate,
      amount,
      gstRatePct: storedRate,
      gstLabel: storedRate === 0 ? "No GST" : totalRatePct.toFixed(0) + "%",
      gstAmount,
      total: amount + gstAmount,
      orderValue,
      ourShipping: fig?.ourShippingInr ?? null,
      courierShipping: fig?.courierGrossInr ?? null,
      purchasePct: orderValue > 0 ? ((amount + gstAmount) / orderValue) * 100 : null,
    };
  });

  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  const gstTotal = lines.reduce((s, l) => s + l.gstAmount, 0);
  const roundOff = rows.reduce((s, r) => s + Number((r as { round_off_amt?: number | null }).round_off_amt ?? 0), 0);
  const grossTotal = subtotal + gstTotal + roundOff;

  // Order-level figures are counted once per PO, not once per line.
  let totalOrderValue = 0;
  let totalOurShipping = 0;
  let totalCourierShipping = 0;
  const counted = new Set<string>();
  for (const r of rows) {
    if (!r.order_id || counted.has(r.order_id)) continue;
    counted.add(r.order_id);
    const fig = figures.get(r.order_id);
    totalOrderValue += fig?.orderValueInr ?? 0;
    totalOurShipping += fig?.ourShippingInr ?? 0;
    totalCourierShipping += fig?.courierGrossInr ?? 0;
  }

  return {
    title: ((rows[0] as { bill_kind?: string | null }).bill_kind ?? "purchase") === "printing" ? "Printing Bill" : "Purchase Bill",
    invoiceNo: data.invoiceRef,
    invoiceDate: data.bill.invoice_date,
    companyName: data.companyName,
    companyLogoUrl: data.company?.logo_url ?? null,
    companyAddress: data.profile?.address ?? null,
    companyContact: [data.profile?.phone ? `Ph: ${data.profile.phone}` : null, data.profile?.email]
      .filter(Boolean)
      .join(" · "),
    companyGstin: data.profile?.gstin ?? null,
    vendorName: data.party.name,
    vendorAddress: data.party.address,
    vendorPhone: data.party.contact_no,
    vendorGst: data.party.gst,
    lines,
    entries: lines.length,
    poCount: counted.size,
    subtotal: money2(subtotal),
    gstTotal: money2(gstTotal),
    roundOff: money2(roundOff),
    grossTotal: money2(grossTotal),
    totalOrderValue: money2(totalOrderValue),
    totalOurShipping: money2(totalOurShipping),
    totalCourierShipping: money2(totalCourierShipping),
    purchasePct: totalOrderValue > 0 ? ((subtotal + gstTotal) / totalOrderValue) * 100 : null,
    ledger:
      data.bill.total_amt > 0 || data.bill.balance_due > 0
        ? {
            billed: money2(data.bill.total_amt),
            credited: money2(data.bill.credit_note_amt + data.bill.adj_amt),
            paid: money2(data.bill.total_paid),
            balance: money2(data.bill.balance_due),
          }
        : null,
    remark: data.bill.remark,
  };
}
