// Unified Work Block Engine.
// Converts fragmented metadata signals into meaningful, human-readable work
// blocks. Time comes from the interval timeline, not from adding application
// durations. Noise is buffered, never silently destroyed.
import {
  DEFAULT_PORTAL_MAPPINGS,
  DEFAULT_APP_MAPPINGS,
  matchPortal,
  type AppMapping,
} from "./portals";
import { detectSkus, toWorkBlockSkus, type SkuIndex } from "./sku";
import {
  attributeWithoutOverlap,
  clipIntervals,
  computeTimeBreakdown,
  intersectIntervals,
  istDayBounds,
  mergeIntervals,
  subtractIntervals,
  totalSeconds,
} from "./time";
import { classifyNoise, DEFAULT_NOISE_CONFIG, isUtilityApplication } from "./noise";
import { extractOutputsFromText, protectDuplicateOutputs, type DuplicateDecision } from "./duplicates";
import type {
  ActivitySignal,
  NoiseConfig,
  NoiseDecision,
  PortalMapping,
  WorkBlock,
  WorkBlockBuildResult,
  WorkBlockEvidence,
  WorkBlockSku,
  WorkCategory,
} from "./types";

type SignalClass = {
  signal: ActivitySignal;
  portal: ReturnType<typeof matchPortal>;
  skus: ReturnType<typeof detectSkus>;
  text: string;
  interval: { start: number; end: number } | null;
  seconds: number;
  noiseKind: "noise" | "evaluate" | "eligible";
  noiseReason: string;
  contextKey: string;
  outputs: ReturnType<typeof extractOutputsFromText>;
};

function signalInterval(signal: ActivitySignal): { start: number; end: number } | null {
  const start = new Date(signal.eventAt).getTime();
  if (!Number.isFinite(start)) return null;
  if (signal.endAt) {
    const end = new Date(signal.endAt).getTime();
    if (Number.isFinite(end) && end > start) return { start, end: Math.min(end, start + 86_400_000) };
  }
  const dur = signal.metadata?.duration_seconds;
  if (typeof dur === "number" && Number.isFinite(dur) && dur > 0) {
    return { start, end: start + Math.min(86_400_000, Math.round(dur) * 1000) };
  }
  if (signal.eventType === "app_active") {
    // App was active but no measured duration arrived: do not invent time.
    return null;
  }
  return null;
}

