import test from "node:test";
import assert from "node:assert/strict";
import { detectSkus, extractSkuRanges, normalizeSku, buildSkuIndex } from "./sku";
import { matchPortal } from "./portals";
import { classifyNoise } from "./noise";
import {
  attributeWithoutOverlap,
  computeTimeBreakdown,
  istDayBounds,
  mergeIntervals,
  splitIntervalsByDay,
  subtractIntervals,
  totalSeconds,
} from "./time";
import { buildWorkBlocks } from "./engine";
import {
  buildOutputIdentityKey,
  countUniqueOutputs,
  protectDuplicateOutputs,
} from "./duplicates";
import { compareTaskToActual } from "./task-actual";
import {
  approveLearningRule,
  applyLearningRules,
  proposeLearningRules,
  rollbackLearningRule,
  type CorrectionInput,
} from "./learning";
import { summarizeWithAiOrRules, validateAiSummary } from "./summary";
import type { ActivitySignal, WorkBlock } from "./types";

const EMP = "emp-1";
const DATE = "2026-12-16";
const IST_DAY = istDayBounds(DATE);

function at(hhmm: string, day = DATE): string {
  return new Date(`${day}T${hhmm}:00+05:30`).toISOString();
}

function signals(overrides: Partial<ActivitySignal>[] = []): ActivitySignal[] {
  return overrides.map((o, i) => ({
    id: `ev-${i + 1}`,
    eventType: "app_active",
    eventAt: o.eventAt ?? at("10:00"),
    ...o,
  }));
}

// ---------------------------------------------------------------------------
// A. SKU detection
// ---------------------------------------------------------------------------
test("detects single and multi-part SKUs and normalizes them", () => {
  const text = "Updated ST-39B, CJ-24, JTR-45, RTH-WH-11A and RT-06 files";
  const skus = detectSkus(text).map((s) => s.normalized);
  for (const expected of ["ST-39B", "CJ-24", "JTR-45", "RTH-WH-11A", "RT-06"]) {
    assert.ok(skus.includes(expected), `missing ${expected}`);
  }
  assert.equal(normalizeSku(" rth wh 11a "), "RTH-WH-11A");
  // Duplicates collapse to one unique SKU.
  assert.equal(detectSkus("ST-39B and st-39b").length, 1);
});

test("master SKU match takes priority over pattern and maps parent/channel SKUs", () => {
  const index = buildSkuIndex([
    { masterSku: "NYK-RUG-0001", parentSku: "PAR-01", channelSkus: ["AMZ-X1", "ETSY-Y2"] },
  ]);
  const skus = detectSkus("ST-39B and AMZ-X1", index);
  const byNorm = new Map(skus.map((s) => [s.normalized, s]));
  assert.equal(byNorm.get("ST-39B")?.source, "pattern");
  assert.equal(byNorm.get("NYK-RUG-0001")?.source, "channel_mapping");
});

// ---------------------------------------------------------------------------
// B. Range detection
// ---------------------------------------------------------------------------
test("expands inclusive SKU ranges with prefix and sequence validation", () => {
  const cj = extractSkuRanges("CJ-01 to CJ-26");
  assert.equal(cj.length, 1);
  assert.equal(cj[0].valid, true);
  assert.equal(cj[0].skus.length, 26);
  assert.equal(cj[0].skus[0], "CJ-01");
  assert.equal(cj[0].skus[25], "CJ-26");

  const jtr = extractSkuRanges("JTR-35 to JTR-47");
  assert.equal(jtr[0].skus.length, 13);
  assert.equal(jtr[0].skus[0], "JTR-35");
  assert.equal(jtr[0].skus[12], "JTR-47");

  const hyphen = extractSkuRanges("CJ-01 - CJ-26");
  assert.equal(hyphen[0].valid, true);
  assert.equal(hyphen[0].skus.length, 26);

  const mismatch = extractSkuRanges("CJ-01 to ST-26");
  assert.equal(mismatch[0].valid, false);

  const reversed = extractSkuRanges("CJ-26 to CJ-01");
  assert.equal(reversed[0].valid, false);

  const detected = detectSkus("Processed CJ-01 to CJ-26");
  assert.equal(detected.length, 26);
});

