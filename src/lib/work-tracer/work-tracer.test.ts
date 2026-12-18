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
import {
  buildAdminWorkDoneSummary,
  buildWorkReport,
  classifyWorkType,
  extractWorkCount,
} from "./work-report";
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

test("pattern detection ignores English words before numbers", () => {
  const social = detectSkus(
    "Today, I uploaded 2 photos each on Instagram and Pinterest, and 1 photo each on Twitter, Tumblr and Facebook."
  );
  assert.deepEqual(social, []);
  assert.deepEqual(detectSkus("Photo 1 created for order 2").map((s) => s.normalized), []);
  assert.deepEqual(detectSkus("and 1 photo, AND 1 extra").map((s) => s.normalized), []);
  // Real code prefixes still pass in hyphen, space or compact form.
  const real = detectSkus("CJ 24, cj-25 and CJ24").map((s) => s.normalized).sort();
  assert.deepEqual(real, ["CJ-24", "CJ-25", "CJ24"]);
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
// Product-wise Work Done Report (folder + website + OMS fields)
test("work type and quantity come from OMS fields without inventing numbers", () => {
  assert.equal(classifyWorkType("New Listing", "new listing on etsy total - 3"), "new_listing");
  assert.equal(classifyWorkType("Update Listing New", "price update in 6 listing"), "price_update");
  assert.equal(classifyWorkType("Other Work Language Update", "CR-18, MR-12"), "language_update");
  assert.equal(classifyWorkType("Social Media", "Post - 5 pin 5"), "social_post");
  assert.equal(classifyWorkType("Tracking Update & Check", "Tracking checks & 7 Fake Tracking"), "tracking_check");
  assert.equal(classifyWorkType("Shipment Dispatch Process (Invoicing, Booking, Data Manage)", "invoice making"), "shipment_invoice");
  assert.equal(classifyWorkType("Photo Edit", "2 room scene"), "photo_edit");
  assert.equal(classifyWorkType("Other", "make a logo for decor house"), "design_logo");

  assert.deepEqual(extractWorkCount({ qtyDone: "5", description: "anything" }), { count: 5, basis: "qty_done" });
  assert.deepEqual(extractWorkCount({ description: "listing update on etsy total - 10" }), { count: 10, basis: "explicit_text" });
  assert.deepEqual(extractWorkCount({ description: "new listing - RG-96, RG-97", skuCount: 2 }), { count: 2, basis: "sku_list" });
  // No number and no SKU -> unknown, not 1.
  assert.deepEqual(extractWorkCount({ description: "tracking check and update" }), { count: null, basis: "unknown" });
});

test("folder, website and OMS work for the same SKU merge into one product report entry", () => {
  const block = sampleBlock({
    blockKey: "blk-cj24",
    category: "Listing Update",
    portal: "Etsy",
    store: "Thedecorhouseindia",
    activeDurationSeconds: 1800,
    skus: [
      { masterSku: null, parentSku: null, channelSku: null, rawSku: "CJ-24", actionType: "Listing Update", completionStatus: "awaiting_confirmation", detectionSource: "pattern" },
    ],
    outputs: [],
    evidence: [
      { sourceEventId: "f1", evidenceType: "file", evidenceReference: "CJ-24-main.jpg", confidenceScore: 0.8 },
      { sourceEventId: "folder:1", evidenceType: "file", evidenceReference: "Folder: Product CJ-24", confidenceScore: 0.6 },
    ],
    generatedSummary: "Etsy — Listing Update. SKUs: CJ-24.",
  });
  const report = buildWorkReport({
    date: DATE,
    blocks: [block],
    logs: [
      {
        id: "log-1",
        category: "Update Listing New",
        description: "listing update CJ-24 title and price",
        qty_done: "1",
        remark_sku: "CJ-24",
        work_status: "Completed",
        time_spent_seconds: 1200,
        submitted_at: at("12:00"),
      },
      {
        id: "log-tracker",
        category: "Other Work",
        description: "[Work Tracker] Website work — etsy.com",
        qty_done: null,
        remark_sku: null,
        work_status: "Completed",
        time_spent_seconds: 600,
        submitted_at: null,
      },
      {
        id: "log-2",
        category: "New Listing",
        description: "Today I listed products on TradeIndia: CJ-01 to CJ-03",
        qty_done: null,
        remark_sku: null,
        work_status: "Completed",
        time_spent_seconds: 1800,
        submitted_at: at("13:00"),
      },
      {
        id: "log-3",
        category: "Tracking Update & Check",
        description: "Tracking check and update",
        qty_done: null,
        remark_sku: null,
        work_status: "Completed",
        time_spent_seconds: 900,
        submitted_at: at("14:00"),
      },
    ],
    tasks: [
      { id: "task-cj", description: "Update CJ-24 listing photos", category: "Listing Update", website: "Etsy", status: "In Progress", completed_at: null },
    ],
  });

  const product = report.entries.find((e) => e.kind === "product" && e.skus.includes("CJ-24"));
  assert.ok(product);
  assert.deepEqual(product!.sources.portals, ["Etsy"]);
  assert.deepEqual(product!.sources.folders, ["Product CJ-24"]);
  assert.ok(product!.sources.files.includes("CJ-24-main.jpg"));
  assert.equal(product!.activeSeconds, 1800);
  assert.equal(product!.reportedSeconds, 1200);
  assert.ok(product!.workItems.some((i) => i.source === "desktop"));
  assert.ok(product!.workItems.some((i) => i.source === "oms_log" && i.workType === "price_update"));
  assert.ok(product!.workItems.some((i) => i.source === "task"));
  // Auto-generated tracker daily-log row is not counted as reported work.
  assert.equal(report.totals.reportedSeconds, 1200 + 1800 + 900);
  // Range log creates a 3-SKU group with count 3 from explicit SKU list.
  const range = report.entries.find((e) => e.kind === "product" && e.skus.includes("CJ-01"));
  assert.equal(range?.skus.length, 3);
  assert.equal(range?.workItems.find((i) => i.source === "oms_log")?.count, 3);
  assert.equal(range?.workItems.find((i) => i.source === "oms_log")?.countBasis, "sku_list");
  // No-SKU log goes to Other work, not to a product.
  assert.ok(report.entries.some((e) => e.kind === "work" && e.title === "Tracking Check"));
});

test("folder file event with sku metadata and app activity with the same sku merge into one block", () => {
  const res = buildWorkBlocks({
    employeeId: EMP,
    workDate: DATE,
    signals: signals([
      {
        id: "file-sku",
        eventType: "file_modified",
        eventAt: at("10:00"),
        folderMappingId: "folder-1",
        folderDisplayName: "Listing Photos",
        fileName: "main.jpg",
        metadata: { sku: "CJ-24" },
      },
      {
        id: "app-sku",
        eventType: "app_active",
        eventAt: at("10:00"),
        endAt: at("10:15"),
        applicationName: "Google Chrome",
        executableName: "chrome.exe",
        domain: "etsy.com",
        metadata: { sku: "CJ-24" },
      },
    ]),
  });
  const skuBlocks = res.blocks.filter((b) => b.skus.some((s) => s.rawSku === "CJ-24"));
  assert.equal(skuBlocks.length, 1);
  assert.equal(skuBlocks[0].portal, "Etsy");
  assert.equal(skuBlocks[0].activeDurationSeconds, 900);
  assert.ok(skuBlocks[0].evidence.some((e) => e.evidenceReference === "Folder: Listing Photos"));
});

test("engine does not link nearby website activity to a folder SKU without SKU evidence", () => {
  const res = buildWorkBlocks({
    employeeId: EMP,
    workDate: DATE,
    signals: signals([
      {
        id: "file-1",
        eventType: "file_modified",
        eventAt: at("10:05"),
        folderMappingId: "folder-1",
        folderDisplayName: "CJ-24 Listing Photos",
        fileName: "CJ-24-main.jpg",
      },
      {
        id: "app-1",
        eventType: "app_active",
        eventAt: at("10:00"),
        endAt: at("10:20"),
        applicationName: "Google Chrome",
        executableName: "chrome.exe",
        domain: "etsy.com",
        label: "Thedecorhouseindia",
      },
    ]),
  });
  // No shared SKU evidence in the Etsy activity, so it stays a separate block.
  const folderBlock = res.blocks.find((b) => b.skus.some((s) => s.rawSku === "CJ-24"));
  const etsyBlock = res.blocks.find((b) => b.portal === "Etsy");
  assert.ok(folderBlock);
  assert.ok(etsyBlock);
  assert.notEqual(folderBlock!.blockKey, etsyBlock!.blockKey);
  assert.equal(etsyBlock!.skus.length, 0);
  assert.ok(folderBlock!.evidence.some((e) => e.evidenceReference === "Folder: CJ-24 Listing Photos"));
});

test("overlapping SKU groups stay separate; only exact SKU sets merge", () => {
  const report = buildWorkReport({
    date: DATE,
    blocks: [
      sampleBlock({
        blockKey: "blk-cj2",
        category: "Listing Update",
        portal: "Etsy",
        store: "Thedecorhouseindia",
        activeDurationSeconds: 900,
        skus: [
          { masterSku: null, parentSku: null, channelSku: null, rawSku: "CJ-02", actionType: "Listing Update", completionStatus: "awaiting_confirmation", detectionSource: "pattern" },
        ],
        outputs: [],
        evidence: [{ sourceEventId: "f1", evidenceType: "file", evidenceReference: "CJ-02-main.jpg", confidenceScore: 0.8 }],
        generatedSummary: "Etsy — Listing Update. SKUs: CJ-02.",
      }),
    ],
    logs: [
      {
        id: "group-log",
        category: "New Listing",
        description: "new listing on TradeIndia: CJ-01 to CJ-03",
        qty_done: null,
        remark_sku: null,
        work_status: "Completed",
        time_spent_seconds: 1800,
        submitted_at: at("11:00"),
      },
      {
        id: "single-log",
        category: "New Listing",
        description: "new listing CJ-02",
        qty_done: "1",
        remark_sku: "CJ-02",
        work_status: "Completed",
        time_spent_seconds: 600,
        submitted_at: at("12:00"),
      },
    ],
  });
  const group = report.entries.find((e) => e.skus.length === 3);
  const single = report.entries.find((e) => e.skus.length === 1 && e.skus[0] === "CJ-02");
  assert.ok(group);
  assert.ok(single);
  assert.notEqual(group!.key, single!.key);
  // CJ-02 desktop block and single CJ-02 log merge because both are exactly {CJ-02}.
  assert.equal(single!.activeSeconds, 900);
  assert.equal(single!.reportedSeconds, 600);
  assert.ok(group!.workItems.every((i) => i.source === "oms_log"));
  assert.equal(report.totals.productEntries, 2);
});

test("admin work done summary aggregates employee work types and stated quantities", () => {
  const summary = buildAdminWorkDoneSummary({
    date: DATE,
    logs: [
      { id: "a", employee_id: "e1", category: "New Listing", description: "new listing on etsy total - 3", qty_done: null, remark_sku: null, work_status: "Completed", time_spent_seconds: 3600, submitted_at: at("10:00") },
      { id: "b", employee_id: "e1", category: "Photo Edit", description: "CJ-24, CJ-25 photos", qty_done: "4", remark_sku: null, work_status: "Completed", time_spent_seconds: 1200, submitted_at: at("11:00") },
      { id: "c", employee_id: "e2", category: "Tracking Update", description: "tracking check", qty_done: null, remark_sku: null, work_status: "Completed", time_spent_seconds: 600, submitted_at: at("12:00") },
    ],
    employeeNames: new Map([["e1", "Roshni"], ["e2", "Shiva"]]),
  });
  assert.equal(summary.totalItems, 3);
  assert.equal(summary.totalQuantity, 7);
  assert.equal(summary.uniqueSkus, 2);
  assert.equal(summary.employees[0].employeeName, "Roshni");
  assert.equal(summary.employees[0].items, 2);
  assert.equal(summary.employees[0].quantity, 7);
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

// ---------------------------------------------------------------------------
// Live-data regressions: month-like SKU prefix and repeated OMS log rows
// ---------------------------------------------------------------------------
test("all-caps month-like SKU range expands; normal-case date stays blocked", () => {
  const alibaba = detectSkus("OCT-01 to OCT-14 and BJTH-13 to BJTH-15").map((s) => s.normalized);
  assert.equal(alibaba.length, 17);
  assert.ok(alibaba.includes("OCT-01"));
  assert.ok(alibaba.includes("OCT-14"));
  assert.ok(alibaba.includes("BJTH-15"));
  assert.deepEqual(detectSkus("done on Oct-12 and Dec-25").map((s) => s.normalized), []);
});

test("repeated identical OMS log rows are counted once", () => {
  const row = {
    category: "Update Listing New",
    description: "Updated 14 listings from OCT-01 to OCT-14 and 3 listings from BJTH-13 to BJTH-15. Total Listings Updated: 17. Total: 17 Listings",
    qty_done: null,
    remark_sku: null,
    work_status: "Completed",
    time_spent_seconds: 0,
    submitted_at: at("12:00"),
  };
  const report = buildWorkReport({
    date: DATE,
    blocks: [],
    logs: [
      { id: "dup-1", ...row },
      { id: "dup-2", ...row, remark_sku: "OCT-01" },
      { id: "dup-3", ...row },
    ],
  });
  assert.equal(report.totals.workItemCount, 1);
  assert.equal(report.totals.byWorkType.find((t) => t.workType === "listing_update")?.quantity, 17);
  assert.equal(report.totals.uniqueSkus, 17);
  const total = report.entries.find((e) => e.skus.length === 17);
  assert.ok(total);

  const summary = buildAdminWorkDoneSummary({
    date: DATE,
    logs: [
      { id: "dup-1", employee_id: "e1", ...row },
      { id: "dup-2", employee_id: "e1", ...row },
    ],
    employeeNames: new Map([["e1", "Inder"]]),
  });
  assert.equal(summary.totalItems, 1);
  assert.equal(summary.totalQuantity, 17);
});

test("continuation lists inherit the previous SKU prefix and keep suffixes", () => {
  assert.deepEqual(
    detectSkus("STH-16, 17, 18, 19, 20").map((s) => s.normalized),
    ["STH-16", "STH-17", "STH-18", "STH-19", "STH-20"]
  );
  assert.deepEqual(
    detectSkus("MR-78, 93, 41, 84, 80, CR-15, 58, 69-A, 57, 56, 39-Blue, RG-38").map((s) => s.normalized).sort(),
    ["CR-15", "CR-39-BLUE", "CR-56", "CR-57", "CR-58", "CR-69-A", "MR-41", "MR-78", "MR-80", "MR-84", "MR-93", "RG-38"]
  );
  assert.deepEqual(
    detectSkus("RTH-WH-11A,27B,35,36,37 new listing on Amazon").map((s) => s.normalized),
    ["RTH-WH-11A", "RTH-WH-27B", "RTH-WH-35", "RTH-WH-36", "RTH-WH-37"]
  );
  // A bare number before a quantity word is not a SKU continuation.
  assert.deepEqual(detectSkus("CJ-24, 2 photos").map((s) => s.normalized), ["CJ-24"]);
});

test("mixed-suffix range keeps the end suffix on the last SKU", () => {
  const skus = detectSkus("Today I listed JR-81 to JR-96 and RG-01 to RG-08B").map((s) => s.normalized);
  assert.equal(skus.length, 24);
  assert.ok(skus.includes("JR-81"));
  assert.ok(skus.includes("JR-96"));
  assert.ok(skus.includes("RG-01"));
  assert.ok(skus.includes("RG-07"));
  assert.ok(skus.includes("RG-08B"));
  assert.ok(!skus.includes("RG-08"));

  const report = buildWorkReport({
    date: DATE,
    blocks: [],
    logs: [
      {
        id: "cont-log",
        category: "New Listing",
        description: "New listing :- STH-16, 17, 18, 19, 20",
        qty_done: null,
        remark_sku: null,
        work_status: "Completed",
        time_spent_seconds: 600,
        submitted_at: at("12:00"),
      },
    ],
  });
  assert.equal(report.totals.uniqueSkus, 5);
  assert.equal(report.totals.byWorkType[0]?.quantity, 5);
  assert.equal(report.totals.byWorkType[0]?.quantityKnownItems, 1);
});
