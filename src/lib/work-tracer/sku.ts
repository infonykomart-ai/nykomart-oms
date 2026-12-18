// SKU Intelligence Engine.
// Detection order: exact OMS master match -> parent/channel mapping -> range
// expansion -> configurable pattern. Never invents a SKU that no evidence or
// master list supports.
import type { WorkBlockSku } from "./types";

/** Matches CJ-24, ST-39B, RTH-WH-11A, BNJT-05, RG-98, TAB-03. */
export const SKU_PATTERN = /(?<![A-Z0-9])[A-Z]{2,5}(?:-[A-Z]{1,4})*[-\s]?\d{1,3}[A-Z]?(?![A-Z0-9])/g;

export function normalizeSku(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "-").replace(/-+/g, "-");
}

export type SkuMasterEntry = {
  masterSku: string;
  parentSku?: string | null;
  channelSkus?: string[];
  storeSku?: string | null;
};

export type SkuIndex = {
  byMaster: Map<string, SkuMasterEntry>;
  byAlias: Map<string, SkuMasterEntry>;
};

export function buildSkuIndex(entries: SkuMasterEntry[]): SkuIndex {
  const byMaster = new Map<string, SkuMasterEntry>();
  const byAlias = new Map<string, SkuMasterEntry>();
  for (const entry of entries) {
    const master = normalizeSku(entry.masterSku);
    if (!master) continue;
    byMaster.set(master, entry);
    byAlias.set(master, entry);
    if (entry.parentSku) byAlias.set(normalizeSku(entry.parentSku), entry);
    if (entry.storeSku) byAlias.set(normalizeSku(entry.storeSku), entry);
    for (const alias of entry.channelSkus ?? []) {
      const n = normalizeSku(alias);
      if (n) byAlias.set(n, entry);
    }
  }
  return { byMaster, byAlias };
}

export type SkuRange = {
  prefix: string;
  start: number;
  end: number;
  suffix: string;
  skus: string[];
  valid: boolean;
  error?: string;
};

const RANGE_SEPARATOR = "(?:\\s*(?:to|through|–|—|\\.\\.)\\s*|\\s*-\\s*(?=(?:[A-Z]{2,5}(?:-[A-Z]{1,4})*[-\\s]?)?\\d))";

// Common English words that are not SKU prefixes. Blocks false products such
// as "and 1 photo" -> AND-1 or "Photo 1" -> PHOTO-1 while keeping real
// hyphenated and uppercase-prefix SKUs.
const NON_SKU_PREFIXES = new Set([
  "AND", "FOR", "THE", "WITH", "FROM", "PER", "VIA", "ETC", "ARE", "WAS", "HAS", "NOT", "BUT", "ALL",
  "NEW", "OLD", "PHOTO", "PHOTOS", "IMAGE", "IMAGES", "VIDEO", "VIDEOS", "PAGE", "PAGES", "POST", "POSTS",
  "ITEM", "ITEMS", "SIZE", "QTY", "TOTAL", "ORDER", "ORDERS", "DAY", "DAYS", "WEEK", "MONTH", "YEAR",
  "MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN",
  "LISTING", "LISTINGS", "UPDATE", "SOCIAL", "MEDIA", "MAIL", "TRACKING", "INVOICE", "INVOICES", "BILL", "BILLS",
  "DESIGN", "SKU", "SKUS", "PRODUCT", "PRODUCTS", "DONE", "SENT", "MADE", "ADD", "ADDED",
]);

/**
 * A generic pattern hit is strong evidence only when its prefix looks like a
 * code: not a common English word, and either hyphenated or fully uppercase
 * for space/no-separator forms (so "and 1" and "photo1" are rejected, while
 * "CJ-24", "cj-24", "CJ 24" and "CJ24" pass).
 */