// ---------------------------------------------------------------------------
// C. Portal recognition
// ---------------------------------------------------------------------------
test("recognizes portals and stores from domain, app and labels", () => {
  assert.equal(matchPortal({ domain: "www.etsy.com" }).portal, "Etsy");
  assert.equal(matchPortal({ domain: "sellercentral.amazon.com" }).portal, "Amazon Seller Central");
  assert.equal(matchPortal({ domain: "ebay.com" }).portal, "eBay");
  assert.equal(matchPortal({ domain: "bluedart.com" }).portal, "BlueDart");
  assert.equal(matchPortal({ domain: "fedex.com" }).portal, "FedEx");
  assert.equal(matchPortal({ domain: "cashfree.com" }).category, "Accounts & Billing");
  assert.equal(matchPortal({ domain: "mail.google.com" }).portal, "Gmail");
  assert.equal(matchPortal({ executableName: "excel.exe" }).portal, "Excel");
  assert.equal(matchPortal({ domain: "etsy.com", label: "Therugara listing" }).store, "Therugara");
});

// ---------------------------------------------------------------------------
// D. Noise filtering
// ---------------------------------------------------------------------------
test("classifies micro-switch, evaluated switch and legitimate activity", () => {
  assert.equal(classifyNoise(60).kind, "noise");
  assert.equal(classifyNoise(150).kind, "evaluate");
  assert.equal(classifyNoise(300).kind, "eligible");
});

test("engine does not create a card for a 1-minute utility switch", () => {
  const result = buildWorkBlocks({
    employeeId: EMP,
    workDate: DATE,
    dayStartMs: IST_DAY.startMs,
    dayEndMs: IST_DAY.endMs,
    signals: signals([
      { eventAt: at("10:00"), endAt: at("10:01"), applicationName: "Snipping Tool", executableName: "SnippingTool.exe", metadata: { duration_seconds: 60 } },
    ]),
  });
  assert.equal(result.blocks.length, 0);
  assert.equal(result.noise.length, 1);
  assert.equal(result.noise[0].kind, "noise");
});

// ---------------------------------------------------------------------------
// E. Time calculation
// ---------------------------------------------------------------------------
test("overlapping application intervals are never double-counted", () => {
  const a = { start: Date.parse(at("10:00")), end: Date.parse(at("10:30")) };
  const b = { start: Date.parse(at("10:20")), end: Date.parse(at("10:45")) };
  assert.equal(totalSeconds([a, b]), 45 * 60);
  assert.equal(mergeIntervals([a, b]).length, 1);
});

test("idle and paused time are excluded from active, unassigned stays separate", () => {
  const start = Date.parse(at("10:00"));
  const breakdown = computeTimeBreakdown({
    active: [{ start, end: start + 30 * 60_000 }],
    idle: [{ start: start + 20 * 60_000, end: start + 25 * 60_000 }],
    paused: [{ start: start + 30 * 60_000, end: start + 40 * 60_000 }],
    elapsedStartMs: start,
    elapsedEndMs: start + 60 * 60_000,
  });
  assert.equal(breakdown.activeSeconds, 25 * 60);
  assert.equal(breakdown.idleSeconds, 5 * 60);
  assert.equal(breakdown.breakSeconds, 10 * 60);
  assert.equal(breakdown.unassignedSeconds, 20 * 60);
});

test("midnight-crossing session splits into two work dates", () => {
  const start = Date.parse("2026-12-16T23:40:00+05:30");
  const end = Date.parse("2026-12-17T00:20:00+05:30");
  const parts = splitIntervalsByDay([{ start, end }], IST_DAY.startMs);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].date, "2026-12-16");
  assert.equal(totalSeconds(parts[0].intervals), 20 * 60);
  assert.equal(parts[1].date, "2026-12-17");
  assert.equal(totalSeconds(parts[1].intervals), 20 * 60);
});

