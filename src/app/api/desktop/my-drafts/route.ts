// GET /api/desktop/my-drafts?date=YYYY-MM-DD (or from/to)
import { NextResponse } from "next/server";
import { authenticateEmployee } from "@/lib/desktop-tracker/auth";
import { jsonError } from "@/lib/desktop-tracker/http";
import { getDraftsForEmployee, mapDraftForApi } from "@/lib/desktop-tracker/service";
import { addDaysToDateStr, todayIST } from "@/lib/attendance/ist-date";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(request: Request) {
  const auth = await authenticateEmployee(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);

  const url = new URL(request.url);
  const today = todayIST();
  const date = url.searchParams.get("date");
  const fromParam = url.searchParams.get("from");
  const toParam = url.searchParams.get("to");

  let from = today;
  let to = today;
  if (date && DATE_RE.test(date)) from = to = date;
  else {
    if (fromParam && DATE_RE.test(fromParam)) from = fromParam;
    if (toParam && DATE_RE.test(toParam)) to = toParam;
  }
  if (to > today || from > to) return jsonError("Invalid date range.", 400);
  if (from < addDaysToDateStr(today, -90)) from = addDaysToDateStr(today, -90);

  const drafts = await getDraftsForEmployee(auth.employeeId, from, to);
  return NextResponse.json({ ok: true, from, to, drafts: drafts.map(mapDraftForApi) });
}
