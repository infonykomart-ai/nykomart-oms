// GET /api/work-tracer/report?date=YYYY-MM-DD — product-wise work report
// merging desktop evidence (folders, files, websites, apps) with the OMS
// Daily Work Report core fields and assigned tasks.
import { NextResponse } from "next/server";
import { authenticateEmployee } from "@/lib/desktop-tracker/auth";
import { jsonError } from "@/lib/desktop-tracker/http";
import { getWorkReportForEmployee, rebuildWorkBlocksForDay } from "@/lib/work-tracer/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function validDate(value: string | null): string | null {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

export async function GET(request: Request) {
  const auth = await authenticateEmployee(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);
  const url = new URL(request.url);
  const date = validDate(url.searchParams.get("date"));
  if (!date) return jsonError("date must be YYYY-MM-DD.", 400);
  if (url.searchParams.get("rebuild") === "1") {
    await rebuildWorkBlocksForDay(auth.employeeId, auth.companyId, date);
  }
  const report = await getWorkReportForEmployee(auth.employeeId, auth.companyId, date);
  return NextResponse.json({ ok: true, date, report });
}
