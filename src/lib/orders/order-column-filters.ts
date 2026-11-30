// 2026-11-28 — "ye filter kaam nahi karte puri trh se": the Orders page's
// per-column "Filter…" boxes used to run ONLY in the browser, over the newest
// 300 rows the page had already loaded. An older order (or any order outside
// that window) therefore matched nothing even though it plainly exists — the
// user could only find it by page-level search.
//
// This module turns those column filters into a PostgREST logic expression so
// the MATCH happens in the database. The page still applies the same filters
// locally for instant feedback, and both use the same "contains, ignore case"
// rule.
//
// 2026-11-30 — "date columns aur Qty ke filter bhi database-side karo": those
// boxes were still browser-only, so they missed anything outside the newest
// 300 rows. They are now applied to the query too, but NOT with `ilike`:
// PostgREST refuses a cast on a filter column (`order_date::text.ilike.…`
// fails to parse the logic tree, which blanks the whole list). Instead:
//   - a date typed as YYYY / YYYY-MM / YYYY-MM-DD becomes a half-open range
//     (`gte` the first day, `lt` the day after the last), which is exactly the
//     prefix match the browser filter performs on the ISO string;
//   - Qty becomes an exact `eq` — an integer has no substring semantics;
//   - a date typed in any other shape ("11-28", "28/11") stays local-only,
//     as before, since it cannot be expressed as a range;
//   - columns computed from other tables (Purchase Bill, Delivered, Tracking,
//     Freight, Marketplace Fee, Late Order) have no single `orders` column
//     behind them and stay local to the loaded rows.
import { sanitizeSearchTerm } from "@/lib/orders/find-order";

export type NamedRow = { id: string; name: string };
export type ColumnFilter = { key: string; value: string };

export type OrderFilterContext = {
  stores: NamedRow[];
  itemCategories: NamedRow[];
  parties: NamedRow[];
};

/** Parse the repeatable `?f=<column>=<value>` params of the Orders page. */
export function parseColumnFilters(raw: string | string[] | undefined): ColumnFilter[] {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out: ColumnFilter[] = [];
  for (const entry of list) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const value = entry.slice(eq + 1).trim();
    if (value) out.push({ key: entry.slice(0, eq), value });
  }
  return out;
}

// Exactly the fields the page-level search box covers (kept in step with
// orders/page.tsx, which used to hold this list inline).
const SEARCH_COLUMNS = [
  "ref_no",
  "buyer_name_address",
  "contact_no",
  "marketplace_order_no",
  "sku_label",
  "email_id",
  "remark",
  "vat_number",
  "eori_number",
  "ioss_number",
  "destination_country",
  "buyer_city",
  "advance_tracking",
  "final_tracking",
];

// Column-filter key -> the one `orders` column that backs it.
const TEXT_COLUMNS: Record<string, string> = {
  remark: "remark",
  poNo: "ref_no",
  orderNo: "marketplace_order_no",
  sku: "sku_label",
  sizes: "size_label",
  buyer: "buyer_name_address",
  contact: "contact_no",
  email: "email_id",
  addressType: "address_type",
};

function idsByName(rows: NamedRow[], value: string): string[] {
  const needle = value.toLowerCase();
  return rows.filter((r) => (r.name ?? "").toLowerCase().includes(needle)).map((r) => r.id);
}

// Column-filter key -> the `orders` date / timestamptz column behind it. Those
// columns cannot be `ilike`d in a PostgREST filter (see the note at the top),
// so they are matched as a prefix range instead.
const DATE_COLUMNS: Record<string, string> = {
  orderDate: "order_date",
  poDate: "po_date",
  deliveryDate: "delivery_date",
  dispatchDate: "dispatch_date",
  estimatedDispatchDate: "estimated_dispatch_date",
  entered: "entry_timestamp",
};

const NUMERIC_COLUMNS: Record<string, string> = {
  qty: "qty",
};

const DATE_PREFIX = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;

function isoDate(year: number, month: number, day: number): string {
  // Date.UTC rolls month 13 / day 32 over correctly, so no special-casing.
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
}

/**
 * The half-open [gte, lt) window a typed date prefix covers, or null when the
 * value is not a YYYY / YYYY-MM / YYYY-MM-DD prefix (the browser filter keeps
 * handling those, so nothing is silently dropped from the result).
 */
export function datePrefixBounds(value: string): { gte: string; lt: string } | null {
  const match = DATE_PREFIX.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = match[2] ? Number(match[2]) : null;
  const day = match[3] ? Number(match[3]) : null;
  if (month !== null && (month < 1 || month > 12)) return null;
  if (month !== null && day !== null) {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day < 1 || day > lastDay) return null;
    return { gte: isoDate(year, month, day), lt: isoDate(year, month, day + 1) };
  }
  if (month !== null) return { gte: isoDate(year, month, 1), lt: isoDate(year, month + 1, 1) };
  return { gte: isoDate(year, 1, 1), lt: isoDate(year + 1, 1, 1) };
}

/** A typed quantity as the integer to compare against, or null if it is not one. */
export function numericFilterValue(value: string): string | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return String(Number(trimmed));
}

/**
 * Builds the single `or=`/`and=` expression the Orders query passes to
 * `.or()`. Returns `matchesNothing` when a filter names a store/item/vendor
 * that does not exist — that must yield no rows, and PostgREST cannot express
 * an empty `in.()`.
 */
export function buildOrderFilterExpression(
  q: string,
  filters: ColumnFilter[],
  ctx: OrderFilterContext
): { expression: string | null; matchesNothing: boolean } {
  const pieces: string[] = [];
  let matchesNothing = false;

  const safeQ = sanitizeSearchTerm(q);
  if (safeQ) {
    pieces.push(`or(${SEARCH_COLUMNS.map((c) => `${c}.ilike.%${safeQ}%`).join(",")})`);
  }

  for (const { key, value } of filters) {
    const safe = sanitizeSearchTerm(value);
    if (!safe) continue;

    const textColumn = TEXT_COLUMNS[key];
    if (textColumn) {
      pieces.push(`${textColumn}.ilike.%${safe}%`);
      continue;
    }

    const dateColumn = DATE_COLUMNS[key];
    if (dateColumn) {
      const bounds = datePrefixBounds(safe);
      if (!bounds) continue;
      pieces.push(`${dateColumn}.gte.${bounds.gte}`, `${dateColumn}.lt.${bounds.lt}`);
      continue;
    }

    const numericColumn = NUMERIC_COLUMNS[key];
    if (numericColumn) {
      const quantity = numericFilterValue(safe);
      if (quantity === null) continue;
      pieces.push(`${numericColumn}.eq.${quantity}`);
      continue;
    }

    if (key === "store" || key === "item" || key === "vendor") {
      const rows = key === "store" ? ctx.stores : key === "item" ? ctx.itemCategories : ctx.parties;
      const column = key === "store" ? "store_id" : key === "item" ? "item_category_id" : "vendor_party_id";
      const ids = idsByName(rows, safe);
      if (!ids.length) {
        matchesNothing = true;
        continue;
      }
      pieces.push(`${column}.in.(${ids.join(",")})`);
      continue;
    }

    if (key === "vatTax") {
      pieces.push(
        `or(${["tax_id", "vat_number", "ioss_number", "eori_number"].map((c) => `${c}.ilike.%${safe}%`).join(",")})`
      );
    }
  }

  if (!pieces.length) return { expression: null, matchesNothing };
  return {
    expression: pieces.length === 1 ? pieces[0] : `and(${pieces.join(",")})`,
    matchesNothing,
  };
}
