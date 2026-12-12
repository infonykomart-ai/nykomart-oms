// 2026-12-12 — "SAME BUYER KE 1/2, 2/2 ORDERS PAR PO NUMBER EK HI BASE
// DIKHE": one buyer batch already shares ONE base PO (orders.ref_no_base) and
// only the package suffix differs ("PO-A1264-1/2"). The screens now show the
// base as the PO number and the suffix as a small badge.
//
// The stored ref_no is NEVER changed: it stays the unique, searchable value
// (UNIQUE(company_id, ref_no)), so old links, exports and searches keep
// working exactly as before. This module only splits it for display.

export type PoNumberParts = {
  /** The shared PO number, e.g. "PO-A1264". */
  base: string;
  /** "1/2" for a package of a batch, null for a single-package order. */
  packageLabel: string | null;
};

/**
 * Split a stored ref_no into its base and package suffix.
 * `baseHint` is orders.ref_no_base when the caller has it — preferred, because
 * it is the number the batch was actually created with.
 */
export function splitPoNumber(refNo: string | null | undefined, baseHint?: string | null): PoNumberParts {
  const value = (refNo ?? "").trim();
  if (!value) return { base: "", packageLabel: null };

  const hint = (baseHint ?? "").trim();
  if (hint && value.startsWith(hint)) {
    const rest = value.slice(hint.length).replace(/^-/, "").trim();
    return { base: hint, packageLabel: rest || null };
  }

  // "PO-A1264-1/2" → base "PO-A1264", label "1/2". Greedy on purpose, so a
  // base that itself contains dashes stays whole.
  const match = /^(.*)-(\d+\s*\/\s*\d+)$/.exec(value);
  if (match) return { base: match[1], packageLabel: match[2].replace(/\s+/g, "") };

  return { base: value, packageLabel: null };
}
