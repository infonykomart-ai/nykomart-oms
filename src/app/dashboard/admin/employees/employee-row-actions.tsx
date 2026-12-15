"use client";

import { useActionState, useEffect, useState, useTransition } from "react";
import { changeEmployeeRole, deleteEmployee, setEmployeeActive, resetEmployeePassword, type SimpleActionState } from "./actions";
import { EmployeeDetailsForm, type EmployeeDetails } from "./employee-details-form";
import { EmployeeStoreAccessForm } from "./employee-store-access-form";
import type { StoreAccessGrant } from "./store-access-expiry";
import { EmployeeDocumentsPanel, type EmployeeDocumentRow } from "./employee-documents-panel";

const initialResetState: SimpleActionState = { error: null, success: false };

export function EmployeeRowActions({
  employeeId,
  employeeName,
  active,
  details,
  roleId,
  roles,
  stores,
  currentAccess,
  today,
  companies,
  companyAccess,
  reportsToOptions,
  departments,
  documents,
}: {
  employeeId: string;
  employeeName: string;
  active: boolean;
  details: EmployeeDetails;
  // 2026-09-15 — role change: current role id + the full role list, so the
  // admin can move any employee to a different role right from the row.
  roleId: string;
  roles: { id: string; name: string }[];
  stores: { id: string; name: string; company_id: string }[];
  currentAccess: StoreAccessGrant[];
  today: string;
  // 2026-10-13 — "puri trah se edit": ALL companies (home-company select
  // must render an inactive current company too) + this employee's
  // current employee_company_access rows for the checkboxes.
  companies: { id: string; name: string; active: boolean }[];
  companyAccess: string[];
  // ALL other employees / ALL departments, company_id included — the Edit
  // Details form re-filters them live when the home company changes
  // (self already excluded by the caller).
  reportsToOptions: { id: string; name: string; company_id: string }[];
  departments: { id: string; name: string; company_id: string }[];
  documents: EmployeeDocumentRow[];
}) {
  const [isPending, startTransition] = useTransition();
  const [resetOpen, setResetOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [storeAccessOpen, setStoreAccessOpen] = useState(false);
  const [documentsOpen, setDocumentsOpen] = useState(false);
  // 2026-09-15 — "agar kisi employe ka role change karenge to kaha se
  // karenge abhi to koi option nahi hai": inline role <select> per row.
  // Until now a role could only be chosen while CREATING the login.
  const [roleError, setRoleError] = useState<string | null>(null);
  const [roleSaved, setRoleSaved] = useState(false);
  // 2026-10-13 — 🗑 delete: surfaced errors are the WHOLE feedback path
  // here (FK-linked history, last-admin lockout…), unlike a silent no-op.
  const [deleteError, setDeleteError] = useState<string | null>(null);

  function onRoleChange(newRoleId: string) {
    if (!newRoleId || newRoleId === roleId) return;
    setRoleError(null);
    setRoleSaved(false);
    startTransition(async () => {
      const result = await changeEmployeeRole(employeeId, newRoleId);
      if (result.error) {
        setRoleError(result.error);
      } else {
        setRoleSaved(true);
        // Nudge the server-rendered row so the Role/Company cell refreshes.
        setTimeout(() => window.location.reload(), 600);
      }
    });
  }

  return (
    <div>
      {/* Role changer — compact select, sits first so it reads as the row's
          primary admin control. Server-side guards (self-demote, last
          admin) return errors that surface right here. */}
      <div className="mb-2 flex flex-wrap items-center justify-end gap-1.5">
        <select
          aria-label={`Role for ${employeeName}`}
          value={roleId}
          disabled={isPending}
          onChange={(e) => onRoleChange(e.target.value)}
          className="max-w-[11rem] rounded-lg border border-violet-200 bg-violet-50 px-2 py-1 text-xs font-medium text-violet-700 outline-none transition hover:border-violet-400 focus:border-violet-500 disabled:opacity-60"
        >
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
        {isPending && <span className="text-xs text-slate-400">saving…</span>}
        {roleSaved && <span className="text-xs text-green-700">✓ Role updated</span>}
        {roleError && <span className="text-xs text-red-700">{roleError}</span>}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          disabled={isPending}
          onClick={() =>
            startTransition(async () => {
              await setEmployeeActive(employeeId, !active);
            })
          }
          className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition disabled:opacity-60 ${
            active
              ? "border-red-200 bg-red-50 text-red-700 hover:bg-red-100"
              : "border-green-200 bg-green-50 text-green-700 hover:bg-green-100"
          }`}
        >
          {active ? "Deactivate" : "Activate"}
        </button>
        <button
          type="button"
          onClick={() => setDetailsOpen((v) => !v)}
          className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-700 hover:bg-amber-100"
        >
          Edit Details
        </button>
        <button
          type="button"
          onClick={() => setStoreAccessOpen((v) => !v)}
          className="rounded-lg border border-teal-200 bg-teal-50 px-2.5 py-1 text-xs font-medium text-teal-700 hover:bg-teal-100"
        >
          Store Access
        </button>
        <button
          type="button"
          onClick={() => setDocumentsOpen((v) => !v)}
          className="rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-700 hover:bg-sky-100"
        >
          Documents{documents.length > 0 ? ` (${documents.length})` : ""}
        </button>
        <button
          type="button"
          onClick={() => setResetOpen((v) => !v)}
          className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100"
        >
          Password Reset
        </button>
        <button
          type="button"
          disabled={isPending}
          onClick={() => {
            const okToDelete = window.confirm(
              `Permanently delete ${employeeName}'s entry?\n\nThis cannot be undone. Employees with linked history (attendance, orders, salary…) cannot be deleted — Deactivate them instead.`
            );
            if (!okToDelete) return;
            setDeleteError(null);
            startTransition(async () => {
              const result = await deleteEmployee(employeeId);
              if (result.error) setDeleteError(result.error);
            });
          }}
          className="rounded-lg border border-rose-300 bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-60"
        >
          Delete
        </button>
      </div>
      {deleteError && <p className="mt-1.5 text-right text-xs font-medium text-rose-700">{deleteError}</p>}
      {resetOpen && <ResetPasswordInline employeeId={employeeId} onDone={() => setResetOpen(false)} />}
      {detailsOpen && (
        <EmployeeDetailsForm
          employee={details}
          companies={companies}
          companyAccess={companyAccess}
          reportsToOptions={reportsToOptions}
          departments={departments}
          onDone={() => setDetailsOpen(false)}
        />
      )}
      {storeAccessOpen && (
        <EmployeeStoreAccessForm
          employeeId={employeeId}
          stores={stores}
          currentAccess={currentAccess}
          today={today}
          onDone={() => setStoreAccessOpen(false)}
        />
      )}
      {documentsOpen && (
        <EmployeeDocumentsPanel employeeId={employeeId} documents={documents} onDone={() => setDocumentsOpen(false)} />
      )}
    </div>
  );
}

function ResetPasswordInline({ employeeId, onDone }: { employeeId: string; onDone: () => void }) {
  const [state, formAction, pending] = useActionState(resetEmployeePassword, initialResetState);

  useEffect(() => {
    if (state.success) {
      const t = setTimeout(onDone, 1200);
      return () => clearTimeout(t);
    }
  }, [state.success, onDone]);

  return (
    <form action={formAction} className="flex w-full items-center gap-2 pt-1">
      <input type="hidden" name="employee_id" value={employeeId} />
      <input
        name="password"
        minLength={8}
        required
        placeholder="New password (8+ characters)"
        className="w-40 rounded-lg border border-slate-300 px-2 py-1 text-xs outline-none focus:border-amber-500"
      />
      <button
        type="submit"
        disabled={pending}
        className="rounded-lg bg-amber-500 px-2.5 py-1 text-xs font-semibold text-white hover:bg-amber-600 disabled:opacity-60"
      >
        Save
      </button>
      {state.success && <span className="text-xs text-green-700">✓ Updated</span>}
      {state.error && <span className="text-xs text-red-700">{state.error}</span>}
    </form>
  );
}
