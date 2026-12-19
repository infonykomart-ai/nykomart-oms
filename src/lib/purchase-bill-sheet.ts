// 2026-12-02 — ONE calculation for the Purchase Bill sheet.
//
// The sheet is shown in three places: the report page
// (/dashboard/documents/purchase-bills/[id]/report), the statement dialog's
// Sheet tab (which frames that page) and the PDF every share button emits
// (/api/purchase-bill-sheet/[billId]?format=pdf). Before this file, the page and
// the PDF each had their own copy of the maths and could drift — so the numbers
// now come from computePurchaseBillSheet() in both, and nothing re-derives them.
//
// Column rules (fixed 2026-12-02 — "jo Sq Ft column galat aa raha hai"):
//   Type / Size = the ORDER's size label (9X9 FT), as the sheet prints it.
//   Sq Ft       = the billed area, normalised to square feet (purchaseAreaSqFt),
//                 or the measured area in the company's report unit.
// The PDF had them swapped and printed the unit word instead of the area.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { BillStatementData } from "@/lib/bill-statement";
import { loadOrderShippingFigures } from "@/lib/orders/shipping-figures";
import { purchaseAreaSqFt } from "@/lib/length-units";
import { AREA_UNIT_LABEL, convertArea, type AreaUnit } from "@/lib/measurement";
import type { Database } from "@/types/database";

type Client = SupabaseClient<Database>;

export type SheetRow = {
  id: string;
  order_id: string | null;
  company_id: string | null;
  work_description: string | null;
  qty: number | string;
  sq_feet: number | string | null;
  qty_unit: string | null;
  unit_rate: number | string;
  gst_rate_pct: number | string | null;
  gst_type: string | null;
  /** Stored generated columns (present because callers select *). */
  total_amount?: number | string | null;
  g_total_plus_gst?: number | string | null;
  round_off_amt?: number | string | null;
  size_mode?: string | null;
  length_value?: number | string | null;
  width_value?: number | string | null;
  area_value?: number | string | null;
  length_unit?: string | null;
  width_unit?: string | null;
  area_display_unit?: string | null;
};

export type SheetLine = {
  sr: number;
  id: string;
  orderId: string | null;
  companyId: string | null;
  companyName: string;
  refNo: string;
  /** The order's own size label (9X9 FT), when the row is linked to an order. */
  orderSize: string | null;
  /**
   * What the Type / Size column actually prints: the order's label, else the
   * size entered on the bill itself (measured dimensions, or the billed figure).
   * 2026-12-02 — "size bhi nahi aari isme": rows without an order (general
   * stock) or with an order that has no size label printed a bare dash, so the
   * vendor's own size was lost from the sheet.
   */
  typeSize: string;
  description: string;
  qty: number;
  unit: string;
  /**
   * What the Unit column prints. 2026-12-02 — "qty unit vale section me FT ka
   * kya kaam hai": a piece counted once and billed by area printed "1 FT",
   * which reads as one foot. The area lives in the Sq Ft column, so an area row
   * shows "pcs" here and only a linear (as-billed) row keeps its length unit.
   */
  unitDisplay: string;
  /** Raw billed area in the bill's own unit (what the amount formula uses). */
  size: number;
  asBilled: boolean;
  sizeSqFt: number | null;
  sizeUnit: string;
  measured: boolean;
  originalSize: string | null;
  reportArea: number | null;
  reportAreaUnit: AreaUnit;
  /** Exactly what the Sq Ft column prints. */
  sizeDisplay: string;
  /** Small grey line under it (report unit, or the raw value when converted). */
  sizeSubNote: string | null;
  rate: number;
  amount: number;
  gstRatePct: number | null;
  gstType: string | null;
  gstAmount: number;
  lineTotal: number;
  orderValue: number;
  ourShipping: number | null;
  courierShipping: number | null;
  courierBillSourced: boolean;
  purchasePct: number | null;
};

export type SheetCompanyTotal = {
  id: string | null;
  name: string;
  entries: number;
  poCount: number;
  subtotal: number;
  gst: number;
  roundOff: number;
  total: number;
};

export type SheetComputation = {
  lines: SheetLine[];
  subtotal: number;
  gstTotal: number;
  roundOff: number;
  grossTotal: number;
  isGst: boolean;
  sizeColumnLabel: string;
  totalOrderValue: number;
  totalOurShipping: number;
  totalCourierShipping: number;
  overallPurchasePct: number | null;
  countedPOs: number;
  companyTotalsList: SheetCompanyTotal[];
};

export type ShippingFigure = {
  orderValueInr: number;
  ourShippingInr: number;
  courierGrossInr: number;
  courierBillSourced: boolean;
};

