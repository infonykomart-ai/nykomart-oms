// Task vs Actual Work comparison.
// Opening a website is never completion. Completion needs confirmed work or a
// confirmed/verified output that meets the assigned target.
import { extractSkuRanges } from "./sku";
import type { WorkBlock } from "./types";

export type AssignedTask = {
  id: string;
  employeeId: string;
  title: string;
  category: string | null;
  expectedSkus: string[];
  expectedOutputCount: number | null;
  estimatedMinutes: number | null;
};

export type TaskVsActualStatus =
  | "completed"
  | "partially_completed"
  | "not_completed"
  | "pending";

export type TaskVsActualResult = {
  taskId: string;
  matchedBlockKeys: string[];
  actualCategory: string | null;
  actualSkus: string[];
  completedSkus: string[];
  actualOutputCount: number;
  actualActiveSeconds: number;
  expectedOutputCount: number | null;
  outputCompletionPct: number | null;
  estimatedMinutes: number | null;
  timeVarianceMinutes: number | null;
  status: TaskVsActualStatus;
  reason: string;
  unplannedWork: WorkBlock[];
};

export function expandExpectedSkus(task: Pick<AssignedTask, "expectedSkus">, rawRangeText?: string): string[] {
  const out = new Set(task.expectedSkus.map((s) => s.trim().toUpperCase()).filter(Boolean));
  for (const range of extractSkuRanges(rawRangeText ?? "")) {
    if (!range.valid) continue;
    for (const s of range.skus) out.add(s.toUpperCase());
  }
  return Array.from(out);
}

const CONFIRMED_STATUSES = new Set(["confirmed", "corrected", "manager_reviewed"]);

export function isConfirmed(block: WorkBlock): boolean {
  return CONFIRMED_STATUSES.has(block.reviewStatus);
}

export function compareTaskToActual(
  task: AssignedTask,
  blocks: WorkBlock[],
  options: { allBlocks?: WorkBlock[] } = {}
): TaskVsActualResult {
  const expectedSkus = new Set(task.expectedSkus.map((s) => s.toUpperCase()));
  const candidates = blocks.filter((b) => {
    if (b.taskId && b.taskId === task.id) return true;
    if (b.taskId && b.taskId !== task.id) return false;
    const blockSkus = b.skus.map((s) => (s.masterSku || s.rawSku).toUpperCase());
    if (expectedSkus.size > 0 && blockSkus.some((s) => expectedSkus.has(s))) return true;
    if (task.category && b.category === task.category && !b.taskId) return true;
    return false;
  });
  const matchedKeys = new Set(candidates.map((b) => b.blockKey));

  const actualSkus = new Set<string>();
  let actualActiveSeconds = 0;
  let actualOutputCount = 0;
  for (const b of candidates) {
    actualActiveSeconds += b.activeDurationSeconds;
    for (const s of b.skus) actualSkus.add((s.masterSku || s.rawSku).toUpperCase());
    for (const o of b.outputs) {
      if (o.verifiedStatus === "duplicate") continue;
      actualOutputCount += Math.max(0, o.outputCount ?? 0);
    }
  }

  // Completed SKUs require a confirmed block that touched the SKU.
  const completedSkus = new Set<string>();
  for (const b of candidates) {
    if (!isConfirmed(b)) continue;
    for (const s of b.skus) {
      const key = (s.masterSku || s.rawSku).toUpperCase();
      if (expectedSkus.size === 0 || expectedSkus.has(key)) completedSkus.add(key);
    }
  }

  const expectedOutput = task.expectedOutputCount;
  const confirmedOutputs = candidates
    .filter(isConfirmed)
    .flatMap((b) => b.outputs)
    .filter((o) => o.verifiedStatus === "verified").length;
  const effectiveCompletedOutput = expectedOutput != null && expectedOutput > 0
    ? Math.min(expectedOutput, Math.max(completedSkus.size, confirmedOutputs))
    : completedSkus.size;

  const evidenceConfirmsCompletion =
    candidates.length > 0 &&
    candidates.some((b) => isConfirmed(b) && (b.outputs.some((o) => o.verifiedStatus === "verified") || b.skus.length > 0));

  let status: TaskVsActualStatus;
  let reason: string;
  if (candidates.length === 0) {
    status = "not_completed";
    reason = "No matching work block was found for this task.";
  } else if (!candidates.some(isConfirmed)) {
    const hasEvidence = candidates.some((b) => b.confidenceScore >= 0.5);
    status = hasEvidence ? "partially_completed" : "pending";
    reason = "Related activity exists, but the employee has not confirmed it; opening an application is not completion.";
  } else {
    const skusDone = expectedSkus.size === 0 || Array.from(expectedSkus).every((s) => completedSkus.has(s));
    const outputDone = expectedOutput == null || expectedOutput <= 0 || effectiveCompletedOutput >= expectedOutput;
    if (skusDone && outputDone && evidenceConfirmsCompletion) {
      status = "completed";
      reason = "Confirmed work covers the expected SKUs and output target.";
    } else {
      status = "partially_completed";
      reason = "Some confirmed work exists, but expected SKUs or output count are not fully covered.";
    }
  }

  const outputCompletionPct = expectedOutput && expectedOutput > 0
    ? Math.min(100, Math.round((effectiveCompletedOutput / expectedOutput) * 100))
    : null;
  const actualMinutes = Math.round((actualActiveSeconds / 60) * 10) / 10;
  const timeVarianceMinutes = task.estimatedMinutes != null
    ? Math.round((actualMinutes - task.estimatedMinutes) * 10) / 10
    : null;

  const allBlocks = options.allBlocks ?? blocks;
  const unplannedWork = allBlocks.filter((b) => !matchedKeys.has(b.blockKey));

  return {
    taskId: task.id,
    matchedBlockKeys: Array.from(matchedKeys),
    actualCategory: candidates[0]?.category ?? null,
    actualSkus: Array.from(actualSkus).sort(),
    completedSkus: Array.from(completedSkus).sort(),
    actualOutputCount: effectiveCompletedOutput,
    actualActiveSeconds,
    expectedOutputCount: expectedOutput,
    outputCompletionPct,
    estimatedMinutes: task.estimatedMinutes,
    timeVarianceMinutes,
    status,
    reason,
    unplannedWork,
  };
}
