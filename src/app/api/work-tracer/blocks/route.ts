// GET /api/work-tracer/blocks?date=YYYY-MM-DD — employee's unified work blocks.
// POST /api/work-tracer/blocks — employee adds manual offline work.
import { NextResponse } from "next/server";
import { authenticateEmployee } from "@/lib/desktop-tracker/auth";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";
import {
  addManualWorkBlock,
  getWorkBlocksForEmployee,
  rebuildWorkBlocksForDay,
} from "@/lib/work-tracer/service";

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
  const blocks = await getWorkBlocksForEmployee(auth.employeeId, date);
  return NextResponse.json({ ok: true, date, blocks });
}

export async function POST(request: Request) {
  const auth = await authenticateEmployee(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);
  const parsed = await readJsonBody(request, 8_000);
  if (!parsed.ok) return parsed.response;
  const date = validDate(typeof parsed.body.date === "string" ? parsed.body.date : null);
  const description = typeof parsed.body.description === "string" ? parsed.body.description : "";
  const durationMinutes = Number(parsed.body.durationMinutes);
  if (!date) return jsonError("date must be YYYY-MM-DD.", 400);
  if (!description.trim()) return jsonError("description is required.", 400);
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
    return jsonError("durationMinutes must be greater than 0.", 400);
  }
  const result = await addManualWorkBlock({
    employeeId: auth.employeeId,
    companyId: auth.companyId,
    date,
    category: typeof parsed.body.category === "string" ? parsed.body.category : "Other Work",
    portal: typeof parsed.body.portal === "string" ? parsed.body.portal : null,
    store: typeof parsed.body.store === "string" ? parsed.body.store : null,
    description,
    durationMinutes,
  });
  if (!result.ok) return jsonError(result.error, 400);
  const blocks = await getWorkBlocksForEmployee(auth.employeeId, date);
  return NextResponse.json({ ok: true, id: result.id, blocks });
}