function isEvidenceOnly(eventType: ActivitySignal["eventType"]): boolean {
  return (
    eventType === "idle_start" ||
    eventType === "idle_end" ||
    eventType === "tracking_paused" ||
    eventType === "tracking_resumed"
  );
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const mins = Math.round(s / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

export type BuildWorkBlocksInput = {
  employeeId: string;
  workDate: string;
  signals: ActivitySignal[];
  /** Authoritative non-overlapping active intervals when the collector provides them. */
  activeIntervals?: { start: number; end: number }[];
  idleIntervals?: { start: number; end: number }[];
  pausedIntervals?: { start: number; end: number }[];
  mappings?: PortalMapping[];
  appMappings?: AppMapping[];
  skuIndex?: SkuIndex;
  noiseConfig?: NoiseConfig;
  contextWindowMinutes?: number;
  /** Network/local timezone boundary used for elapsed calculation. Default IST. */
  dayStartMs?: number;
  dayEndMs?: number;
};

const CATEGORY_ACTIONS: Record<WorkCategory, string> = {
  "New Listing": "Create listing",
  "Listing Update": "Update listing",
  "SEO Work": "SEO update",
  "Ads Management": "Manage ads",
  "Social Media": "Social media work",
  "Tracking & Dispatch": "Tracking and dispatch",
  "Accounts & Billing": "Billing and accounts",
  "Photo / Video / Design": "Design work",
  "Mail & Inbox": "Mail and documentation",
  "Order Management": "Order management",
  "Returns & Refunds": "Returns and refunds",
  "B2B Listing & Quotation": "B2B listing and quotation",
  Research: "Research",
  "Tech & Web": "Tech and web support",
  Meeting: "Meeting",
  "Internal Management": "Internal management",
  "Other Work": "Other work",
};

export function buildWorkBlocks(input: BuildWorkBlocksInput): WorkBlockBuildResult {
  const bounds = input.dayStartMs != null && input.dayEndMs != null
    ? { startMs: input.dayStartMs, endMs: input.dayEndMs }
    : istDayBounds(input.workDate);
  const noiseConfig = input.noiseConfig ?? DEFAULT_NOISE_CONFIG;
  const mappings = input.mappings ?? DEFAULT_PORTAL_MAPPINGS;
  const appMappings = input.appMappings ?? DEFAULT_APP_MAPPINGS;
  const contextWindowMs = Math.max(1, input.contextWindowMinutes ?? 40) * 60_000;

  const classes: SignalClass[] = [];
  for (const signal of input.signals) {
    if (isEvidenceOnly(signal.eventType)) continue;
    const portal = matchPortal(signal, mappings, appMappings);
    const text = [signal.fileName, signal.label, signal.folderDisplayName, signal.metadata?.sku]
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .join(" ");
    const skus = detectSkus(text, input.skuIndex);
    const interval = signalInterval(signal);
    const seconds = interval ? Math.max(0, Math.round((interval.end - interval.start) / 1000)) : 0;
    let noiseKind: SignalClass["noiseKind"] = "eligible";
    let noiseReason = "Has direct task evidence.";
    if (signal.eventType === "app_active") {
      const hasContext = skus.length > 0 || !!signal.taskId;
      const decision = classifyNoise(seconds, noiseConfig);
      if (!hasContext && (decision.kind === "noise" || (decision.kind === "evaluate" && (portal.matchedBy === "none" || isUtilityApplication(signal.applicationName) || isUtilityApplication(signal.executableName))))) {
        noiseKind = decision.kind;
        noiseReason = decision.reason;
      } else if (!hasContext && decision.kind === "evaluate") {
        noiseKind = "evaluate";
        noiseReason = `${decision.reason} Context portal ${portal.portal}.`;
      } else if (hasContext && decision.kind === "noise") {
        // Short switch that carries SKU/task context: buffer it and merge only
        // into a same-context block, never as its own card.
        noiseKind = "noise";
        noiseReason = `${decision.reason} Task/SKU context present; buffered for same-context merge.`;
      } else {
        noiseKind = decision.kind;
        noiseReason = hasContext ? "Short switch carries task/SKU evidence." : decision.reason;
      }
    }
    const contextKey = signal.taskId
      ? `task:${signal.taskId}`
      : skus.length > 0
        ? `sku:${skus[0].normalized}`
        : portal.matchedBy !== "none"
          ? `portal:${portal.category}:${portal.portal}:${portal.store ?? ""}`
          : signal.folderMappingId
            ? `folder:${signal.folderMappingId}`
            : `other:${signal.executableName || signal.applicationName || "unknown"}`;
    const outputs = extractOutputsFromText([signal.fileName, signal.label].filter(Boolean).join(" "));
    classes.push({ signal, portal, skus, text, interval, seconds, noiseKind, noiseReason, contextKey, outputs });
  }

  // No time-proximity SKU linking: a website/app signal joins a product only
  // when its own permitted metadata (label/file name/task) carries that SKU.

  // Base active timeline: authoritative intervals if present, otherwise the
  // union of measured app intervals.
  const measured = classes
    .filter((c) => c.signal.eventType === "app_active" && c.interval)
    .map((c) => c.interval as { start: number; end: number });
  const activeSource = input.activeIntervals && input.activeIntervals.length > 0
    ? input.activeIntervals
    : measured;
  const timeline = computeTimeBreakdown({
    active: activeSource,
    idle: input.idleIntervals,
    paused: input.pausedIntervals,
    elapsedStartMs: bounds.startMs,
    elapsedEndMs: bounds.endMs,
  });

  const noiseDecisions: NoiseDecision[] = [];
  const bufferedNoise: SignalClass[] = [];
  const eligible: SignalClass[] = [];

  for (const c of classes) {
    if (c.noiseKind === "noise") {
      // Buffer; attach only when later matched to a same-context block.
      noiseDecisions.push({
        eventId: c.signal.id,
        kind: "noise",
        seconds: c.seconds,
        mergedIntoBlockKey: null,
        reason: c.noiseReason,
      });
      bufferedNoise.push(c);
    } else {
      eligible.push(c);
    }
  }

  // Group eligible signals into task-context buckets in time order.
  type Bucket = { key: string; signals: SignalClass[]; lastEnd: number; startedAt: number };
  const buckets: Bucket[] = [];
  const sorted = [...eligible].sort((a, b) => new Date(a.signal.eventAt).getTime() - new Date(b.signal.eventAt).getTime());
  for (const c of sorted) {
    const at = new Date(c.signal.eventAt).getTime();
    const contextBase = c.contextKey;
    let bucket = buckets.find((b) => {
      if (b.key !== contextBase) return false;
      // Same SKU/task merges across any reasonable gap in the day; portal-only
      // context requires proximity.
      if (contextBase.startsWith("sku:") || contextBase.startsWith("task:")) return true;
      return at - b.lastEnd <= contextWindowMs;
    });
    if (!bucket) {
      bucket = { key: contextBase, signals: [], lastEnd: at, startedAt: at };
      buckets.push(bucket);
    }
    bucket.signals.push(c);
    bucket.lastEnd = Math.max(bucket.lastEnd, c.interval?.end ?? at);
  }

  // Attach buffered noise only when a block has the same context within the
  // context window; otherwise keep it as buffered utility (no report card).
  for (const n of bufferedNoise) {
    const at = new Date(n.signal.eventAt).getTime();
    const match = buckets.find((b) => {
      if (b.key !== n.contextKey) return false;
      if (b.key.startsWith("sku:") || b.key.startsWith("task:")) return true;
      return Math.abs(at - b.startedAt) <= contextWindowMs || Math.abs(at - b.lastEnd) <= contextWindowMs;
    });
    if (match) {
      match.signals.push(n);
      match.lastEnd = Math.max(match.lastEnd, n.interval?.end ?? at);
      const decision = noiseDecisions.find((d) => d.eventId === n.signal.id);
      if (decision) {
        decision.mergedIntoBlockKey = match.key;
        decision.reason = `${n.noiseReason} Merged into same-context block.`;
      }
    }
  }

  // Build raw blocks. Stable key: semantic context plus occurrence index when a
  // non-SKU context appears in separate time windows.
  type RawBlock = {
    blockKey: string;
    contextKey: string;
    signals: SignalClass[];
    categories: Map<WorkCategory, number>;
    portals: Map<string, number>;
    stores: Map<string, number>;
    taskId: string | null;
    folderMappingId: string | null;
  };
  const rawBlocks: RawBlock[] = [];
  const seenKeys = new Map<string, number>();
  for (const b of buckets) {
    const occ = (seenKeys.get(b.key) ?? 0) + 1;
    seenKeys.set(b.key, occ);
    const categories = new Map<WorkCategory, number>();
    const portals = new Map<string, number>();
    const stores = new Map<string, number>();
    let taskId: string | null = null;
    let folderMappingId: string | null = null;
    for (const c of b.signals) {
      categories.set(c.portal.category, (categories.get(c.portal.category) ?? 0) + 1);
      if (c.portal.portal) portals.set(c.portal.portal, (portals.get(c.portal.portal) ?? 0) + 1);
      if (c.portal.store) stores.set(c.portal.store, (stores.get(c.portal.store) ?? 0) + 1);
      if (c.signal.taskId) taskId = c.signal.taskId;
      if (c.signal.folderMappingId) folderMappingId = c.signal.folderMappingId;
    }
    rawBlocks.push({
      blockKey: `${input.employeeId}:${input.workDate}:${b.key}:${occ}`,
      contextKey: b.key,
      signals: b.signals,
      categories,
      portals,
      stores,
      taskId,
      folderMappingId,
    });
  }

  const activeUnion = mergeIntervals(
    clipIntervals(activeSource.map((i) => ({ start: i.start, end: i.end })), bounds.startMs, bounds.endMs)
  );
  const activeFullDay =
    activeUnion.length === 0
      ? []
      : input.activeIntervals && input.activeIntervals.length > 0
        ? activeUnion
        : activeUnion;

  // Intervals per block, clipped to the day and (when available) the active timeline.
  const perBlockIntervals = rawBlocks.map((b) => {
    const intervals = mergeIntervals(
      b.signals
        .map((c) => c.interval)
        .filter((i): i is { start: number; end: number } => !!i)
        .map((i) => ({ start: Math.max(i.start, bounds.startMs), end: Math.min(i.end, bounds.endMs) }))
        .filter((i) => i.end > i.start)
    );
    const clipped = input.activeIntervals && input.activeIntervals.length > 0
      ? intersectIntervals(intervals, activeFullDay)
      : intervals;
    return { key: b.blockKey, intervals: clipped };
  });
  const attributed = attributeWithoutOverlap(perBlockIntervals);
  const attributedByKey = new Map(attributed.map((a) => [a.key, a.intervals]));

  const blockStubs = rawBlocks.map((b) => {
    const intervals = attributedByKey.get(b.blockKey) ?? [];
    const start = intervals.length ? intervals[0].start : Math.min(...b.signals.map((c) => new Date(c.signal.eventAt).getTime()));
    const end = intervals.length ? intervals[intervals.length - 1].end : Math.max(...b.signals.map((c) => new Date(c.signal.eventAt).getTime()));
    // Prefer a real portal/application category over the generic "Other Work"
    // from a folder-only file event in the same merged product block.
    const matchedCategories = new Map<WorkCategory, number>();
    for (const c of b.signals) {
      if (c.portal.matchedBy === "none") continue;
      matchedCategories.set(c.portal.category, (matchedCategories.get(c.portal.category) ?? 0) + 1);
    }
    const category = topEntry(matchedCategories) ?? topEntry(b.categories) ?? "Other Work";
    const portal = topEntry(b.portals);
    const store = topEntry(b.stores);
    return { block: b, intervals, start, end, category, portal, store };
  });

  // Outputs + duplicate protection across all blocks.
  const outputCandidates: { blockKey: string; outputType: string; identifier: string; outputCount?: number }[] = [];
  for (const s of blockStubs) {
    const seen = new Set<string>();
    for (const c of s.block.signals) {
      for (const o of c.outputs) {
        const k = `${o.outputType}|${o.identifier}`;
        if (seen.has(k)) continue;
        seen.add(k);
        outputCandidates.push({ blockKey: s.block.blockKey, outputType: o.outputType, identifier: o.identifier });
      }
    }
  }
  const dedupe = protectDuplicateOutputs({
    blocks: blockStubs.map((s) => ({
      blockKey: s.block.blockKey,
      employeeId: input.employeeId,
      workDate: input.workDate,
      store: s.store,
      startedAt: new Date(s.start).toISOString(),
    })),
    candidates: outputCandidates,
  });
  const outputsByBlock = new Map<string, typeof dedupe.outputs>();
  for (const [idx, cand] of outputCandidates.entries()) {
    void idx;
    const block = blockStubs.find((s) => s.block.blockKey === cand.blockKey);
    // identify outputs for this block through the dedupe output list by key
    void block;
  }
  for (const s of blockStubs) {
    const list = dedupe.outputs.filter((o) => {
      const cand = outputCandidates.find((c) => c.blockKey === s.block.blockKey && c.outputType === o.outputType && c.identifier === o.outputIdentifier);
      return !!cand;
    });
    outputsByBlock.set(s.block.blockKey, list);
  }

  const blocks: WorkBlock[] = [];
  for (const s of blockStubs) {
    const skuMap = new Map<string, WorkBlockSku>();
    const evidence: WorkBlockEvidence[] = [];
    const portals = new Set<string>();
    let matchedPortalCount = 0;
    let masterSkuHits = 0;
    for (const c of s.block.signals) {
      const relevance = c.portal.matchedBy !== "none" ? 0.8 : 0.2;
      if (c.portal.matchedBy !== "none") matchedPortalCount++;
      if (c.portal.portal) portals.add(c.portal.portal);
      evidence.push({
        sourceEventId: c.signal.id,
        evidenceType: c.signal.fileName ? "file" : "event",
        evidenceReference: c.signal.fileName || c.signal.label || c.portal.portal || c.signal.eventType,
        confidenceScore: relevance,
      });
      if (c.signal.folderDisplayName) {
        evidence.push({
          sourceEventId: `folder:${c.signal.folderMappingId ?? c.signal.folderDisplayName}`,
          evidenceType: "file",
          evidenceReference: `Folder: ${c.signal.folderDisplayName}`,
          confidenceScore: 0.6,
        });
      }
      for (const sku of toWorkBlockSkus(c.skus, s.category, input.skuIndex, "awaiting_confirmation")) {
        if (!skuMap.has(sku.rawSku)) skuMap.set(sku.rawSku, sku);
        if (sku.masterSku) masterSkuHits++;
      }
    }
    // Separate block-level semantic evidence lines for portal + task.
    if (s.portal) {
      evidence.push({
        sourceEventId: `portal:${s.portal}`,
        evidenceType: "portal",
        evidenceReference: `${s.portal}${s.store ? ` — ${s.store}` : ""}`,
        confidenceScore: 0.7,
      });
    }
    if (s.block.taskId) {
      evidence.push({
        sourceEventId: `task:${s.block.taskId}`,
        evidenceType: "task",
        evidenceReference: s.block.taskId,
        confidenceScore: 0.9,
      });
    }
    const activeSeconds = Math.round(totalSeconds(s.intervals));
    if (activeSeconds > 0) {
      evidence.push({
        sourceEventId: `interval:${s.block.blockKey}`,
        evidenceType: "interval",
        evidenceReference: `${s.intervals.length} non-overlapping interval(s)`,
        confidenceScore: 0.8,
      });
    }
    const skus = Array.from(skuMap.values());
    let confidence = 0;
    if (matchedPortalCount > 0) confidence += 0.25;
    if (skus.length > 0) confidence += masterSkuHits > 0 ? 0.3 : 0.2;
    if (s.block.taskId) confidence += 0.2;
    if (activeSeconds >= 180) confidence += 0.15;
    if (evidence.length >= 3) confidence += 0.1;
    confidence = Math.min(1, Math.round(confidence * 100) / 100);

    const reviewStatus = confidence >= 0.5 ? "pending_confirmation" : "unassigned";
    const appNames = Array.from(
      new Set(
        s.block.signals
          .map((c) => c.signal.applicationName || c.portal.portal)
          .filter((n): n is string => !!n)
      )
    );
    const uniqueSkus = new Set(skus.map((x) => x.masterSku || x.rawSku)).size;
    const outputList = outputsByBlock.get(s.block.blockKey) ?? [];
    const action = CATEGORY_ACTIONS[s.category];
    const summaryParts = [
      s.portal ? `${s.portal} — ${s.category}${s.store ? ` (${s.store})` : ""}` : s.category,
      skus.length ? `SKUs: ${Array.from(new Set(skus.map((x) => x.rawSku))).slice(0, 8).join(", ")}${skus.length > 8 ? ` +${skus.length - 8} more` : ""} (${uniqueSkus} unique)` : "No SKU identified",
      appNames.length ? `Sources: ${appNames.slice(0, 4).join(" + ")}` : "Sources: metadata event",
      `Active time: ${formatDuration(activeSeconds)}`,
      outputList.length ? `Output references: ${outputList.filter((o) => o.verifiedStatus !== "duplicate").length} unique, awaiting confirmation` : "Outputs: pending employee confirmation",
    ];
    const generatedSummary = summaryParts.join(". ") + ".";

    blocks.push({
      blockKey: s.block.blockKey,
      employeeId: input.employeeId,
      workDate: input.workDate,
      category: s.category,
      portal: s.portal,
      store: s.store,
      action,
      taskId: s.block.taskId,
      startedAt: new Date(s.start).toISOString(),
      endedAt: new Date(s.end).toISOString(),
      activeDurationSeconds: activeSeconds,
      idleDurationSeconds: 0,
      unassignedSeconds: 0,
      confidenceScore: confidence,
      reviewStatus,
      sourceType: s.block.taskId ? "assigned_task" : "auto_detected",
      skus,
      outputs: outputList,
      evidence,
      noiseEventIds: s.block.signals
        .filter((c) => c.noiseKind !== "eligible")
        .map((c) => c.signal.id),
      generatedSummary,
      intervals: s.intervals,
    });
  }

  // Any measured activity not attributed to a block stays unassigned time.
  const blockTime = mergeIntervals(blocks.flatMap((b) => b.intervals));
  const unattributed = subtractIntervals(activeUnion, blockTime);
  const unassignedSeconds = Math.round(totalSeconds(unattributed));
  if (blocks.length) {
    blocks[0].unassignedSeconds = unassignedSeconds;
  }

  blocks.sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime() || a.blockKey.localeCompare(b.blockKey));

  const duplicateDecisions: DuplicateDecision[] = dedupe.decisions;
  return {
    blocks,
    noise: noiseDecisions,
    timeline: {
      activeSeconds: timeline.activeSeconds,
      idleSeconds: timeline.idleSeconds,
      breakSeconds: timeline.breakSeconds,
      elapsedSeconds: timeline.elapsedSeconds,
      unassignedSeconds,
    },
    duplicateDecisions,
  };
}

function topEntry<T extends string>(map: Map<T, number>): T | null {
  let best: T | null = null;
  let bestCount = -1;
  for (const [key, count] of map) {
    if (count > bestCount || (count === bestCount && best !== null && key.localeCompare(best) < 0)) {
      best = key;
      bestCount = count;
    }
  }
  return best;
}
