// Full-day summary of tracked desktop work: one line per website and one line
// per folder, with the total time for the day even when the work was done in
// short sessions with gaps.
import type { DailyWorkSummary } from "@/lib/desktop-tracker/validation";

function formatMinutes(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  if (total < 60) return `${total} min`;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function DailyWorkSummaryPanel({ summary }: { summary: DailyWorkSummary }) {
  if (summary.websites.length === 0 && summary.folders.length === 0) return null;
  return (
    <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
      <div className="text-sm font-semibold text-slate-800">Today&apos;s work summary (auto)</div>
      <p className="mt-0.5 text-xs text-slate-500">
        One line per website and one line per folder. The time is the full-day total, even if the work was done in short
        sessions with gaps. These lines are added to the Daily Work Report below.
      </p>
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <div className="mb-1 text-xs font-semibold text-slate-600">Websites</div>
          {summary.websites.length === 0 ? (
            <p className="text-xs text-slate-400">No website time tracked yet today.</p>
          ) : (
            <ul className="space-y-1">
              {summary.websites.map((w) => (
                <li key={w.domain} className="flex items-center justify-between gap-2 rounded-md bg-white px-2 py-1 text-xs">
                  <span className="truncate text-slate-700">{w.domain}</span>
                  <span className="font-semibold text-slate-900">{formatMinutes(w.minutes)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <div className="mb-1 text-xs font-semibold text-slate-600">Folders</div>
          {summary.folders.length === 0 ? (
            <p className="text-xs text-slate-400">No folder time tracked yet today.</p>
          ) : (
            <ul className="space-y-1">
              {summary.folders.map((f) => (
                <li key={f.name} className="flex items-center justify-between gap-2 rounded-md bg-white px-2 py-1 text-xs">
                  <span className="truncate text-slate-700">{f.name}</span>
                  <span className="font-semibold text-slate-900">{formatMinutes(f.minutes)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