// Month names are dates when written in normal case ("Oct-12"); an all-caps
// form such as "OCT-01 to OCT-14" is a real product SKU range (Alibaba).
const MONTH_PREFIXES = new Set(["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]);

function isStrongSkuPrefix(rawPrefix: string): boolean {
  const letters = rawPrefix.replace(/[-\s]+$/, "");
  if (!letters) return false;
  const firstWord = letters.split(/[-\s]/)[0];
  const firstPart = firstWord.toUpperCase();
  if (NON_SKU_PREFIXES.has(firstPart)) return false;
  if (MONTH_PREFIXES.has(firstPart) && firstWord !== firstPart) return false;
  const hasHyphen = rawPrefix.includes("-");
  if (!hasHyphen && letters !== letters.toUpperCase()) return false;
  return true;
}

/**
 * Detects inclusive ranges such as "CJ-01 to CJ-26" (26 SKUs) and
 * "JTR-35 to JTR-47" (13 SKUs). Prefix must match, end >= start, and the
 * range is capped so malformed input cannot explode memory.
 */
export function extractSkuRanges(text: string): SkuRange[] {
  if (!text) return [];
  const out: SkuRange[] = [];
  const re = new RegExp(
    `\\b([A-Z]{2,5}(?:-[A-Z]{1,4})*[-\\s]?)(\\d{1,3})([A-Z]?)\\s*${RANGE_SEPARATOR}([A-Z]{2,5}(?:-[A-Z]{1,4})*[-\\s]?)?(\\d{1,3})([A-Z]?)\\b`,
    "gi"
  );
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (!isStrongSkuPrefix(match[1])) continue;
    if (match[4] && !isStrongSkuPrefix(match[4])) continue;
    const prefixRaw = match[1].toUpperCase();
    const prefix = prefixRaw.replace(/[-\s]$/, "").replace(/\s+/g, "-");
    const start = Number(match[2]);
    const suffix = (match[3] ?? "").toUpperCase();
    const endPrefixRaw = (match[4] ?? prefixRaw).toUpperCase();
    const endPrefix = endPrefixRaw.replace(/[-\s]$/, "").replace(/\s+/g, "-");
    const end = Number(match[5]);
    const endSuffix = (match[6] ?? suffix).toUpperCase();
    const width = Math.max(match[2].length, match[5].length);
    const pad = prefixRaw.endsWith("-") || prefixRaw.endsWith(" ") || prefix.length > 0;

    if (prefix !== endPrefix) {
      out.push({ prefix, start, end, suffix, skus: [], valid: false, error: "Range prefix mismatch." });
      continue;
    }
    if (end < start) {
      out.push({ prefix, start, end, suffix, skus: [], valid: false, error: "Range end is before start." });
      continue;
    }
    const count = end - start + 1;
    if (count > 500) {
      out.push({ prefix, start, end, suffix, skus: [], valid: false, error: "Range is too large (max 500)." });
      continue;
    }
    // Mixed suffix range (for example "RG-01 to RG-08B"): the end item keeps
    // its own suffix and earlier items use the start suffix.
    const skus: string[] = [];
    for (let n = start; n <= end; n++) {
      const digits = String(n).padStart(width, "0");
      const itemSuffix = n === end ? endSuffix : suffix;
      skus.push(`${prefix}${pad ? "-" : ""}${digits}${itemSuffix}`);
    }
    out.push({ prefix, start, end, suffix, skus, valid: true });
  }
  return out;
}

export type DetectedSku = {
  raw: string;
  normalized: string;
  source: "master_exact" | "parent_mapping" | "channel_mapping" | "pattern";
};

// Words that show a bare number is a quantity, not a SKU continuation
// (for example "CJ-24, 2 photos").
const CONTINUATION_UNIT_RE =
  /^(?:photo|photos|image|images|video|videos|listing|listings|product|products|sku|skus|item|items|piece|pieces|pcs|pc|set|sets|order|orders|bill|bills|post|posts|page|pages|hour|hours|min|mins|minute|minutes|day|days|keyword|keywords|tracking|ads|campaign|campaigns)\b/i;

/**
 * Expands SKU continuation lists where later items omit the prefix:
 *   "STH-16, 17, 18, 19, 20" -> STH-16..STH-20
 *   "MR-78, 93, 41, CR-15, 58, 69-A" -> MR-78, MR-93, MR-41, CR-15, CR-58, CR-69-A
 * Leading zeros follow the anchor SKU width.
 */
export function extractContinuationSkus(text: string): DetectedSku[] {
  if (!text) return [];
  const out: DetectedSku[] = [];
  const re = new RegExp(
    `(?<![A-Z0-9])([A-Z]{2,5}(?:-[A-Z]{1,4})*[-\\s]?)(\\d{1,3})([A-Z]?)(?![A-Z0-9])((?:\\s*,\\s*\\d{1,3}(?:-[A-Za-z]{1,12}|[A-Za-z]{1,2})?(?![A-Za-z0-9-]))+)`,
    "gi"
  );
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (!isStrongSkuPrefix(match[1])) continue;
    const prefix = match[1].toUpperCase().replace(/[-\s]$/, "").replace(/\s+/g, "-");
    if (!prefix) continue;
    const width = match[2].length;
    const push = (raw: string) => out.push({ raw, normalized: normalizeSku(raw), source: "pattern" });
    push(`${prefix}-${match[2]}${(match[3] ?? "").toUpperCase()}`);
    const chain = match[4];
    const chainStart = match.index + match[0].length - chain.length;
    const tokenRe = /,\s*(\d{1,3})(-[A-Za-z]{1,12}|[A-Za-z]{1,2})?/g;
    let token: RegExpExecArray | null;
    while ((token = tokenRe.exec(chain)) !== null) {
      const suffix = (token[2] ?? "").toUpperCase();
      // A bare number followed by a unit word is a quantity, not a SKU.
      if (!suffix) {
        const rest = text.slice(chainStart + token.index + token[0].length);
        const nextWord = /^\s*([A-Za-z]+)/.exec(rest);
        if (nextWord && CONTINUATION_UNIT_RE.test(nextWord[1])) break;
      }
      const digits = token[1].padStart(width, "0");
      push(`${prefix}-${digits}${suffix}`);
    }
  }
  return out;
}

