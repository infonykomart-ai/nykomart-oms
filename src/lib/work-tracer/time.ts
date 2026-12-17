// Deterministic interval-based Time Calculation Engine.
// Never adds application durations together when they overlap.
import type { TimeInterval } from "./types";

export function mergeIntervals(intervals: TimeInterval[]): TimeInterval[] {
  const valid = intervals
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .map((r) => ({ ...r }))
    .sort((a, b) => a.start - b.start);
  const out: TimeInterval[] = [];
  for (const r of valid) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) {
      last.end = Math.max(last.end, r.end);
      if (r.label && !last.label) last.label = r.label;
    } else {
      out.push(r);
    }
  }
  return out;
}

export function totalSeconds(intervals: TimeInterval[]): number {
  return mergeIntervals(intervals).reduce((sum, r) => sum + (r.end - r.start), 0) / 1000;
}

/** Returns parts of `a` that are not covered by any interval in `b`. */
export function subtractIntervals(a: TimeInterval[], b: TimeInterval[]): TimeInterval[] {
  const cut = mergeIntervals(b);
  const out: TimeInterval[] = [];
  for (const raw of mergeIntervals(a)) {
    let cursor = raw.start;
    for (const c of cut) {
      if (c.end <= cursor) continue;
      if (c.start >= raw.end) break;
      if (c.start > cursor) out.push({ start: cursor, end: c.start, label: raw.label });
      cursor = Math.max(cursor, c.end);
      if (cursor >= raw.end) break;
    }
    if (cursor < raw.end) out.push({ start: cursor, end: raw.end, label: raw.label });
  }
  return out;
}

export function intersectIntervals(a: TimeInterval[], b: TimeInterval[]): TimeInterval[] {
  const left = mergeIntervals(a);
  const right = mergeIntervals(b);
  const out: TimeInterval[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const start = Math.max(left[i].start, right[j].start);
    const end = Math.min(left[i].end, right[j].end);
    if (end > start) out.push({ start, end, label: left[i].label ?? right[j].label });
    if (left[i].end < right[j].end) i++;
    else j++;
  }
  return out;
}

export function clipIntervals(intervals: TimeInterval[], startMs: number, endMs: number): TimeInterval[] {
  return mergeIntervals(intervals)
    .map((r) => ({ start: Math.max(r.start, startMs), end: Math.min(r.end, endMs), label: r.label }))
    .filter((r) => r.end > r.start);
}

/**
 * Splits intervals at day boundaries in the given timezone offset (IST = 330).
 * A session crossing midnight becomes one interval per work date.
 */
export function splitIntervalsByDay(
  intervals: TimeInterval[],
  dayBoundaryUtcMs: number,
  timezoneOffsetMinutes = 330
): { date: string; intervals: TimeInterval[] }[] {
  // dayBoundaryUtcMs is the first day boundary UTC instant; each day is 24h.
  const merged = mergeIntervals(intervals);
  if (merged.length === 0) return [];
  const minStart = merged[0].start;
  const maxEnd = merged[merged.length - 1].end;
  const dayMs = 86_400_000;
  const firstDayIndex = Math.floor((minStart - dayBoundaryUtcMs) / dayMs);
  const lastDayIndex = Math.floor((maxEnd - dayBoundaryUtcMs - 1) / dayMs);
  const byDate = new Map<string, TimeInterval[]>();
  for (let idx = firstDayIndex; idx <= lastDayIndex; idx++) {
    const start = dayBoundaryUtcMs + idx * dayMs;
    const end = start + dayMs;
    const clipped = clipIntervals(merged, start, end);
    if (clipped.length) {
      const localStart = start + timezoneOffsetMinutes * 60_000;
      const date = new Date(localStart).toISOString().slice(0, 10);
      byDate.set(date, clipped);
    }
  }
  return Array.from(byDate.entries()).map(([date, list]) => ({ date, intervals: list }));
}

export type TimeBreakdown = {
  elapsedSeconds: number;
  activeSeconds: number;
  idleSeconds: number;
  breakSeconds: number;
  unassignedSeconds: number;
};

/**
 * Computes the day's timeline. Idle and paused intervals are removed from the
 * active timeline, so active <= elapsed and no minute is counted twice.
 */
export function computeTimeBreakdown(params: {
  active: TimeInterval[];
  idle?: TimeInterval[];
  paused?: TimeInterval[];
  elapsedStartMs: number;
  elapsedEndMs: number;
}): TimeBreakdown {
  const day = { start: params.elapsedStartMs, end: params.elapsedEndMs };
  const elapsed = totalSeconds(clipIntervals([{ start: day.start, end: day.end }], day.start, day.end));
  const idle = totalSeconds(clipIntervals(params.idle ?? [], day.start, day.end));
  const paused = totalSeconds(clipIntervals(params.paused ?? [], day.start, day.end));
  const activeRaw = clipIntervals(params.active, day.start, day.end);
  const active = totalSeconds(subtractIntervals(activeRaw, mergeIntervals([...(params.idle ?? []), ...(params.paused ?? [])])));
  const unassigned = Math.max(0, elapsed - active - idle - paused);
  return {
    elapsedSeconds: Math.round(elapsed),
    activeSeconds: Math.round(active),
    idleSeconds: Math.round(idle),
    breakSeconds: Math.round(paused),
    unassignedSeconds: Math.round(unassigned),
  };
}

/**
 * Resolves overlapping intervals between two or more labelled groups so each
 * millisecond belongs to at most one group. Earlier start wins the overlap;
 * tie-break is label order (deterministic).
 */
export function attributeWithoutOverlap(
  groups: { key: string; intervals: TimeInterval[] }[]
): { key: string; intervals: TimeInterval[] }[] {
  const flat: { key: string; start: number; end: number }[] = [];
  for (const g of groups) {
    for (const iv of mergeIntervals(g.intervals)) {
      flat.push({ key: g.key, start: iv.start, end: iv.end });
    }
  }
  flat.sort((a, b) => a.start - b.start || a.key.localeCompare(b.key));
  const taken: TimeInterval[] = [];
  const byKey = new Map<string, TimeInterval[]>();
  for (const item of flat) {
    const remaining = subtractIntervals([{ start: item.start, end: item.end }], taken);
    for (const r of remaining) {
      const bucket = byKey.get(item.key) ?? [];
      bucket.push(r);
      byKey.set(item.key, bucket);
    }
    taken.push({ start: item.start, end: item.end });
  }
  return groups.map((g) => ({ key: g.key, intervals: mergeIntervals(byKey.get(g.key) ?? []) }));
}

/** Parse IST day bounds for a YYYY-MM-DD date. */
export function istDayBounds(date: string): { startMs: number; endMs: number } {
  const startMs = new Date(`${date}T00:00:00+05:30`).getTime();
  return { startMs, endMs: startMs + 86_400_000 };
}
