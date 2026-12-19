// 2026-12-15 — Windows Work Tracker drafts for today. These are suggestions
// built from desktop activity (metadata only). They are added automatically
// to the daily report when the employee presses Submit report below, in the
// same existing remarks — the employee only needs to Edit or Exclude a line
// that is wrong. Nothing is submitted by itself.
import { updateMyDesktopDraft } from "./desktop-draft-actions";

export type DesktopDraftRow = {
  id: string;
  title: string;
  generated_description: string;
  employee_description: string | null;
  suggested_duration_minutes: number;
  status: string;
};

const STATUS_BADGE: Record<string, string> = {
  draft: "bg-slate-100 text-slate-600",
  accepted: "bg-emerald-100 text-emerald-700",
  edited: "bg-sky-100 text-sky-700",
  excluded: "bg-red-50 text-red-600",
};

export function DesktopDraftsPanel({ drafts }: { drafts: DesktopDraftRow[] }) {
  if (drafts.length === 0) return null;
  return (
    <div className="mt-4 rounded-lg border border-indigo-200 bg-indigo-50/50 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-slate-800">Desktop work drafts (Windows Work Tracker)</div>
          <p className="mt-0.5 text-xs text-slate-500">
            Ye lines approved folder, website and application activity se bani hain. Work Type, Description, Time Consumed aur status <strong>Completed</strong> already Daily Work Report rows me bhar diya gaya hai.
            Sirf galat line ko Exclude ya Edit karo, phir neeche <strong>Submit report</strong> dabao — kuch type karne ki zaroorat nahi.
          </p>
        </div>
      </div>
      <div className="mt-3 space-y-2">
        {drafts.map((d) => (
          <form key={d.id} action={updateMyDesktopDraft} className="rounded-lg border border-slate-200 bg-white p-3">
            <input type="hidden" name="draftId" value={d.id} />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-slate-800">
                {d.title}
                {d.suggested_duration_minutes > 0 && (
                  <span className="ml-2 font-normal text-slate-500">~{d.suggested_duration_minutes} min suggested</span>
                )}
              </div>
              <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_BADGE[d.status] ?? STATUS_BADGE.draft}`}>
                {d.status}
              </span>
            </div>
            <textarea
              name="description"
              defaultValue={d.employee_description || d.generated_description}
              rows={2}
              maxLength={2000}
              className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 outline-none focus:border-indigo-400"
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="submit"
                name="action"
                value="save"
                className="rounded-md bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800"
              >
                Save edit
              </button>
              <button
                type="submit"
                name="action"
                value="accept"
                className="rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500"
              >
                Accept
              </button>
              {d.status === "excluded" ? (
                <button
                  type="submit"
                  name="action"
                  value="restore"
                  className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Restore
                </button>
              ) : (
                <button
                  type="submit"
                  name="action"
                  value="exclude"
                  className="rounded-md border border-red-200 px-2.5 py-1 text-xs font-medium text-red-600 hover:bg-red-50"
                >
                  Exclude
                </button>
              )}
            </div>
          </form>
        ))}
      </div>
    </div>
  );
}
