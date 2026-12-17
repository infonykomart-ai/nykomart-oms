// Product-wise Work Done Report: merges folder/website/app activity with the
// OMS Daily Work Report fields (work type, description, qty done, SKU remark)
// and tasks. Same-SKU work from folder + website + OMS appears in one card.
import type { WorkReport, WorkReportEntry, ReportWorkItem } from "@/lib/work-tracer/work-report";

function durationLabel(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const mins = Math.round(s / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function countLabel(item: ReportWorkItem): string | null {
  if (item.count == null) return null;
  const unit =
    item.countBasis === "sku_list"
      ? item.count === 1
        ? "SKU"
        : "SKUs"
      : item.countBasis === "qty_done"
        ? "done"
        : "";
  return `${item.count}${unit ? " " + unit : ""}`;
}

const SOURCE_LABEL: Record<ReportWorkItem["source"], string> = {
  oms_log: "OMS work log",
  task: "Task",
  desktop: "Tracker",
};

function sourceLine(entry: WorkReportEntry): string {
  const parts: string[] = [];
  if (entry.sources.portals.length) parts.push(`Website: ${entry.sources.portals.join(", ")}`);
  if (entry.sources.folders.length) parts.push(`Folder: ${entry.sources.folders.slice(0, 3).join(", ")}${entry.sources.folders.length > 3 ? ` +${entry.sources.folders.length - 3}` : ""}`);
  if (entry.sources.files.length) parts.push(`Files: ${entry.sources.files.slice(0, 3).join(", ")}${entry.sources.files.length > 3 ? ` +${entry.sources.files.length - 3}` : ""}`);
  if (entry.sources.stores.length) parts.push(`Store: ${entry.sources.stores.join(", ")}`);
  return parts.join(" · ");
}

function EntryCard({ entry }: { entry: WorkReportEntry }) {
  const sources = sourceLine(entry);
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-slate-800">{entry.title}</span>
          </div>
          {entry.kind === "product" && entry.skus.length > 1 && (
            <div className="mt-1 flex flex-wrap gap-1">
              {entry.skus.slice(0, 16).map((sku) => (
                <span key={sku} className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-700">
                  {sku}
                </span>
              ))}
              {entry.skus.length > 16 && <span className="text-[10px] text-slate-500">+{entry.skus.length - 16} more</span>}
            </div>
          )}
          {sources && <div className="mt-1 text-[11px] text-slate-500">{sources}</div>}
        </div>
        <div className="flex flex-wrap gap-1.5 text-[10px]">
          {entry.activeSeconds > 0 && (
            <span className="rounded-full bg-emerald-50 px-2 py-0.5 font-medium text-emerald-700">
              Tracked {durationLabel(entry.activeSeconds)}
            </span>
          )}
          {entry.reportedSeconds > 0 && (
            <span className="rounded-full bg-sky-50 px-2 py-0.5 font-medium text-sky-700">
              Reported {durationLabel(entry.reportedSeconds)}
            </span>
          )}
        </div>
      </div>

      <ul className="mt-2 space-y-1.5">
        {entry.workItems.map((item) => {
          const count = countLabel(item);
          return (
            <li key={`${item.id}:${entry.key}`} className="rounded-md bg-slate-50 px-2 py-1.5 text-[11px] text-slate-700">
              <div className="flex flex-wrap items-center gap-1.5">
                {(entry.kind === "product" || entry.title !== item.workTypeLabel) && (
                  <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-800">
                    {item.workTypeLabel}
                  </span>
                )}
                {count && (
                  <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">{count}</span>
                )}
                <span className="text-[10px] text-slate-400">{SOURCE_LABEL[item.source]}</span>
                {item.status && <span className="text-[10px] text-slate-400">· {item.status}</span>}
                {item.reportedSeconds > 0 && (
                  <span className="text-[10px] text-slate-400">· {durationLabel(item.reportedSeconds)}</span>
                )}
              </div>
              {item.description && (
                <p className="mt-1 whitespace-pre-line break-words text-[11px] text-slate-600">{item.description}</p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function WorkDoneReportPanel({ report }: { report: WorkReport }) {
  if (report.entries.length === 0) return null;
  const products = report.entries.filter((e) => e.kind === "product");
  const others = report.entries.filter((e) => e.kind === "work");

  return (
    <div className="mt-4 rounded-lg border border-indigo-200 bg-indigo-50/30 p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-slate-800">Work Done Report (product-wise)</div>
          <p className="mt-0.5 text-xs text-slate-500">
            Folder, website, application and OMS Daily Work Report entries merge into one product card only when the exact SKU set matches.
            Tracked time comes from non-overlapping desktop intervals; reported time comes from OMS work logs. They are shown separately and never added together.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5 text-[10px]">
          <span className="rounded-full bg-white px-2 py-0.5 text-slate-600">{report.totals.productEntries} product {report.totals.productEntries === 1 ? "entry" : "entries"}</span>
          <span className="rounded-full bg-white px-2 py-0.5 text-slate-600">{report.totals.uniqueSkus} unique SKU{report.totals.uniqueSkus === 1 ? "" : "s"}</span>
          <span className="rounded-full bg-white px-2 py-0.5 text-slate-600">{durationLabel(report.totals.activeSeconds)} tracked</span>
          <span className="rounded-full bg-white px-2 py-0.5 text-slate-600">{durationLabel(report.totals.reportedSeconds)} reported</span>
        </div>
      </div>

      {report.totals.byWorkType.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {report.totals.byWorkType.map((t) => (
            <span key={t.workType} className="rounded-full bg-white px-2 py-0.5 text-[10px] text-slate-700">
              {t.label}: {t.items} log{t.items === 1 ? "" : "s"}
              {t.quantityKnownItems > 0 && ` · ${t.quantity} counted`}
              {t.quantityKnownItems > 0 && t.quantityKnownItems < t.items ? ` (${t.quantityKnownItems} of ${t.items})` : ""}
            </span>
          ))}
        </div>
      )}

      {products.length > 0 && (
        <div className="mt-3">
          <div className="mb-1.5 text-xs font-semibold text-slate-600">Product / SKU work</div>
          <div className="space-y-2">
            {products.map((entry) => (
              <EntryCard key={entry.key} entry={entry} />
            ))}
          </div>
        </div>
      )}

      {others.length > 0 && (
        <div className="mt-3">
          <div className="mb-1.5 text-xs font-semibold text-slate-600">Other work (no SKU in record)</div>
          <div className="space-y-2">
            {others.map((entry) => (
              <EntryCard key={entry.key} entry={entry} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