/**
 * Extracts unique SKUs from free text / file names. Ranges are expanded
 * inclusively. A range only states which SKUs were touched; it never proves
 * every SKU was completed.
 */
export function detectSkus(text: string, index?: SkuIndex): DetectedSku[] {
  if (!text) return [];
  const found = new Map<string, DetectedSku>();
  const add = (raw: string, source: DetectedSku["source"]) => {
    const normalized = normalizeSku(raw);
    if (!normalized) return;
    const existing = found.get(normalized);
    if (!existing || sourceRank(source) < sourceRank(existing.source)) {
      found.set(normalized, { raw, normalized, source });
    }
  };

  // 1. Exact master/alias lookup first (whole token match).
  const tokens = text.match(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g) ?? [];
  for (const token of tokens) {
    const normalized = normalizeSku(token);
    if (!normalized || !/\d/.test(normalized)) continue;
    if (index?.byMaster.has(normalized)) {
      add(token, "master_exact");
    } else if (index?.byAlias.has(normalized)) {
      const entry = index.byAlias.get(normalized)!;
      const master = normalizeSku(entry.masterSku);
      const source: DetectedSku["source"] = normalizeSku(entry.parentSku ?? "") === normalized
        ? "parent_mapping"
        : "channel_mapping";
      const existing = found.get(master);
      if (!existing) {
        found.set(master, { raw: token, normalized: master, source });
      }
    }
  }

  // 2. Ranges.
  const ranges = extractSkuRanges(text);
  for (const range of ranges) {
    if (!range.valid) continue;
    for (const sku of range.skus) add(sku, "pattern");
  }

  // 2b. Continuation lists: "STH-16, 17, 18, 19, 20" or
  // "MR-78, 93, 41, ..., CR-15, 58, 69-A". A bare number after a comma
  // inherits the prefix of the previous SKU.
  for (const sku of extractContinuationSkus(text)) add(sku.raw, "pattern");
  // Remove the raw range endpoints that the generic pattern would also match,
  // because the expansion above already includes them (dedupe by Map key).

  // 3. Configurable generic pattern.
  const re = new RegExp(SKU_PATTERN.source, "gi");
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const raw = match[0];
    if (!/\d/.test(raw)) continue;
    const prefixMatch = /^([A-Za-z]+(?:-[A-Za-z]+)*[-\s]?)/.exec(raw);
    if (!prefixMatch || !isStrongSkuPrefix(prefixMatch[1])) continue;
    const normalized = normalizeSku(raw);
    if (!found.has(normalized)) add(raw, "pattern");
  }

  return Array.from(found.values()).sort((a, b) => a.normalized.localeCompare(b.normalized));
}

function sourceRank(source: DetectedSku["source"]): number {
  switch (source) {
    case "master_exact":
      return 0;
    case "parent_mapping":
      return 1;
    case "channel_mapping":
      return 2;
    default:
      return 3;
  }
}

/** Map detections into work_block_skus rows. */
export function toWorkBlockSkus(
  detections: DetectedSku[],
  actionType: string,
  index?: SkuIndex,
  completionStatus: WorkBlockSku["completionStatus"] = "awaiting_confirmation"
): WorkBlockSku[] {
  return detections.map((d) => {
    const entry = index?.byMaster.get(d.normalized) ?? index?.byAlias.get(d.normalized);
    return {
      masterSku: entry ? normalizeSku(entry.masterSku) : null,
      parentSku: entry?.parentSku ? normalizeSku(entry.parentSku) : null,
      channelSku: entry ? d.normalized : null,
      rawSku: d.normalized,
      actionType,
      completionStatus: entry ? completionStatus : "awaiting_confirmation",
      detectionSource: d.source,
    };
  });
}

export function uniqueSkuCount(skus: { rawSku?: string; masterSku?: string | null; channelSku?: string | null }[]): number {
  return new Set(skus.map((s) => s.masterSku || s.rawSku || s.channelSku || "").filter(Boolean)).size;
}
