// 2026-12-11 — pure rules for the Meta Ads tabs (inside Store Ad Spend).
// Kept free of Supabase/React imports so the numbers and status transitions
// can be unit-tested and so the form, the actions and the report can never
// disagree: the same functions compute the money here.
//
// Money rule (also enforced by the SQL checks in
// db/2026-12-11a-meta-ads-manual.sql): an entry stores the amount in its own
// currency, the rate used, the INR amount, the tax amount and the total. Tax is
// never part of amount_inr, so a report that sums total_expense_inr can never
// count tax twice.

export type SpendStatus =
  | "DRAFT"
  | "SUBMITTED"
  | "UNDER_REVIEW"
  | "VERIFIED"
  | "APPROVED"
  | "REJECTED"
  | "CORRECTION_REQUIRED";

export type EntryAction = "submit" | "review" | "verify" | "approve" | "reject" | "correction";

export const STATUS_LABEL: Record<SpendStatus, string> = {
  DRAFT: "Draft",
  SUBMITTED: "Submitted",
  UNDER_REVIEW: "Under review",
  VERIFIED: "Verified",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  CORRECTION_REQUIRED: "Correction required",
};

export function statusTone(status: SpendStatus): string {
  switch (status) {
    case "APPROVED":
      return "bg-emerald-50 text-emerald-700 border-emerald-200";
    case "VERIFIED":
      return "bg-sky-50 text-sky-700 border-sky-200";
    case "SUBMITTED":
      return "bg-amber-50 text-amber-800 border-amber-200";
    case "UNDER_REVIEW":
      return "bg-indigo-50 text-indigo-700 border-indigo-200";
    case "REJECTED":
      return "bg-rose-50 text-rose-700 border-rose-200";
    case "CORRECTION_REQUIRED":
      return "bg-orange-50 text-orange-800 border-orange-200";
    default:
      return "bg-slate-50 text-slate-600 border-slate-200";
  }
}

/** Status after an action — undefined means "not allowed" from this status. */
export function nextStatus(current: SpendStatus, action: EntryAction): SpendStatus | undefined {
  switch (action) {
    case "submit":
      return current === "DRAFT" || current === "REJECTED" || current === "CORRECTION_REQUIRED"
        ? "SUBMITTED"
        : undefined;
    case "review":
      return current === "SUBMITTED" ? "UNDER_REVIEW" : undefined;
    case "verify":
      return current === "SUBMITTED" || current === "UNDER_REVIEW" ? "VERIFIED" : undefined;
    case "approve":
      return current === "VERIFIED" ? "APPROVED" : undefined;
    case "reject":
      return current === "SUBMITTED" || current === "UNDER_REVIEW" || current === "VERIFIED"
        ? "REJECTED"
        : undefined;
    case "correction":
      return current === "SUBMITTED" || current === "UNDER_REVIEW" || current === "VERIFIED"
        ? "CORRECTION_REQUIRED"
        : undefined;
    default:
      return undefined;
  }
}

/** An approved row is frozen — only an admin unlock (not built yet) may reopen it. */
export function isLocked(status: SpendStatus): boolean {
  return status === "APPROVED";
}

/**
 * 2026-12-12 — official Meta totals count APPROVED entries only. Every
 * other live status (draft, submitted, under review, verified, correction
 * required) is pending spend: shown separately, never in the official
 * total. REJECTED spend is neither — it is out of every total.
 */
export function isPendingStatus(status: SpendStatus): boolean {
  return status !== "APPROVED" && status !== "REJECTED";
}

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export type Amounts = { amountInr: number; taxAmountInr: number; totalExpenseInr: number };

/**
 * amount in the entry's currency × rate = INR; tax% applies to the INR amount.
 * Returns zeroed amounts (never NaN) for a missing/invalid input.
 */
export function computeAmounts(amount: number, exchangeRate: number, taxRatePct: number | null): Amounts {
  const safeAmount = Number.isFinite(amount) && amount > 0 ? amount : 0;
  const safeRate = Number.isFinite(exchangeRate) && exchangeRate > 0 ? exchangeRate : 0;
  const amountInr = round2(safeAmount * safeRate);
  const safeTax = taxRatePct != null && Number.isFinite(taxRatePct) && taxRatePct > 0 ? taxRatePct : 0;
  const taxAmountInr = round2((amountInr * safeTax) / 100);
  return { amountInr, taxAmountInr, totalExpenseInr: round2(amountInr + taxAmountInr) };
}

export type TotalsInput = {
  totalExpenseInr: number;
  amountInr: number;
  taxAmountInr: number;
  impressions: number | null;
  clicks: number | null;
  linkClicks: number | null;
  reach: number | null;
  metaPurchases: number | null;
  metaPurchaseValue: number | null;
  status: SpendStatus;
  /** 2026-12-12 — the entry's own-currency amount and rate, so a row whose
   *  INR was never stored can be flagged instead of silently totalling ₹0.
   *  Optional: older callers that only pass stored INR keep working. */
  currency?: string | null;
  amountSpent?: number | null;
  exchangeRate?: number | null;
};

