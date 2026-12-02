// 2026-12-02 — "EMPLOYEE KI DAILY REPORT LONG NAHI HOKAR SHORT HO".
//
// A daily work log line is a summary of the day, not the whole task record.
// Auto-generated tasks now carry the party and the amount (e.g. "Purchase bill
// 06 · M/s RUKSAR BANO · ₹17,220.00 is awaiting finance approval"), and copying
// that verbatim made every report line run to two or three lines. The full text
// stays on the task and in the stored row — this only shortens what the report
// prints, so nothing is lost and the report reads as a list of one-liners.
export const REPORT_TEXT_MAX = 90;

export function shortReportText(text: string | null | undefined, max = REPORT_TEXT_MAX): string {
  if (!text) return "—";
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "—";
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}
