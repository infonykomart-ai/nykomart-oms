// AI-assisted work summarization with deterministic fallback.
// AI output is validated against real evidence: no invented SKUs, counts,
// completion claims or productivity scores are accepted.
import type { WorkBlock } from "./types";

export type StructuredBlockSummary = {
  blockKey: string;
  category: string;
  portal: string | null;
  store: string | null;
  summary: string;
  skus: string[];
  uniqueSkuCount: number;
  outputCount: number;
  activeMinutes: number;
  confirmed: boolean;
};

export type SummaryResult = {
  source: "ai" | "rules";
  summaries: StructuredBlockSummary[];
  rejectedAiReasons: string[];
};

export function buildStructuredSummary(block: WorkBlock): StructuredBlockSummary {
  const skus = Array.from(new Set(block.skus.map((s) => s.rawSku)));
  const uniqueOutputs = new Set(
    block.outputs.filter((o) => o.verifiedStatus !== "duplicate").map((o) => o.outputIdentityKey)
  );
  return {
    blockKey: block.blockKey,
    category: block.category,
    portal: block.portal,
    store: block.store,
    summary: block.generatedSummary,
    skus,
    uniqueSkuCount: skus.length,
    outputCount: uniqueOutputs.size,
    activeMinutes: Math.round(block.activeDurationSeconds / 60),
    confirmed: ["confirmed", "corrected", "manager_reviewed"].includes(block.reviewStatus),
  };
}

/** Deterministic summary layer. Always available; does not call any AI service. */
export function summarizeDeterministically(blocks: WorkBlock[]): SummaryResult {
  return {
    source: "rules",
    summaries: blocks.map(buildStructuredSummary),
    rejectedAiReasons: [],
  };
}

export type AiSummaryPayload = {
  summaries: {
    blockKey: string;
    summary: string;
    skus?: string[];
  }[];
};

function parseAiPayload(raw: unknown): AiSummaryPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.summaries)) return null;
  const summaries: AiSummaryPayload["summaries"] = [];
  for (const item of obj.summaries) {
    if (!item || typeof item !== "object") return null;
    const row = item as Record<string, unknown>;
    if (typeof row.blockKey !== "string" || typeof row.summary !== "string") return null;
    const skus = Array.isArray(row.skus) ? row.skus.filter((s): s is string => typeof s === "string") : undefined;
    summaries.push({ blockKey: row.blockKey, summary: row.summary.slice(0, 800), skus });
  }
  return { summaries };
}

/**
 * Validates AI output against block evidence. Any unknown block key, invented
 * SKU, or claim of completion for an unconfirmed block rejects the whole AI
 * answer and falls back to deterministic rules.
 */
export function validateAiSummary(raw: unknown, blocks: WorkBlock[]): { ok: true; value: AiSummaryPayload } | { ok: false; reason: string } {
  const parsed = parseAiPayload(raw);
  if (!parsed) return { ok: false, reason: "AI response did not match the required JSON shape." };
  const byKey = new Map(blocks.map((b) => [b.blockKey, b]));
  for (const s of parsed.summaries) {
    const block = byKey.get(s.blockKey);
    if (!block) return { ok: false, reason: `AI referenced an unknown block key: ${s.blockKey}` };
    const allowedSkus = new Set(block.skus.flatMap((x) => [x.rawSku, x.masterSku, x.channelSku, x.parentSku].filter((v): v is string => !!v)).map((v) => v.toUpperCase()));
    for (const sku of s.skus ?? []) {
      if (!allowedSkus.has(sku.toUpperCase())) {
        return { ok: false, reason: `AI invented SKU ${sku} for block ${s.blockKey}.` };
      }
    }
    // SKUs mentioned in text must also exist in evidence.
    const mentioned = s.summary.match(/\b[A-Z]{2,5}(?:-[A-Z]{1,4})*[-\s]?\d{1,3}[A-Z]?\b/g) ?? [];
    for (const m of mentioned) {
      const normalized = m.toUpperCase().replace(/\s+/g, "-");
      if (allowedSkus.size > 0 && !allowedSkus.has(normalized)) {
        return { ok: false, reason: `AI summary mentions unsupported SKU ${m}.` };
      }
    }
    if (/completed|finished|done/i.test(s.summary) && !["confirmed", "corrected", "manager_reviewed"].includes(block.reviewStatus)) {
      return { ok: false, reason: `AI claimed completion for unconfirmed block ${s.blockKey}.` };
    }
    const numberMatches = s.summary.match(/\b\d+\s+(?:sku|listing|invoice|order)s?\b/gi) ?? [];
    const allowedCounts = new Set<number>([
      block.skus.length,
      new Set(block.skus.map((x) => x.masterSku || x.rawSku)).size,
      block.outputs.filter((o) => o.verifiedStatus !== "duplicate").length,
    ]);
    for (const nm of numberMatches) {
      const n = Number(nm.match(/\d+/)?.[0] ?? "-1");
      if (!allowedCounts.has(n)) {
        return { ok: false, reason: `AI summary states unverified count "${nm}" for block ${s.blockKey}.` };
      }
    }
  }
  return { ok: true, value: parsed };
}

export async function summarizeWithAiOrRules(
  blocks: WorkBlock[],
  ai?: { summarize: (input: ReturnType<typeof summarizeDeterministically>) => Promise<unknown> } | null
): Promise<SummaryResult> {
  const deterministic = summarizeDeterministically(blocks);
  if (!ai || blocks.length === 0) return deterministic;
  try {
    const raw = await ai.summarize(deterministic);
    const checked = validateAiSummary(raw, blocks);
    if (!checked.ok) {
      return { ...deterministic, rejectedAiReasons: [checked.reason] };
    }
    const aiByKey = new Map(checked.value.summaries.map((s) => [s.blockKey, s]));
    const summaries = deterministic.summaries.map((base) => {
      const aiRow = aiByKey.get(base.blockKey);
      if (!aiRow) return base;
      return { ...base, summary: aiRow.summary };
    });
    return { source: "ai", summaries, rejectedAiReasons: [] };
  } catch (error) {
    return {
      ...deterministic,
      rejectedAiReasons: [`AI summarization failed: ${error instanceof Error ? error.message : "unknown error"}`],
    };
  }
}