/** 2026-12-12 — Meta spend kept apart because no INR amount is stored for it
 *  (for example an EUR entry saved without a rate). It stays OUT of every INR
 *  total and is shown separately with its own currency code, never mixed. */
export type UnconvertedMetaSpend = { currency: string; amount: number };

/**
 * A row is "unconverted" when it carries a real spend amount in its own
 * currency but no INR amount reached the totals: amountInr/totalExpenseInr
 * are both zero, or the stored rate is missing/invalid. The normal save path
 * never writes this (rate > 0 is required and INR is recomputed there), so
 * this only catches legacy or externally-written rows — exactly the rows
 * that previously vanished behind a quiet ₹0. A row with amountSpent 0 (or
 * missing) is never unconverted, and a row whose INR was stored (any
 * currency, at its entered rate) counts normally and is not flagged.
 */
export function isUnconvertedTotalsInput(r: TotalsInput): boolean {
  const amount = r.amountSpent == null ? 0 : Number(r.amountSpent);
  if (!Number.isFinite(amount) || amount <= 0) return false;
  if (r.amountInr > 0 || r.totalExpenseInr > 0) return false;
  return true;
}

/** One "EUR 35.00" line per currency, amounts rounded to paise/cents. */
export function formatUnconvertedSpend(list: UnconvertedMetaSpend[]): string {
  return list.map((u) => `${u.currency} ${u.amount.toFixed(2)}`).join(" · ");
}

export type SpendTotals = {
  spendInr: number;
  taxInr: number;
  totalInr: number;
  impressions: number;
  reach: number;
  clicks: number;
  linkClicks: number;
  metaPurchases: number;
  metaPurchaseValue: number;
  ctr: number | null;
  cpc: number | null;
  cpm: number | null;
  /** null when no revenue figure exists — never a fake 0%. */
  roas: number | null;
  cpa: number | null;
  /** 2026-12-12 — spend with no stored INR, kept apart from the INR totals
   *  above (own currency code, never mixed). Empty when every row converted. */
  unconverted: UnconvertedMetaSpend[];
};

export function summarize(rows: TotalsInput[]): SpendTotals {
  const t: SpendTotals = {
    spendInr: 0,
    taxInr: 0,
    totalInr: 0,
    impressions: 0,
    reach: 0,
    clicks: 0,
    linkClicks: 0,
    metaPurchases: 0,
    metaPurchaseValue: 0,
    ctr: null,
    cpc: null,
    cpm: null,
    roas: null,
    cpa: null,
    unconverted: [],
  };
  for (const r of rows) {
    t.spendInr += r.amountInr;
    t.taxInr += r.taxAmountInr;
    t.totalInr += r.totalExpenseInr;
    // 2026-12-12 — a row with spend but no stored INR adds ₹0 above; keep
    // its own-currency amount here so the screens can warn with the real
    // figure instead of hiding it. Same currency merges into one line.
    if (isUnconvertedTotalsInput(r)) {
      const code = (r.currency ?? "").trim().toUpperCase() || "USD";
      const line = t.unconverted.find((u) => u.currency === code);
      if (line) line.amount = round2(line.amount + Number(r.amountSpent ?? 0));
      else t.unconverted.push({ currency: code, amount: round2(Number(r.amountSpent ?? 0)) });
    }
    t.impressions += r.impressions ?? 0;
    t.reach += r.reach ?? 0;
    t.clicks += r.clicks ?? 0;
    t.linkClicks += r.linkClicks ?? 0;
    t.metaPurchases += r.metaPurchases ?? 0;
    t.metaPurchaseValue += r.metaPurchaseValue ?? 0;
  }
  t.spendInr = round2(t.spendInr);
  t.taxInr = round2(t.taxInr);
  t.totalInr = round2(t.totalInr);
  t.ctr = t.impressions > 0 ? round2((t.clicks / t.impressions) * 100) : null;
  t.cpc = t.clicks > 0 ? round2(t.spendInr / t.clicks) : null;
  t.cpm = t.impressions > 0 ? round2((t.spendInr / t.impressions) * 1000) : null;
  // Meta's own purchase value is in the campaign currency (usually USD). It is
  // only shown as a Meta figure, never mixed with OMS INR revenue.
  t.roas = null;
  t.cpa = t.metaPurchases > 0 ? round2(t.spendInr / t.metaPurchases) : null;
  return t;
}

/** Official total: APPROVED entries only (see isPendingStatus). */
export function summarizeApproved(rows: TotalsInput[]): SpendTotals {
  return summarize(rows.filter((r) => r.status === "APPROVED"));
}

/** Pending total: live but not yet approved rows, shown apart from the official total. */
export function summarizePending(rows: TotalsInput[]): SpendTotals {
  return summarize(rows.filter((r) => isPendingStatus(r.status)));
}

export function fmtInr(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtNum(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return n.toLocaleString("en-IN");
}

export function fmtCompact(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 1_000_000) return `${round2(n / 1_000_000)}M`;
  if (Math.abs(n) >= 1_000) return `${round2(n / 1_000)}K`;
  return String(n);
}
