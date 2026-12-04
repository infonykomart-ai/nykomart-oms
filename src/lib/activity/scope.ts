// 2026-12-04c (Phase 7) — who may see which activity rows.
//
// The Phase 1 plan's Phase 7 gate: "Employee sees only their own data; admin
// filters (employee/date/department/module/task type/status) return correct
// rows; exports match the screen".
//
// Two rules are structural rather than remembered:
//
//   1. COMPANY SCOPE ALWAYS APPLIES. Every normalised query carries the
//      caller's company ids, so no filter — including an employee id typed
//      into the URL — can widen it to another company.
//   2. THE FILE IS THE SCREEN. The page and the CSV export both call
//      normalizeActivityQuery() with the same query string, so they cannot
//      describe different rows; sameActivityQuery() is what a test compares.
//
// The employee view is the same function with the employee id FORCED to the
// signed-in employee, so an employee id in the URL is overwritten, never
// trusted (employeeActivityQuery below).

export const ACTIVITY_ROW_LIMIT = 300;
export const EMPLOYEE_ROW_LIMIT = 100;

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 80;

export type ActivityFilterInput = {
  from?: string;
  to?: string;
  employee?: string;
  // 2026-12-04d — department filter: a department is NOT a column on the
  // activity table (it belongs to the employee), so the caller resolves it to
  // that department's employees on the caller's own company scope and the
  // query narrows to those ids. It narrows, never widens: the company scope
  // below still applies unchanged.
  department?: string;
  module?: string;
  action?: string;
};

export type ActivityQuery = {
  companyIds: string[];
  /** Only this employee's rows, or null for everyone the caller may see. */
  employeeId: string | null;
  /** Only rows of employees in this department, or null for all. */
  departmentId: string | null;
  module: string;
  action: string;
  from: string;
  to: string;
  limit: number;
};

function text(value: string | undefined, max: number = MAX_TEXT): string {
  return String(value ?? "").trim().slice(0, max);
}

function date(value: string | undefined, fallback: string): string {
  const raw = text(value, 10);
  return DATE_SHAPE.test(raw) ? raw : fallback;
}

function uuidish(value: string | undefined): string | null {
  const raw = text(value, 36);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw) ? raw : null;
}

/**
 * One normalisation for the admin screen, its CSV export and the employee
 * view. `companyIds` is never empty-by-default: it is the caller's own scope
 * and is copied unchanged into every query this returns.
 */
export function normalizeActivityQuery(
  input: ActivityFilterInput,
  options: { companyIds: string[]; today: string; limit?: number }
): ActivityQuery {
  const today = date(options.today, options.today);
  const from = date(input.from, today);
  const toRaw = date(input.to, today);
  // A reversed range is not an error, it is the same one day: the screen must
  // never silently show nothing for a typo.
  const to = toRaw < from ? from : toRaw;

  return {
    companyIds: [...new Set((options.companyIds ?? []).filter(Boolean))],
    employeeId: uuidish(input.employee),
    departmentId: uuidish(input.department),
    module: text(input.module),
    action: text(input.action).replace(/[%_]/g, ""),
    from,
    to,
    limit: options.limit ?? ACTIVITY_ROW_LIMIT,
  };
}

/**
 * The employee's own view: identical normalisation, but the employee id is
 * whatever was passed as `employeeId` (the signed-in employee), never the
 * value in the URL. Nothing else here can be widened from a query string.
 */
export function employeeActivityQuery(
  input: ActivityFilterInput,
  options: { employeeId: string; companyIds: string[]; today: string; limit?: number }
): ActivityQuery {
  return {
    ...normalizeActivityQuery(input, {
      companyIds: options.companyIds,
      today: options.today,
      // An employee sees a shorter page than an admin export on purpose: the
      // same rows, just fewer of them on screen.
      limit: options.limit ?? EMPLOYEE_ROW_LIMIT,
    }),
    employeeId: options.employeeId,
  };
}

/** True when two queries describe exactly the same rows (the export check). */
export function sameActivityQuery(a: ActivityQuery, b: ActivityQuery): boolean {
  return (
    a.from === b.from &&
    a.to === b.to &&
    a.employeeId === b.employeeId &&
    a.departmentId === b.departmentId &&
    a.module === b.module &&
    a.action === b.action &&
    a.limit === b.limit &&
    a.companyIds.length === b.companyIds.length &&
    a.companyIds.every((id, index) => id === b.companyIds[index])
  );
}

/** The query string the CSV link carries — the same parameters the page read. */
export function exportQueryString(query: ActivityQuery): string {
  const params = new URLSearchParams({ from: query.from, to: query.to });
  if (query.employeeId) params.set("employee", query.employeeId);
  if (query.departmentId) params.set("department", query.departmentId);
  if (query.module) params.set("module", query.module);
  if (query.action) params.set("action", query.action);
  return params.toString();
}
