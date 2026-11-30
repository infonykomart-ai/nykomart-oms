// 2026-11-30 — "baki dashboard list pages bhi Supabase query errors chup-chaap
// kha rahe hain": a page that only reads `data` from its Supabase query turns a
// failed request (missing key, RLS/auth problem, a column the database hasn't
// got yet, a malformed PostgREST filter) into an ordinary empty table — which
// reads exactly like "there is nothing here". Every list page now renders this
// banner when its query came back with an error.

export type QueryErrorLike = { message: string; code?: string | null } | null | undefined;

export function QueryErrorBanner({ error, what }: { error: QueryErrorLike; what: string }) {
  if (!error) return null;
  return (
    <div className="mb-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
      <strong>{what} could not be loaded from the database.</strong> {error.message}
      {error.code ? ` (${error.code})` : ""}
    </div>
  );
}