test("overlap attribution gives each minute to exactly one block", () => {
  const start = Date.parse(at("10:00"));
  const attributed = attributeWithoutOverlap([
    { key: "b", intervals: [{ start: start + 20 * 60_000, end: start + 45 * 60_000 }] },
    { key: "a", intervals: [{ start, end: start + 30 * 60_000 }] },
  ]);
  const total = attributed.reduce((sum, g) => sum + totalSeconds(g.intervals), 0);
  assert.equal(total, 45 * 60);
  assert.equal(totalSeconds(attributed.find((g) => g.key === "a")!.intervals), 30 * 60);
  assert.equal(totalSeconds(attributed.find((g) => g.key === "b")!.intervals), 15 * 60);
  assert.equal(totalSeconds(subtractIntervals([{ start, end: start + 30 * 60_000 }], [{ start: start + 10 * 60_000, end: start + 20 * 60_000 }])), 20 * 60);
});

// ---------------------------------------------------------------------------
// F. Unified work block merging
// ---------------------------------------------------------------------------
test("same SKU across browser, folder and spreadsheet merges into one work block", () => {
  const result = buildWorkBlocks({
    employeeId: EMP,
    workDate: DATE,
    dayStartMs: IST_DAY.startMs,
    dayEndMs: IST_DAY.endMs,
    signals: signals([
      { id: "e1", eventAt: at("10:00"), endAt: at("10:30"), domain: "etsy.com", applicationName: "Google Chrome", executableName: "chrome.exe", label: "Therugara ST-39B listing", metadata: { duration_seconds: 1800 } },
      { id: "e2", eventAt: at("10:10"), endAt: at("10:25"), eventType: "file_modified", folderMappingId: "folder-1", folderDisplayName: "Designs", fileName: "ST-39B_Listing.xlsx", applicationName: "Microsoft Excel" },
      { id: "e3", eventAt: at("10:20"), endAt: at("10:35"), domain: "mail.google.com", applicationName: "Google Chrome", executableName: "chrome.exe", metadata: { duration_seconds: 900 } },
      { id: "e4", eventAt: at("10:40"), endAt: at("10:41"), applicationName: "Snipping Tool", executableName: "SnippingTool.exe", metadata: { duration_seconds: 60 } },
    ]),
  });
  const skuBlock = result.blocks.find((b) => b.skus.some((s) => s.rawSku === "ST-39B"));
  assert.ok(skuBlock);
  assert.equal(skuBlock!.portal, "Etsy");
  assert.equal(skuBlock!.store, "Therugara");
  assert.ok(skuBlock!.evidence.some((e) => e.evidenceType === "file"));
  // The Gmail block stays separate (unrelated task).
  const mailBlock = result.blocks.find((b) => b.portal === "Gmail");
  assert.ok(mailBlock);
  // Overlapping minutes between Etsy and Gmail are counted once overall.
  const allBlockSeconds = result.blocks.reduce((sum, b) => sum + b.activeDurationSeconds, 0);
  assert.ok(allBlockSeconds <= 41 * 60, `double counted: ${allBlockSeconds}`);
  // Snipping tool is buffered, not a report card.
  assert.equal(result.blocks.length, 2);
  assert.ok(result.noise.some((n) => n.eventId === "e4"));
});

test("unrelated activities in the same time window remain separate blocks", () => {
  const result = buildWorkBlocks({
    employeeId: EMP,
    workDate: DATE,
    dayStartMs: IST_DAY.startMs,
    dayEndMs: IST_DAY.endMs,
    signals: signals([
      { id: "a", eventAt: at("11:00"), endAt: at("11:10"), domain: "facebook.com", applicationName: "Google Chrome", metadata: { duration_seconds: 600 } },
      { id: "b", eventAt: at("11:10"), endAt: at("11:20"), domain: "fedex.com", applicationName: "Google Chrome", metadata: { duration_seconds: 600 } },
    ]),
  });
  assert.ok(result.blocks.some((b) => b.category === "Social Media"));
  assert.ok(result.blocks.some((b) => b.category === "Tracking & Dispatch"));
});

