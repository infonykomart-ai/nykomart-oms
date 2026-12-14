// 2026-12-14 — "Meta capability hai par ek bhi store nahi" banner.
// Meta Ads tabs show a login ONLY the stores ticked for it under Store Access,
// so a login with Meta capability and no store would land on an empty Meta
// screen. This banner names those logins on Admin → Employees; the fix is the
// Store Access picker under each row's Actions (or the Ad Spend banner above
// when that login also lacks Ad Spend stores).
export function MetaStoreWarning({ employees }: { employees: { id: string; name: string }[] }) {
  if (employees.length === 0) return null;

  return (
    <div className="mt-3 rounded-xl border border-amber-300 bg-amber-50 p-4">
      <div className="flex items-start gap-3">
        <span className="text-lg leading-none" aria-hidden>
          ⚠️
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-amber-900">
            {employees.length} login{employees.length === 1 ? "" : "s"} have Meta Ads access but no store assigned
          </h2>
          <p className="mt-1 text-xs text-amber-800">
            The Meta Ads tabs show a login only the stores ticked for it. These people will see an empty Meta screen
            until at least one store is assigned.
          </p>
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {employees.map((e) => (
              <li
                key={e.id}
                className="rounded-full border border-amber-300 bg-white px-2.5 py-0.5 text-xs font-medium text-amber-900"
              >
                {e.name}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-amber-700">
            To fix: open the employee&apos;s Actions → Store Access and tick a store. Roles with the complete-report
            capability (MD/Admin/Finance/Higher Authority) already see every store and are not listed.
          </p>
        </div>
      </div>
    </div>
  );
}
