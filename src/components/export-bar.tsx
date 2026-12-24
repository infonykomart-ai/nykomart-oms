"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import {
  type ExportColumn,
  downloadCSV,
  downloadXLSX,
  downloadDoc,
  mailtoLink,
  buildSummaryText,
  shareOnWhatsApp,
  shareOnTelegram,
  sharePdfWithText,
  preloadExportLibs,
} from "@/lib/export/export-table";
import { printDocument } from "@/lib/print/print-document";

// Reusable export/send toolbar — item 6 (Universal Reports/Export/Send
// system). Drop this under ANY report/list once you have { columns, rows }
// and it gets CSV, Excel, Word, PDF, Email, WhatsApp and Telegram for free
// — no per-page re-implementation. PDF reuses the page's own print-area
// convention (see printAreaId), so this component doesn't generate PDFs
// itself, it just triggers window.print().
//
// 2026-09-15 — "agar whatsaap email par update bhej rahe hai to pdf file
// bhi jani chahiye na" + "agar ladger bhi pdf bhejni ho to pdf to whatsaap
// or email par a4 ke page par portrait me sabhi fixes ke sath jaye company
// logo ke sath": pass `pdfEndpoint` (+ optional `pdfPayload`,
// `pdfFilename`) and the 📱 WhatsApp / ✉️ Email / ☁️ Telegram buttons
// become PDF-CARRYING — they fetch the real PDF file from the caller's
// access-checked endpoint (e.g. /api/ledger-pdf — A4 portrait, company
// logo) and attach it via the Web Share sheet where the browser supports
// it, else download the PDF + pre-fill the message link. A separate 📥
// Save PDF button downloads the file with no share sheet. Callers without
// pdfEndpoint keep the old text-only behaviour.
export function ExportBar<T>({
  title,
  filenameBase,
  columns,
  rows,
  summaryRows,
  printAreaId,
  whatsappPhone,
  allColumns,
  hiddenKeys,
  onToggleColumn,
  pdfEndpoint,
  pdfPayload,
  pdfFilename,
  loadRows,
}: {
  title: string;
  filenameBase: string;
  columns: ExportColumn<T>[];
  rows: T[];
  /**
   * 2026-10-24 — "ledger page se summary download nahi ho rahi": rows that
   * are appended to the CSV / Excel / Word FILES only, so the downloaded
   * sheet carries the report's own summary lines (opening / totals /
   * closing) underneath the data. Deliberately NOT part of `rows`: the
   * printed PDF and the WhatsApp/Email summary text sum the real rows, and
   * appending totals to those would double-count them.
   */
  summaryRows?: T[];
  /** If provided, the PDF button wraps window.print() around this element's id (see the @media print convention used across Certificates/HR Letters). Omit to hide the PDF button. */
  printAreaId?: string;
  /** Optional phone number to pre-fill the wa.me fallback (e.g. a buyer's contact_no when the report is buyer-specific). Also the mailto: recipient when pdfEndpoint is set. */
  whatsappPhone?: string | null;
  /** Full column list (unfiltered) — pass alongside hiddenKeys/onToggleColumn to show the "Columns" picker. Omit to hide the picker entirely. */
  allColumns?: ExportColumn<T>[];
  /** Set of column `key`s currently hidden — from useColumnVisibility(). */
  hiddenKeys?: Set<string>;
  /** Called with a column's key when its checkbox is toggled — from useColumnVisibility(). */
  onToggleColumn?: (key: string) => void;
  /** Access-checked endpoint returning the report's real PDF file (GET, or POST when pdfPayload is set). When set, WhatsApp/Email/Telegram attach this file. */
  pdfEndpoint?: string;
  /** Optional JSON body for a POST to pdfEndpoint (e.g. the ledger's exact on-screen rows). */
  pdfPayload?: unknown;
  /** Download name for the attached/saved PDF. */
  pdfFilename?: string;
  /**
   * 2026-12-24 — optional async loader for exports. Paginated pages pass a
   * loader that returns EVERY matching row (all pages), so CSV/Excel/Word/
   * Email/WhatsApp/Telegram exports are not limited to the visible page.
   * The PDF/Print button still prints the on-page print area (WYSIWYG).
   */
  loadRows?: () => Promise<T[]>;
}) {
  const [isSharing, startShare] = useTransition();
  const [notice, setNotice] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // 2026-09-15 — building an xlsx (dynamic chunk fetch + workbook write) can
  // take a beat on big reports; without a busy flag the button just sat
  // there looking dead, which is exactly what made the ledger's Excel
  // download feel like "it didn't happen".
  const [downloading, setDownloading] = useState(false);
  // 2026-12-24 — progress message while an async (all-pages) export loads.
  const [progress, setProgress] = useState<string | null>(null);
  // Row count from the last async load, shown when the export completes.
  const loadedCountRef = useRef<number | null>(null);

  // 2026-09-15 — "excel download nahi hui... pura system dubara check
  // karo": warm the lazy xlsx chunk on mount so the FIRST Excel click in a
  // fresh session neither waits on a network fetch nor dies silently if
  // that fetch fails (every button below now also catches and flashes an
  // error — see the guards added this round).
  useEffect(() => {
    preloadExportLibs();
  }, []);

  function flash(msg: string) {
    setNotice(msg);
    setTimeout(() => setNotice(null), 3500);
  }

  // One shared guard for every download/share handler: an exception in a
  // click handler previously vanished without a trace (the exact "Excel
  // download didn't happen and nothing said why" report). Now the user
  // always sees what happened, and the busy flag shows the click registered.
  async function runSafely(action: () => Promise<void>) {
    loadedCountRef.current = null;
    setDownloading(true);
    try {
      await action();
      const count = loadedCountRef.current;
      if (count != null) flash(`Exported ${count} order${count === 1 ? "" : "s"}.`);
    } catch (err) {
      console.error("[ExportBar] export failed:", err);
      flash("Download failed — please try again. (Details in browser console.)");
    } finally {
      setDownloading(false);
    }
  }

  // PDF-carrying share — one handler for all three channels (see
  // sharePdfWithText in export-table.ts for the Web-Share/link mechanics).
  function sharePdf(target: "whatsapp" | "telegram" | "email" | "download") {
    if (!pdfEndpoint) return;
    startShare(async () => {
      await runSafely(async () => {
        const summary = buildSummaryText(title, exportColumns, rows);
        const result = await sharePdfWithText({
          target,
          pdfEndpoint,
          pdfPayload,
          filename: pdfFilename ?? `${filenameBase}.pdf`,
          summary,
          subject: title,
          phone: whatsappPhone ?? undefined,
        });
        if (result === "failed") {
          flash("Could not generate the PDF — try again.");
        } else if (target !== "download" && result === "linked") {
          flash("PDF saved to your Downloads — attach it in the chat/draft that just opened.");
        }
      });
    });
  }

  // Data rows + summary rows, for the FILE downloads below only (see the
  // summaryRows prop for why the share/print paths keep using `rows`).
  const fileRowsFor = (dataRows: T[]) =>
    summaryRows && summaryRows.length > 0 ? [...dataRows, ...summaryRows] : dataRows;
  async function resolveRows(): Promise<T[]> {
    if (!loadRows) return rows;
    setProgress("⏳ Exporting all matching orders…");
    try {
      const all = await loadRows();
      loadedCountRef.current = all.length;
      return all;
    } finally {
      setProgress(null);
    }
  }

  // 2026-11-24 — "exported data must match the records shown": the Columns
  // picker hid columns on screen (and in print) while CSV/Excel/Word/the
  // share text still carried every column, so a hidden column reappeared in
  // the download. Every export path now uses the columns the user can
  // actually see.
  const exportColumns = hiddenKeys ? columns.filter((c) => !hiddenKeys.has(c.key)) : columns;

  const btnClass =
    "rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-40";

  const pdfButtons = pdfEndpoint ? (
    <>
      <button type="button" className={btnClass} disabled={!rows.length || isSharing} onClick={() => sharePdf("whatsapp")}>
        📱 WhatsApp + PDF
      </button>
      <button type="button" className={btnClass} disabled={!rows.length || isSharing} onClick={() => sharePdf("telegram")}>
        ☁️ Telegram + PDF
      </button>
      <button type="button" className={btnClass} disabled={!rows.length || isSharing} onClick={() => sharePdf("email")}>
        ✉️ Email + PDF
      </button>
      <button type="button" className={btnClass} disabled={!rows.length || isSharing} onClick={() => sharePdf("download")}>
        📥 Save PDF
      </button>
    </>
  ) : (
    <>
      <button
        type="button"
        className={btnClass}
        disabled={!rows.length || downloading}
        onClick={() =>
          runSafely(async () => {
            const dataRows = await resolveRows();
            window.location.href = mailtoLink(title, buildSummaryText(title, exportColumns, dataRows));
            flash("Email draft opened — attach the CSV/Excel file yourself if you need to send it.");
          })
        }
      >
        ✉️ Email
      </button>
      <button
        type="button"
        className={btnClass}
        disabled={!rows.length || isSharing || downloading}
        onClick={() =>
          startShare(async () => {
            await runSafely(async () => {
              const dataRows = await resolveRows();
              await shareOnWhatsApp(title, exportColumns, dataRows, filenameBase, whatsappPhone);
            });
          })
        }
      >
        📱 WhatsApp
      </button>
      {/* 2026-09-15 — "sabhi jagh telegram ka option bhi kar dena jaha par
          whatsaap ka option hai" — the same summary text through Telegram's
          t.me/share/url deep link (Web-Share sheet still offers the
          Telegram app where available; this link covers desktop browsers
          and phones without the Web Share file support). */}
      <button
        type="button"
        className={btnClass}
        disabled={!rows.length || isSharing || downloading}
        onClick={() =>
          startShare(async () => {
            await runSafely(async () => {
              const dataRows = await resolveRows();
              await shareOnTelegram(title, exportColumns, dataRows);
            });
          })
        }
      >
        ☁️ Telegram
      </button>
    </>
  );

  return (
    <div className="flex flex-wrap items-center gap-2 print:hidden">
      {allColumns && hiddenKeys && onToggleColumn && (
        <div className="relative">
          <button type="button" className={btnClass} onClick={() => setPickerOpen((v) => !v)}>
            🧩 Columns ({allColumns.length - hiddenKeys.size}/{allColumns.length})
          </button>
          {pickerOpen && (
            <>
              {/* Click-outside catcher — a plain fixed overlay under the dropdown, same trick used elsewhere in this app for dropdown menus. */}
              <div className="fixed inset-0 z-10" onClick={() => setPickerOpen(false)} />
              <div className="absolute left-0 z-20 mt-1 max-h-72 w-56 overflow-y-auto rounded-lg border border-slate-200 bg-white p-2 shadow-lg">
                <p className="mb-1 px-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                  Show columns
                </p>
                {allColumns.map((c) => (
                  <label
                    key={c.key}
                    className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs text-slate-700 hover:bg-slate-50"
                  >
                    <input
                      type="checkbox"
                      checked={!hiddenKeys.has(c.key)}
                      onChange={() => onToggleColumn(c.key)}
                      className="h-3.5 w-3.5 rounded border-slate-300"
                    />
                    {c.label}
                  </label>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      <button
        type="button"
        className={btnClass}
        disabled={!rows.length || downloading}
        onClick={() =>
          runSafely(async () => {
            const dataRows = await resolveRows();
            downloadCSV(filenameBase, exportColumns, fileRowsFor(dataRows));
          })
        }
      >
        ⬇️ CSV
      </button>
      <button
        type="button"
        className={btnClass}
        disabled={!rows.length || downloading}
        onClick={() =>
          runSafely(async () => {
            const dataRows = await resolveRows();
            await downloadXLSX(filenameBase, title, exportColumns, fileRowsFor(dataRows));
          })
        }
      >
        {downloading ? "⏳ Preparing…" : "⬇️ Excel"}
      </button>
      <button
        type="button"
        className={btnClass}
        disabled={!rows.length || downloading}
        onClick={() =>
          runSafely(async () => {
            const dataRows = await resolveRows();
            downloadDoc(filenameBase, title, exportColumns, fileRowsFor(dataRows));
          })
        }
      >
        ⬇️ Word
      </button>
      {printAreaId && (
        <button
          type="button"
          className={btnClass}
          onClick={() => printDocument({ areaId: printAreaId, orientation: "auto" })}
          title="Prints / saves this report on A4 — landscape is picked automatically for wide tables"
        >
          🖨️ PDF / Print
        </button>
      )}
      {pdfButtons}
      {progress && <span className="text-xs font-medium text-amber-700">{progress}</span>}
      {notice && <span className="text-xs text-slate-400">{notice}</span>}
    </div>
  );
}