test("a short switch with the same SKU context merges instead of making a separate card", () => {
  const result = buildWorkBlocks({
    employeeId: EMP,
    workDate: DATE,
    dayStartMs: IST_DAY.startMs,
    dayEndMs: IST_DAY.endMs,
    signals: signals([
      { id: "a", eventAt: at("12:00"), endAt: at("12:30"), domain: "etsy.com", fileName: "ST-39B.xlsx", applicationName: "Google Chrome", metadata: { duration_seconds: 1800 } },
      { id: "b", eventAt: at("12:31"), endAt: at("12:32"), applicationName: "Notepad", executableName: "notepad.exe", fileName: "ST-39B_notes.txt", metadata: { duration_seconds: 60 } },
    ]),
  });
  assert.equal(result.blocks.length, 1);
  assert.ok(result.blocks[0].noiseEventIds.includes("b"));
});

test("engine reports work duration from non-overlapping intervals only", () => {
  const result = buildWorkBlocks({
    employeeId: EMP,
    workDate: DATE,
    dayStartMs: IST_DAY.startMs,
    dayEndMs: IST_DAY.endMs,
    signals: signals([
      { id: "a", eventAt: at("09:00"), endAt: at("09:30"), domain: "etsy.com", applicationName: "Chrome", metadata: { duration_seconds: 1800 } },
      { id: "b", eventAt: at("09:20"), endAt: at("09:45"), applicationName: "Microsoft Excel", executableName: "excel.exe", fileName: "Orders.xlsx", metadata: { duration_seconds: 1500 } },
    ]),
  });
  const total = result.blocks.reduce((s, b) => s + b.activeDurationSeconds, 0);
  assert.equal(total, 45 * 60);
});

// ---------------------------------------------------------------------------
// G. Duplicate output protection
// ---------------------------------------------------------------------------
test("same invoice across applications counts once; unique output count stays accurate", () => {
  const keyA = buildOutputIdentityKey({ employeeId: EMP, workDate: DATE, store: "BlueDart", outputType: "invoice", identifier: "inv-8842" });
  const keyB = buildOutputIdentityKey({ employeeId: EMP, workDate: DATE, store: "BlueDart", outputType: "invoice", identifier: "INV-8842" });
  assert.equal(keyA, keyB);

  const res = protectDuplicateOutputs({
    blocks: [
      { blockKey: "b1", employeeId: EMP, workDate: DATE, store: "BlueDart", startedAt: at("10:00") },
      { blockKey: "b2", employeeId: EMP, workDate: DATE, store: "BlueDart", startedAt: at("11:00") },
    ],
    candidates: [
      { blockKey: "b1", outputType: "invoice", identifier: "INV-8842" },
      { blockKey: "b2", outputType: "invoice", identifier: "inv-8842" },
    ],
  });
  const counts = countUniqueOutputs(res.outputs);
  assert.equal(counts.uniqueOutputCount, 1);
  assert.equal(counts.duplicateEventCount, 1);
  assert.equal(res.outputs.filter((o) => o.verifiedStatus === "duplicate").length, 1);
  assert.ok(res.decisions.some((d) => d.decision === "exact_duplicate"));
});

test("repeated opening through multiple tabs does not inflate unique listing count", () => {
  const res = protectDuplicateOutputs({
    blocks: [{ blockKey: "b1", employeeId: EMP, workDate: DATE, store: "Etsy", startedAt: at("10:00") }],
    candidates: [
      { blockKey: "b1", outputType: "listing", identifier: "LISTING-123" },
      { blockKey: "b1", outputType: "listing", identifier: "listing-123" },
    ],
  });
  assert.equal(countUniqueOutputs(res.outputs).uniqueOutputCount, 1);
});