const LENGTH_WORD: Record<string, string> = { FT: "ft", MTR: "mtr", INCH: "in", YARD: "yd", CM: "cm" };
const LENGTH_UNITS = new Set(["FT", "MTR", "INCH", "CM", "YARD"]);
const SQ_UNIT_WORD: Record<string, string> = { FT: "ft", MTR: "mtr", INCH: "in", YARD: "yd", CM: "cm" };
const money2 = (n: number) => Math.round(n * 100) / 100;
const fmt = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Size/area: up to 6 decimals (2.083333) so the sheet's qty × size × rate ties out. */
const fmtSize = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 6 });

/**
 * Every number on the Purchase Bill sheet, from the invoice's own rows.
 * Pure — no queries — so the page, the dialog and the PDF all call this.
 */
export function computePurchaseBillSheet(args: {
  rows: SheetRow[];
  figures: Map<string, ShippingFigure>;
  orderRef: Map<string, string>;
  orderSize: Map<string, string | null>;
  companyNameById: Map<string, string>;
  reportUnit: AreaUnit;
}): SheetComputation {
  const { rows, figures, orderRef, orderSize, companyNameById, reportUnit } = args;

  const lines: SheetLine[] = rows.map((r, i) => {
    const qty = Number(r.qty);
    const size = Number(r.sq_feet ?? 0);
    const rate = Number(r.unit_rate);
    const storedRate = r.gst_rate_pct != null ? Number(r.gst_rate_pct) : null;
    const totalRatePct = storedRate != null ? (r.gst_type === "IGST" ? storedRate : storedRate * 2) : 5;
    // 2026-12-19 — prefer the stored generated total_amount / g_total_plus_gst so
    // the sheet matches Finance to the paisa; fall back to the same formula
    // (with area_value winning over sq_feet) only when a caller omits them.
    const area = r.area_value != null ? Number(r.area_value) : size;
    const rawAmount = qty * area * rate;
    const roundOff = Number(r.round_off_amt ?? 0);
    const amount = r.total_amount != null ? Number(r.total_amount) : money2(rawAmount);
    const gstAmount =
      r.g_total_plus_gst != null
        ? money2(Number(r.g_total_plus_gst) - roundOff - amount)
        : Math.round(rawAmount * totalRatePct) / 100;
    const fig = r.order_id ? figures.get(r.order_id) : undefined;
    const orderValue = fig?.orderValueInr ?? 0;
    const measured = r.length_value != null && r.width_value != null && r.area_value != null;
    const areaUnit = (r.area_display_unit as AreaUnit) ?? "SQ_FT";
    const asBilled = (r.size_mode ?? "area") === "as_billed";
    const sqFt = purchaseAreaSqFt(size, r.qty_unit);
    const unitWord = SQ_UNIT_WORD[r.qty_unit ?? "FT"] ?? r.qty_unit ?? "FT";

    // Sq Ft column: the area, never the unit word (the PDF used to print
    // "1FT" here because the columns were swapped).
    let sizeDisplay: string;
    let sizeSubNote: string | null = null;
    if (measured) {
      const converted = convertArea(Number(r.area_value), areaUnit, reportUnit);
      sizeDisplay = fmtSize(money2(converted));
      const orig = `${Number(r.length_value)} ${LENGTH_WORD[r.length_unit as string] ?? r.length_unit} × ${Number(r.width_value)} ${
        LENGTH_WORD[r.width_unit as string] ?? r.width_unit
      }`;
      sizeSubNote = `${AREA_UNIT_LABEL[reportUnit as AreaUnit]} · ${orig}`;
    } else if (asBilled) {
      sizeDisplay = `${fmtSize(money2(size))} ${unitWord}`;
    } else if (sqFt != null) {
      sizeDisplay = fmtSize(money2(sqFt));
      if ((r.qty_unit ?? "FT") !== "FT") sizeSubNote = `(${fmtSize(money2(size))} sq ${unitWord})`;
    } else {
      sizeDisplay = "—";
    }

    return {
      sr: i + 1,
      id: r.id,
      orderId: r.order_id,
      companyId: r.company_id,
      companyName: r.company_id ? companyNameById.get(r.company_id) ?? "—" : "—",
      refNo: r.order_id ? orderRef.get(r.order_id) ?? "—" : "—",
      orderSize: r.order_id ? orderSize.get(r.order_id) ?? null : null,
      typeSize:
        (r.order_id ? orderSize.get(r.order_id) : null) ||
        (measured
          ? `${Number(r.length_value)} ${LENGTH_WORD[r.length_unit as string] ?? r.length_unit} × ${Number(r.width_value)} ${
              LENGTH_WORD[r.width_unit as string] ?? r.width_unit
            }`
          : size > 0
            ? `${fmtSize(money2(size))} ${unitWord}`
            : "—"),
      description: r.work_description ?? "—",
      qty,
      unit: r.qty_unit ?? "FT",
      unitDisplay: asBilled ? (r.qty_unit ?? "FT") : LENGTH_UNITS.has(r.qty_unit ?? "FT") ? "pcs" : (r.qty_unit ?? "pcs"),
      size,
      asBilled,
      sizeSqFt: sqFt,
      sizeUnit: r.qty_unit ?? "FT",
      measured,
      originalSize: measured
        ? `${Number(r.length_value)} ${LENGTH_WORD[r.length_unit as string] ?? r.length_unit} × ${Number(r.width_value)} ${
            LENGTH_WORD[r.width_unit as string] ?? r.width_unit
          }`
        : null,
      reportArea: measured ? convertArea(Number(r.area_value), areaUnit, reportUnit) : null,
      reportAreaUnit: reportUnit,
      sizeDisplay,
      sizeSubNote,
      rate,
      amount,
      gstRatePct: storedRate,
      gstType: r.gst_type,
      gstAmount,
      lineTotal: money2(amount + gstAmount),
      orderValue,
      ourShipping: fig?.ourShippingInr ?? null,
      courierShipping: fig?.courierGrossInr ?? null,
      courierBillSourced: fig?.courierBillSourced ?? false,
      purchasePct: orderValue > 0 ? ((amount + gstAmount) / orderValue) * 100 : null,
    };
  });

  const subtotal = money2(lines.reduce((s, l) => s + l.amount, 0));
  const gstTotal = money2(lines.reduce((s, l) => s + l.gstAmount, 0));
  const roundOff = money2(rows.reduce((s, r) => s + Number(r.round_off_amt ?? 0), 0));
  const grossTotal = money2(subtotal + gstTotal + roundOff);

  const anyAsBilled = lines.some((l) => l.asBilled);
  const anyArea = lines.some((l) => !l.asBilled);
  const sizeColumnLabel = anyAsBilled && anyArea ? "Sq Ft / As billed" : anyAsBilled ? "As billed" : "Sq Ft";

  // Order-level figures count once per PO, not once per purchase line.
  let totalOrderValue = 0;
  let totalOurShipping = 0;
  let totalCourierShipping = 0;
  const counted = new Set<string>();
  for (const l of lines) {
    if (!l.orderId || counted.has(l.orderId)) continue;
    counted.add(l.orderId);
    totalOrderValue += l.orderValue;
    totalOurShipping += l.ourShipping ?? 0;
    totalCourierShipping += l.courierShipping ?? 0;
  }

  // Per-company split of the same invoice.
  const companyTotals = new Map<string, SheetCompanyTotal>();
  for (const l of lines) {
    const key = l.companyId ?? "none";
    const current =
      companyTotals.get(key) ??
      ({
        id: l.companyId,
        name: l.companyId ? companyNameById.get(l.companyId) ?? "—" : "No company linked",
        entries: 0,
        poCount: 0,
        subtotal: 0,
        gst: 0,
        roundOff: 0,
        total: 0,
      } satisfies SheetCompanyTotal);
    current.entries += 1;
    current.subtotal += l.amount;
    current.gst += l.gstAmount;
    current.total += l.lineTotal;
    companyTotals.set(key, current);
  }
  for (const r of rows) {
    const bucket = companyTotals.get(r.company_id ?? "none");
    if (!bucket) continue;
    const rOff = Number(r.round_off_amt ?? 0);
    bucket.roundOff += rOff;
    bucket.total += rOff;
  }
  const poKeysByCompany = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!r.order_id) continue;
    const key = r.company_id ?? "none";
    const set = poKeysByCompany.get(key) ?? new Set<string>();
    set.add(r.order_id);
    poKeysByCompany.set(key, set);
  }
  for (const [key, set] of poKeysByCompany) {
    const bucket = companyTotals.get(key);
    if (bucket) bucket.poCount = set.size;
  }

  return {
    lines,
    subtotal,
    gstTotal,
    roundOff,
    grossTotal,
    isGst: gstTotal > 0,
    sizeColumnLabel,
    totalOrderValue,
    totalOurShipping,
    totalCourierShipping,
    overallPurchasePct: totalOrderValue > 0 ? ((subtotal + gstTotal) / totalOrderValue) * 100 : null,
    countedPOs: counted.size,
    companyTotalsList: Array.from(companyTotals.values()).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** Queries + the shared computation for one purchase_bills row's whole invoice. */
export async function loadPurchaseBillSheetById(supabase: Client, purchaseBillId: string): Promise<{
  rows: SheetRow[];
  computation: SheetComputation;
  party: { id: string; name: string; address: string | null; contact_no: string | null; email: string | null; gst: string | null } | null;
  company: { id: string; name: string; logo_url: string | null } | null;
  profile: { address: string | null; phone: string | null; email: string | null; gstin: string | null } | null;
  title: string;
  invoiceNo: string;
  invoiceDate: string | null;
  multiCompany: boolean;
} | null> {
  const { data: seed } = await supabase.from("purchase_bills").select("*").eq("id", purchaseBillId).maybeSingle();
  if (!seed) return null;

  const invoiceNo = (seed.vendor_invoice_no ?? "").trim();
  const kind = ((seed as { bill_kind?: string | null }).bill_kind ?? "purchase") as string;
  const { data: parties } = await supabase.from("parties").select("id, name");
  const seedName = ((parties ?? []).find((p) => p.id === seed.vendor_party_id)?.name ?? "").trim().toLowerCase();
  const vendorIds = Array.from(
    new Set([
      seed.vendor_party_id,
      ...(seedName ? (parties ?? []).filter((p) => (p.name ?? "").trim().toLowerCase() === seedName).map((p) => p.id) : []),
    ])
  );

  const { data: siblings } = invoiceNo
    ? await supabase
        .from("purchase_bills")
        .select("*")
        .in("vendor_party_id", vendorIds)
        .ilike("vendor_invoice_no", invoiceNo.replace(/[\\%_]/g, (m) => `\\${m}`))
        .order("created_at", { ascending: true })
    : { data: [seed] };

  const rows = ((siblings ?? []) as SheetRow[]).filter(
    (r) =>
      (r as { vendor_invoice_no?: string }).vendor_invoice_no?.trim().toLowerCase() === invoiceNo.toLowerCase() &&
      (((r as { bill_kind?: string | null }).bill_kind ?? "purchase") as string) === kind
  );
  if (!rows.some((r) => r.id === seed.id)) rows.unshift(seed as SheetRow);

  const orderIds = Array.from(new Set(rows.map((r) => r.order_id).filter((v): v is string => !!v)));
  const companyIds = Array.from(new Set(rows.map((r) => r.company_id).filter((v): v is string => !!v)));

  const [{ data: party }, { data: companies }, { data: orders }, { data: profiles }, figures] = await Promise.all([
    supabase.from("parties").select("id, name, address, contact_no, email, gst").eq("id", seed.vendor_party_id).maybeSingle(),
    companyIds.length ? supabase.from("companies").select("id, name, logo_url").in("id", companyIds) : Promise.resolve({ data: [] }),
    orderIds.length ? supabase.from("orders").select("id, ref_no, size_label").in("id", orderIds) : Promise.resolve({ data: [] }),
    companyIds.length
      ? supabase.from("company_profiles").select("company_id, address, phone, email, gstin").in("company_id", companyIds)
      : Promise.resolve({ data: [] }),
    loadOrderShippingFigures(supabase, orderIds),
  ]);

  const companyNameById = new Map((companies ?? []).map((c) => [c.id, c.name] as const));
  const orderRef = new Map((orders ?? []).map((o) => [o.id, o.ref_no] as const));
  const orderSize = new Map((orders ?? []).map((o) => [o.id, o.size_label ?? null] as const));
  const profileById = new Map((profiles ?? []).map((p) => [p.company_id, p] as const));

  const { data: measurement } = seed.company_id
    ? await supabase.from("company_measurement_settings").select("default_report_unit").eq("company_id", seed.company_id).maybeSingle()
    : { data: null };
  const reportUnit = ((measurement?.default_report_unit as AreaUnit) ?? "SQ_FT") as AreaUnit;

  const computation = computePurchaseBillSheet({
    rows,
    figures,
    orderRef,
    orderSize,
    companyNameById,
    reportUnit,
  });

  const headerCompanyId = seed.company_id ?? companyIds[0] ?? null;
  return {
    rows,
    computation,
    party: party ?? null,
    company: headerCompanyId
      ? { id: headerCompanyId, name: companyNameById.get(headerCompanyId) ?? "—", logo_url: (companies ?? []).find((c) => c.id === headerCompanyId)?.logo_url ?? null }
      : null,
    profile: headerCompanyId ? (profileById.get(headerCompanyId) ?? null) : null,
    title: kind === "printing" ? "Printing Bill" : "Purchase Bill",
    invoiceNo: seed.vendor_invoice_no ?? "—",
    invoiceDate: seed.vendor_invoice_date ?? null,
    multiCompany: companyIds.length > 1,
  };
}

/**
 * The statement dialog's path: the bill_pass_register row already knows the
 * purchase_bills row it was posted from, so the same loader (and therefore the
 * same numbers) serves the dialog and the PDF.
 */
export async function loadPurchaseBillSheetForStatement(supabase: Client, data: BillStatementData) {
  if (data.bill.source !== "purchase_bill" || !data.bill.source_id) return null;
  return loadPurchaseBillSheetById(supabase, data.bill.source_id);
}
