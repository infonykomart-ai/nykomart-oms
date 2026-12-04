// 2026-12-04d — the submitted Daily Work Report correction window, as one
// small pure module.
//
// The DATABASE is the authority (update_submitted_daily_log() /
// delete_submitted_daily_log() measure the window from the row's own
// submitted_at), so this never decides whether a change is allowed — it only
// decides whether the UI offers the buttons and when the server's refusal
// should read as "the window closed". A browser clock can therefore at worst
// hide a button, never widen the window.

export const REPORT_EDIT_WINDOW_HOURS = 48;

/** The moment a report's correction window closes, in epoch ms (null if unknown). */
export function reportEditDeadlineMs(submittedAt: string | null): number | null {
  if (!submittedAt) return null;
  const ms = Date.parse(submittedAt);
  if (Number.isNaN(ms)) return null;
  return ms + REPORT_EDIT_WINDOW_HOURS * 60 * 60 * 1000;
}

/** True while a submitted report may still be corrected or deleted. */
export function canCorrectSubmittedReport(submittedAt: string | null, nowMs: number): boolean {
  const deadline = reportEditDeadlineMs(submittedAt);
  return deadline !== null && nowMs <= deadline;
}

/** Human sentence for the window, so the row explains itself. */
export function reportWindowLabel(submittedAt: string | null): string {
  return submittedAt
    ? `submitted ${REPORT_EDIT_WINDOW_HOURS}h window`
    : `${REPORT_EDIT_WINDOW_HOURS}h window`;
}