test("legitimate later updates stay as separate work blocks but do not double count the output", () => {
  const blocks = [
    { blockKey: "b1", employeeId: EMP, workDate: DATE, store: "Etsy", startedAt: at("10:00") },
    { blockKey: "b2", employeeId: EMP, workDate: DATE, store: "Etsy", startedAt: at("15:00") },
  ];
  const res = protectDuplicateOutputs({
    blocks,
    candidates: [
      { blockKey: "b1", outputType: "listing", identifier: "LISTING-123" },
      { blockKey: "b2", outputType: "listing", identifier: "LISTING-123" },
    ],
  });
  // Both blocks remain work activity.
  assert.equal(blocks.length, 2);
  assert.equal(countUniqueOutputs(res.outputs).uniqueOutputCount, 1);
});

// ---------------------------------------------------------------------------
// Task vs actual
// ---------------------------------------------------------------------------
function sampleBlock(over: Partial<WorkBlock> = {}): WorkBlock {
  return {
    blockKey: "blk-1",
    employeeId: EMP,
    workDate: DATE,
    category: "Listing Update",
    portal: "Etsy",
    store: "Therugara",
    action: "Update listing",
    taskId: "task-1",
    startedAt: at("10:00"),
    endedAt: at("11:15"),
    activeDurationSeconds: 4500,
    idleDurationSeconds: 0,
    unassignedSeconds: 0,
    confidenceScore: 0.9,
    reviewStatus: "pending_confirmation",
    sourceType: "assigned_task",
    skus: [
      { masterSku: null, parentSku: null, channelSku: null, rawSku: "ST-39B", actionType: "SEO update", completionStatus: "awaiting_confirmation", detectionSource: "pattern" },
      { masterSku: null, parentSku: null, channelSku: null, rawSku: "TR-04", actionType: "SEO update", completionStatus: "awaiting_confirmation", detectionSource: "pattern" },
    ],
    outputs: [
      { outputType: "listing", outputIdentifier: "LISTING-1", outputIdentityKey: "k1", outputCount: 1, verifiedStatus: "unverified", duplicateOfKey: null },
    ],
    evidence: [],
    noiseEventIds: [],
    generatedSummary: "summary",
    intervals: [],
    ...over,
  };
}

test("opening related applications does not mark an assigned task completed", () => {
  const task = {
    id: "task-1",
    employeeId: EMP,
    title: "Etsy SEO Update",
    category: "Listing Update",
    expectedSkus: ["ST-39B", "TR-04"],
    expectedOutputCount: 2,
    estimatedMinutes: 60,
  };
  const openOnly = compareTaskToActual(task, [sampleBlock()]);
  assert.equal(openOnly.status, "partially_completed");
  // Unconfirmed activity cannot count as completed output.
  assert.equal(openOnly.outputCompletionPct, 0);

  const confirmed = compareTaskToActual(task, [
    sampleBlock({
      reviewStatus: "confirmed",
      outputs: [
        { outputType: "listing", outputIdentifier: "LISTING-1", outputIdentityKey: "k1", outputCount: 1, verifiedStatus: "verified", duplicateOfKey: null },
        { outputType: "listing", outputIdentifier: "LISTING-2", outputIdentityKey: "k2", outputCount: 1, verifiedStatus: "verified", duplicateOfKey: null },
      ],
    }),
  ]);
  assert.equal(confirmed.status, "completed");
  assert.equal(confirmed.outputCompletionPct, 100);
  assert.equal(confirmed.timeVarianceMinutes, 15);
});

test("unplanned work and no matching block are reported honestly", () => {
  const task = {
    id: "task-2",
    employeeId: EMP,
    title: "New listing",
    category: "New Listing",
    expectedSkus: ["RT-01"],
    expectedOutputCount: 1,
    estimatedMinutes: 30,
  };
  const other = sampleBlock({ taskId: null, category: "Social Media", skus: [] });
  const result = compareTaskToActual(task, [other], { allBlocks: [other] });
  assert.equal(result.status, "not_completed");
  assert.equal(result.unplannedWork.length, 1);
  assert.equal(result.matchedBlockKeys.length, 0);
});

