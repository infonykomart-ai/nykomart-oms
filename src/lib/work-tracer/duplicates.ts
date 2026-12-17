// Duplicate Output Protection Engine.
// Repeated activity is not automatically a duplicate completed output, and a
// duplicate does not remove the work activity. It only stops the same
// deliverable from inflating the unique output count. Every decision is
// explainable and carries its identity key.
import type { WorkBlock, WorkBlockOutput } from "./types";

export type OutputIdentityInput = {
  employeeId: string;
  workDate: string;
  store: string | null;
  outputType: string;
  identifier: string;
};

export function normalizeOutputIdentifier(identifier: string): string {
  return identifier.trim().toUpperCase().replace(/\s+/g, "").replace(/^[#:]+|[#:]+$/g, "");
}

export function buildOutputIdentityKey(input: OutputIdentityInput): string {
  return [
    input.employeeId,
    input.workDate,
    (input.store ?? "no-store").toLowerCase().replace(/\s+/g, "-"),
    input.outputType.toLowerCase().replace(/\s+/g, "-"),
    normalizeOutputIdentifier(input.identifier),
  ].join("|");
}

export type ExtractedOutput = {
  outputType: "listing" | "invoice" | "tracking" | "order" | "po" | "document";
  identifier: string;
};

const OUTPUT_PATTERNS: { type: ExtractedOutput["outputType"]; re: RegExp }[] = [
  { type: "tracking", re: /\b(?:AWB|TRACKING|TRACKING\s*NO|TRACKING\s*ID)[-\s#:]*([A-Z0-9]{6,24})\b/gi },
  { type: "invoice", re: /\b(?:INV|INVOICE|INVOICE\s*NO)[-\s#:]*([A-Z0-9][A-Z0-9/_-]{2,29})\b/gi },
  { type: "listing", re: /\b(?:LISTING|LISTING\s*ID|ITEM\s*ID)[-\s#:]*([A-Z0-9][A-Z0-9_-]{2,29})\b/gi },
  { type: "order", re: /\b(?:ORD|ORDER|ORDER\s*ID)[-\s#:]*([A-Z0-9][A-Z0-9_-]{2,29})\b/gi },
  { type: "po", re: /\bPO[-\s#:]*([A-Z0-9][A-Z0-9_-]{2,29})\b/gi },
];

/** Extracts only explicit business identifiers present in permitted metadata. */
export function extractOutputsFromText(text: string): ExtractedOutput[] {
  if (!text) return [];
  const found = new Map<string, ExtractedOutput>();
  for (const { type, re } of OUTPUT_PATTERNS) {
    const regex = new RegExp(re.source, re.flags);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const raw = match[1] ?? "";
      const id = normalizeOutputIdentifier(raw);
      if (!id || /^\d{1,2}$/.test(id)) continue;
      const key = `${type}|${id}`;
      if (!found.has(key)) found.set(key, { outputType: type, identifier: id });
    }
  }
  return Array.from(found.values());
}

export type DuplicateDecision = {
  outputIdentityKey: string;
  decision: "unique" | "exact_duplicate" | "probable_duplicate" | "later_work";
  explanation: string;
};

export type DedupeResult = {
  outputs: WorkBlockOutput[];
  decisions: DuplicateDecision[];
};

/**
 * Deduplicates outputs inside a set of candidate blocks for one employee/day.
 * - Same identity key seen again -> exact duplicate (not counted twice).
 * - Same type + store + identifier with different formatting is normalized by
 *   the identity key, so it is also an exact duplicate.
 * - A separate work block without a shared hard identifier stays legitimate
 *   later work; it is never silently merged.
 */
export function protectDuplicateOutputs(params: {
  blocks: Pick<WorkBlock, "blockKey" | "employeeId" | "workDate" | "store" | "startedAt">[];
  candidates: { blockKey: string; outputType: string; identifier: string; outputCount?: number }[];
}): DedupeResult {
  const firstSeen = new Map<string, string>();
  const outputs: WorkBlockOutput[] = [];
  const decisions: DuplicateDecision[] = [];
  const blockInfo = new Map(params.blocks.map((b) => [b.blockKey, b]));

  for (const cand of params.candidates) {
    const block = blockInfo.get(cand.blockKey);
    const key = buildOutputIdentityKey({
      employeeId: block?.employeeId ?? "",
      workDate: block?.workDate ?? "",
      store: block?.store ?? null,
      outputType: cand.outputType,
      identifier: cand.identifier,
    });
    const count = Math.max(1, Math.round(cand.outputCount ?? 1));
    const owner = firstSeen.get(key);
    if (owner && owner !== cand.blockKey) {
      outputs.push({
        outputType: cand.outputType,
        outputIdentifier: cand.identifier,
        outputIdentityKey: key,
        outputCount: 0,
        verifiedStatus: "duplicate",
        duplicateOfKey: key,
      });
      decisions.push({
        outputIdentityKey: key,
        decision: "exact_duplicate",
        explanation: `Same ${cand.outputType} "${cand.identifier}" already counted in block ${owner}; activity stays, unique output count does not increase.`,
      });
      continue;
    }
    if (owner === cand.blockKey) {
      // Repeated opening/identification inside the same block: one unique output.
      decisions.push({
        outputIdentityKey: key,
        decision: "exact_duplicate",
        explanation: `Repeated ${cand.outputType} "${cand.identifier}" in the same block; counted once.`,
      });
      continue;
    }
    firstSeen.set(key, cand.blockKey);
    outputs.push({
      outputType: cand.outputType,
      outputIdentifier: cand.identifier,
      outputIdentityKey: key,
      outputCount: count,
      verifiedStatus: "unverified",
      duplicateOfKey: null,
    });
    decisions.push({
      outputIdentityKey: key,
      decision: "unique",
      explanation: `First observation of ${cand.outputType} "${cand.identifier}" on ${block?.workDate ?? "unknown date"}.`,
    });
  }
  return { outputs, decisions };
}

/** Distinct completed/verified outputs. Unverified candidates are not completed. */
export function countUniqueOutputs(outputs: Pick<WorkBlockOutput, "outputIdentityKey" | "verifiedStatus" | "outputCount">[]) {
  const uniqueUnverified = new Set<string>();
  const uniqueVerified = new Set<string>();
  let totalActivityCount = 0;
  let duplicateCount = 0;
  for (const o of outputs) {
    totalActivityCount += Math.max(0, o.outputCount ?? 0);
    if (o.verifiedStatus === "duplicate") {
      duplicateCount += 1;
      continue;
    }
    uniqueUnverified.add(o.outputIdentityKey);
    if (o.verifiedStatus === "verified") uniqueVerified.add(o.outputIdentityKey);
  }
  return {
    uniqueOutputCount: uniqueUnverified.size,
    verifiedCompletionCount: uniqueVerified.size,
    totalActivityCount,
    duplicateEventCount: duplicateCount,
  };
}
