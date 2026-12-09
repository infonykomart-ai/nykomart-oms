// 2026-12-09a (Employee Intelligence) — role-aware scorecard arithmetic.
//
// Pure functions only: the page loads rows, this file decides what they mean.
// The rules come from the audit's KPI section:
//
//   1. NO FALSE ZERO. A rate with no denominator is null, never 0%.
//   2. CANCELLED / UNMEASURED WORK is not in any denominator.
//   3. QUALITY NEEDS A VERIFIER. Only confirmed quality events count.
//   4. SMALL SAMPLES DO NOT RANK. Under minSamples the score is null.
//   5. WEIGHTS ARE CONFIGURABLE and must sum to 100.
//   6. ATTENDANCE STAYS SEPARATE from output; approved leave is removed from
//      the attendance denominator by the caller, not punished here.

export type ScoreWeights = {
  output: number;
  quality: number;
  timeliness: number;
  attendance: number;
  compliance: number;
};

export const DEFAULT_WEIGHTS: ScoreWeights = {
  output: 25,
  quality: 30,
  timeliness: 20,
  attendance: 15,
  compliance: 10,
};

export const COMPONENT_LABELS: Record<keyof ScoreWeights, string> = {
  output: "Work output",
  quality: "Accuracy / quality",
  timeliness: "Timeliness & pending",
  attendance: "Attendance",
  compliance: "Process compliance",
};

export type ScoreInput = {
  /** Tasks assigned during the period (cancelled tasks already excluded). */
  assignedTasks: number;
  /** Tasks completed during the period. */
  completedTasks: number;
  /** Completed tasks that met their deadline. */
  onTimeTasks: number;
  /** Completed tasks that had a deadline (the on-time denominator). */
  dueTasks: number;
  /** Overdue open tasks at the end of the period — shown, not scored twice. */
  overdueOpenTasks: number;
  /** Confirmed quality events (verified by an admin). */
  confirmedErrors: number;
  /** Records that were actually checked — the quality denominator. */
  verifiedRecords: number;
  /** Present-equivalent days: Present/Late = 1, Half Day = 0.5. */
  presentEquivDays: number;
  /** Applicable working days: week off, holiday and approved leave removed. */
  applicableDays: number;
  /** Days whose automatic report the employee submitted. */
  submittedReports: number;
  /** Days that needed a report (working days, report required). */
  expectedReports: number;
};

export type ScoreComponent = {
  key: keyof ScoreWeights;
  label: string;
  /** 0..100, or null when the denominator says nothing. */
  value: number | null;
  weight: number;
  detail: string;
};

export type Scorecard = {
  /** Weighted score 0..100, or null when the sample is too small. */
  score: number | null;
  sufficient: boolean;
  samples: number;
  components: ScoreComponent[];
  /** Sum of the configured weights (must be 100). */
  weightTotal: number;
};

function pct(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  const value = (numerator / denominator) * 100;
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

export function weightTotal(weights: ScoreWeights): number {
  return Object.values(weights).reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0);
}

/** A policy whose weights do not sum to 100 is rejected, not silently used. */
export function isValidWeights(weights: ScoreWeights): boolean {
  return weightTotal(weights) === 100 && Object.values(weights).every((value) => value >= 0);
}

/**
 * Build the five components and the weighted score.
 * A null component is left out and its weight is shared across the components
 * that do have data, so a missing denominator cannot lower the score.
 */
export function computeScorecard(
  input: ScoreInput,
  weights: ScoreWeights = DEFAULT_WEIGHTS,
  minSamples = 5
): Scorecard {
  if (!isValidWeights(weights)) {
    throw new Error(`Scorecard weights must sum to 100 (got ${weightTotal(weights)}).`);
  }

  const components: ScoreComponent[] = [
    {
      key: "output",
      label: COMPONENT_LABELS.output,
      value: pct(input.completedTasks, input.assignedTasks),
      weight: weights.output,
      detail: `${input.completedTasks} of ${input.assignedTasks} assigned task(s) completed`,
    },
    {
      key: "quality",
      label: COMPONENT_LABELS.quality,
      value: input.verifiedRecords > 0 ? pct(input.verifiedRecords - input.confirmedErrors, input.verifiedRecords) : null,
      weight: weights.quality,
      detail: `${input.confirmedErrors} confirmed error(s) in ${input.verifiedRecords} verified record(s)`,
    },
    {
      key: "timeliness",
      label: COMPONENT_LABELS.timeliness,
      value: pct(input.onTimeTasks, input.dueTasks),
      weight: weights.timeliness,
      detail: `${input.onTimeTasks} on time of ${input.dueTasks} due · ${input.overdueOpenTasks} overdue open`,
    },
    {
      key: "attendance",
      label: COMPONENT_LABELS.attendance,
      value: pct(input.presentEquivDays, input.applicableDays),
      weight: weights.attendance,
      detail: `${input.presentEquivDays} present-equivalent day(s) of ${input.applicableDays} applicable`,
    },
    {
      key: "compliance",
      label: COMPONENT_LABELS.compliance,
      value: pct(input.submittedReports, input.expectedReports),
      weight: weights.compliance,
      detail: `${input.submittedReports} report(s) submitted of ${input.expectedReports} expected`,
    },
  ];

  const samples = Math.max(0, Math.floor(input.completedTasks));
  const sufficient = samples >= minSamples && input.verifiedRecords >= minSamples;

  const scored = components.filter((component) => component.value !== null);
  const activeWeight = scored.reduce((sum, component) => sum + component.weight, 0);
  const score =
    sufficient && activeWeight > 0
      ? Math.round(
          (scored.reduce((sum, component) => sum + (component.value as number) * component.weight, 0) / activeWeight) * 10
        ) / 10
      : null;

  return { score, sufficient, samples, components, weightTotal: weightTotal(weights) };
}

/** Parse a stored JSON policy into weights, falling back to the defaults. */
export function weightsFromJson(value: unknown): ScoreWeights {
  if (!value || typeof value !== "object") return DEFAULT_WEIGHTS;
  const raw = value as Record<string, unknown>;
  const read = (key: keyof ScoreWeights) => {
    const n = Number(raw[key]);
    return Number.isFinite(n) ? n : DEFAULT_WEIGHTS[key];
  };
  return {
    output: read("output"),
    quality: read("quality"),
    timeliness: read("timeliness"),
    attendance: read("attendance"),
    compliance: read("compliance"),
  };
}