// ---------------------------------------------------------------------------
// Employee correction learning
// ---------------------------------------------------------------------------
test("one correction is stored as feedback and does not create a global rule", () => {
  const corrections: CorrectionInput[] = [
    {
      id: "c1",
      employeeId: "emp-1",
      workBlockKey: "blk-1",
      original: { portal: "Etsy", category: "Listing Update", store: null, skus: ["ST-39B"] },
      corrected: { category: "SEO Work", store: "Therugara" },
      confidenceBefore: 0.62,
      createdAt: at("12:00"),
    },
  ];
  assert.equal(proposeLearningRules(corrections).length, 0);
});

test("repeated corrections across employees produce a proposal, approved rule applies, rollback reverses it", () => {
  const base = (id: string, employeeId: string): CorrectionInput => ({
    id,
    employeeId,
    workBlockKey: `blk-${id}`,
    original: { portal: "Etsy", category: "Listing Update", store: null, skus: ["ST-39B"] },
    corrected: { category: "SEO Work", store: "Therugara" },
    confidenceBefore: 0.6,
    createdAt: at("12:00"),
  });
  const proposals = proposeLearningRules([base("1", "e1"), base("2", "e2"), base("3", "e1")]);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].scope, "global");
  assert.equal(proposals[0].correctedCategory, "SEO Work");
  assert.ok(proposals[0].confidenceAfter > 0.6);

  const rule = approveLearningRule(proposals[0], [], "admin-1", "2026-12-16T12:00:00.000Z");
  assert.equal(rule.version, 1);
  assert.equal(rule.status, "approved");
  const applied = applyLearningRules({ employeeId: "e1", portal: "Etsy", detectedCategory: "Listing Update" }, [rule]);
  assert.equal(applied?.category, "SEO Work");
  assert.equal(applied?.store, "Therugara");

  const rolled = rollbackLearningRule(rule, "Wrong rule", "2026-12-16T13:00:00.000Z");
  assert.equal(rolled.status, "rolled_back");
  assert.equal(applyLearningRules({ employeeId: "e1", portal: "Etsy", detectedCategory: "Listing Update" }, [rolled]), null);

  // One employee cannot create a global rule even with many corrections.
  const singleEmployee = proposeLearningRules([base("1", "e1"), base("2", "e1"), base("3", "e1")]);
  assert.equal(singleEmployee.every((p) => p.scope === "employee"), true);
});

// ---------------------------------------------------------------------------
// AI summarization validation
// ---------------------------------------------------------------------------
test("AI summary validation rejects invented SKUs, counts and unconfirmed completion claims", async () => {
  const block = sampleBlock();
  assert.equal(validateAiSummary({ summaries: [{ blockKey: block.blockKey, summary: "Worked on ST-39B and TR-04.", skus: ["ST-39B", "TR-04"] }] }, [block]).ok, true);
  assert.equal(validateAiSummary({ summaries: [{ blockKey: block.blockKey, summary: "Worked on XX-99.", skus: ["XX-99"] }] }, [block]).ok, false);
  assert.equal(validateAiSummary({ summaries: [{ blockKey: block.blockKey, summary: "Completed 9 listings." }] }, [block]).ok, false);
  assert.equal(validateAiSummary({ summaries: [{ blockKey: block.blockKey, summary: "Work completed." }] }, [block]).ok, false);
  assert.equal(validateAiSummary({ summaries: [{ blockKey: "unknown", summary: "x" }] }, [block]).ok, false);

  const fallback = await summarizeWithAiOrRules([block], {
    summarize: async () => ({ summaries: [{ blockKey: block.blockKey, summary: "Completed 99 listings." }] }),
  });
  assert.equal(fallback.source, "rules");
  assert.equal(fallback.rejectedAiReasons.length, 1);

  const good = await summarizeWithAiOrRules([block], {
    summarize: async () => ({ summaries: [{ blockKey: block.blockKey, summary: "Updated Etsy listing for ST-39B and TR-04." }] }),
  });
  assert.equal(good.source, "ai");
});
