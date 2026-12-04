// 2026-12-04b (Phase 6) — productivity that compares like with like.
//
// The Phase 1 plan's Phase 6 gate, in its own words: "Comparisons restrict to
// comparable tasks, hide trends under 5 samples, and exclude cancelled work; a
// hand-checked 7-day example matches the UI."
//
// So three rules, all enforced here (pure, tested) rather than in a page:
//
//   1. COMPARABLE — a unit only ever meets units with the same sample key
//      (module + action, or a task's category). A rug order and a tiny kurti
//      order are different work; averaging them produces a number that means
//      nothing.
//   2. HONEST SAMPLE — under MIN_SAMPLES completed units there is no average
//      and no trend at all: the screen prints "insufficient data", never a
//      one-sample percentage.
//   3. NO CANCELLED WORK — a cancelled/rejected unit is excluded from every
//      figure and counted separately, so abandoned work can never flatter a
//      productive employee or punish a careful one.
//
// A unit with no measured duration (0 seconds) is excluded too: it has no
// figure to contribute, and treating it as 0 seconds per task would drag the
// average down with work nobody timed.

/** Below this many completed units a trend is not shown at all. */
export const MIN_SAMPLES = 5;

export type ProductivityUnit = {
  /** Comparison key, e.g. "documents.purchase_bill" or "Rug 4x6". */
  key: string;
  seconds: number;
  cancelled?: boolean;
};

export type ProductivityGroup = {
  key: string;
  /** Units that counted toward the figures. */
  samples: number;
  totalSeconds: number;
  /** Floor of totalSeconds / samples; 0 when there are no samples. */
  avgSeconds: number;
  /** True when `samples >= MIN_SAMPLES`; false means "insufficient data". */
  sufficient: boolean;
  /** Change vs the previous group, or null when either side is too small. */
  trendPct: number | null;
};

export type ProductivitySummary = {
  groups: ProductivityGroup[];
  /** Units dropped because the work was cancelled/rejected. */
  excludedCancelled: number;
  /** Units dropped because nothing was measured. */
  excludedUnmeasured: number;
};

function seconds(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/** The comparable key: same work, same shape. Always lower-cased and trimmed. */
export function comparisonKey(key: string): string {
  return String(key ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

/** Value bands for orders/bills, so a ₹500 bill never meets a ₹5,00,000 one. */
export function valueBand(value: number): string {
  const amount = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (amount < 5_000) return "under 5k";
  if (amount < 25_000) return "5k-25k";
  if (amount < 100_000) return "25k-1L";
  if (amount < 500_000) return "1L-5L";
  return "5L+";
}

/** A group never compares across this separator boundary. */
function groupKey(key: string): string {
  return comparisonKey(key);
}

function average(group: { totalSeconds: number; samples: number }): number {
  return group.samples === 0 ? 0 : Math.floor(group.totalSeconds / group.samples);
}

/**
 * Summarize current units, optionally against the previous period's units.
 * Every figure here is derived; nothing is stored or typed in by hand.
 */
export function summarizeProductivity(
  current: ProductivityUnit[],
  previous: ProductivityUnit[] = [],
  minSamples: number = MIN_SAMPLES
): ProductivitySummary {
  let excludedCancelled = 0;
  let excludedUnmeasured = 0;

  type Acc = { totalSeconds: number; samples: number };
  const totals = new Map<string, Acc>();

  for (const unit of current ?? []) {
    const key = groupKey(unit.key);
    if (!key) continue;
    if (unit.cancelled) {
      excludedCancelled += 1;
      continue;
    }
    const measured = seconds(unit.seconds);
    if (measured === 0) {
      excludedUnmeasured += 1;
      continue;
    }
    const acc = totals.get(key) ?? { totalSeconds: 0, samples: 0 };
    acc.totalSeconds += measured;
    acc.samples += 1;
    totals.set(key, acc);
  }

  const previousTotals = new Map<string, Acc>();
  for (const unit of previous ?? []) {
    const key = groupKey(unit.key);
    if (!key || unit.cancelled) continue;
    const measured = seconds(unit.seconds);
    if (measured === 0) continue;
    const acc = previousTotals.get(key) ?? { totalSeconds: 0, samples: 0 };
    acc.totalSeconds += measured;
    acc.samples += 1;
    previousTotals.set(key, acc);
  }

  const groups: ProductivityGroup[] = [];
  for (const [key, acc] of totals) {
    const prev = previousTotals.get(key);
    const sufficient = acc.samples >= minSamples;
    const prevSufficient = !!prev && prev.samples >= minSamples;
    const currentAvg = average(acc);
    const prevAvg = prev ? average(prev) : 0;

    groups.push({
      key,
      samples: acc.samples,
      totalSeconds: acc.totalSeconds,
      avgSeconds: currentAvg,
      sufficient,
      // A trend needs BOTH sides at the minimum sample size: a 6-unit week
      // against a 2-unit week is still not a trend.
      trendPct:
        sufficient && prevSufficient && prevAvg > 0
          ? Math.round(((currentAvg - prevAvg) / prevAvg) * 1000) / 10
          : null,
    });
  }

  groups.sort((a, b) => b.samples - a.samples || a.key.localeCompare(b.key));

  return { groups, excludedCancelled, excludedUnmeasured };
}
