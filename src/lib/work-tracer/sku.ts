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
    if (suffix !== endSuffix) {
      out.push({ prefix, start, end, suffix, skus: [], valid: false, error: "Range suffix mismatch." });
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
    const skus: string[] = [];
    for (let n = start; n <= end; n++) {
      const digits = String(n).padStart(width, "0");
      skus.push(`${prefix}${pad ? "-" : ""}${digits}${suffix}`);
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
  // Remove the raw range endpoints that the generic pattern would also match,
  // because the expansion above already includes them (dedupe by Map key).

  // 3. Configurable generic pattern.
  const re = new RegExp(SKU_PATTERN.source, "gi");
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const raw = match[0];
    if (!/\d/.test(raw)) continue;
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
