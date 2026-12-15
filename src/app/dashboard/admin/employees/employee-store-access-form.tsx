"use client";

import { useActionState, useEffect } from "react";
import { updateEmployeeStoreAccess, type SimpleActionState } from "./actions";
import { isStoreGrantActive, type StoreAccessGrant } from "./store-access-expiry";

const initialState: SimpleActionState = { error: null, success: false };

// "Store Access" inline panel — assigns/edits which store(s) an EXISTING
// employee is scoped to for the Store Ad Spend module (2026-08-08 ask: "AD
// SPEND VALI JO ENTRY HAI VO SIRF UTNI HI ENTRY DIKHNI CHAHIYE JIS BANDE KO
// JIS STORE PAR KAAM KAR RAHA HAI"). Same toggle-from-EmployeeRowActions
// pattern as the existing "Edit Details" / "Password Reset" panels. The 15
// employees created before this existed all need this backfilled here,
// same as the Employee Master fields did in the 2026-08-07 round.
export function EmployeeStoreAccessForm({
  employeeId,
  stores,
  currentAccess,
  today,
  onDone,
}: {
  employeeId: string;
  stores: { id: string; name: string; company_id: string }[];
  currentAccess: StoreAccessGrant[];
  today: string;
  onDone: () => void;
}) {
  const [state, formAction, pending] = useActionState(updateEmployeeStoreAccess, initialState);
  const grantByStore = new Map(currentAccess.map((grant) => [grant.store_id, grant]));

  useEffect(() => {
    if (state.success) {
      const t = setTimeout(onDone, 1200);
      return () => clearTimeout(t);
    }
  }, [state.success, onDone]);

  return (
    <form action={formAction} className="mt-3 space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
      <input type="hidden" name="employee_id" value={employeeId} />
      {state.error && <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">{state.error}</p>}
      {state.success && <p className="rounded-lg bg-green-50 px-3 py-2 text-xs text-green-800">✓ Saved successfully.</p>}

      <p className="text-xs text-slate-500">
        Store Ad Spend shows a login ONLY the store(s) ticked here — never every store of the company. Leave every box
        unticked and that login sees no store at all. Finance/Higher Authority/MD/Admin and any login approved for the
        complete report (ad_spend_report_all) always see every store regardless.
      </p>

      <div className="flex flex-wrap gap-2">
        {stores.map((s) => {
          const grant = grantByStore.get(s.id);
          const active = grant ? isStoreGrantActive(grant, today) : false;
          return (
            <label key={s.id} className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-slate-700">
              <input
                type="checkbox"
                name="store_access"
                value={s.id}
                defaultChecked={active}
                className="rounded border-slate-300"
              />
              <span className="flex flex-col">
                <span>{s.name}</span>
                {grant && !grant.valid_until && <span className="text-[10px] text-slate-400">Permanent</span>}
                {grant?.valid_until && (
                  <span className={`text-[10px] font-medium ${active ? "text-amber-700" : "text-rose-600"}`}>
                    {active ? "Expires" : "Expired"} {grant.valid_until}
                  </span>
                )}
              </span>
            </label>
          );
        })}
        {stores.length === 0 && <p className="text-xs text-slate-400">No stores in this employee&apos;s companies yet.</p>}
      </div>

      {/* 2026-11-21 (round 2) — temporary access: a date here ends the grant
          automatically after that day. 2026-12-15 — blank now keeps each
          existing store's expiry instead of wiping it on save. */}
      <div className="space-y-2">
        <label className="block text-xs font-medium text-slate-500">
          New access expiry (optional)
          <input
            type="date"
            name="valid_until"
            className="mt-1 block rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-800"
          />
        </label>
        <label className="flex items-center gap-2 text-xs text-slate-600">
          <input type="checkbox" name="clear_expiry" value="1" className="rounded border-slate-300" />
          Remove expiry from ticked stores (make them permanent)
        </label>
        <p className="max-w-md text-[11px] text-slate-400">
          Blank = keep each ticked store&apos;s current expiry. A new date applies to all ticked stores. After the
          expiry day the login stops seeing that store without any manual change.
        </p>
      </div>

      <div className="flex gap-2">
        <button
          type="submit"
          disabled={pending}
          className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-white transition hover:bg-amber-600 disabled:opacity-60"
        >
          {pending ? "Saving..." : "Save"}
        </button>
        <button type="button" onClick={onDone} className="rounded-lg border border-slate-300 px-4 py-2 text-sm text-slate-600 hover:bg-slate-100">
          Cancel
        </button>
      </div>
    </form>
  );
}
