// PATCH /api/desktop/my-drafts/[id] — employee edits, accepts, excludes or
// restores their own generated draft item.
import { NextResponse } from "next/server";
import { authenticateEmployee } from "@/lib/desktop-tracker/auth";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";
import { getDraftForEmployeeById, updateDraftForEmployee } from "@/lib/desktop-tracker/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTIONS = new Set(["save", "accept", "exclude", "restore"]);

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await authenticateEmployee(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);
  const { id } = await context.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return jsonError("Invalid draft id.", 400);

  const parsed = await readJsonBody(request, 8_000);
  if (!parsed.ok) return parsed.response;
  const action = String(parsed.body.action ?? "save");
  if (!ACTIONS.has(action)) return jsonError("Unknown action.", 400);
  const description = typeof parsed.body.description === "string" ? parsed.body.description : undefined;

  const result = await updateDraftForEmployee({
    draftId: id,
    employeeId: auth.employeeId,
    action: action as "save" | "accept" | "exclude" | "restore",
    description,
  });
  if (!result.ok) return jsonError(result.error, result.error === "Draft not found." ? 404 : result.error === "Not your draft." ? 403 : 500);

  const draft = await getDraftForEmployeeById(auth.employeeId, id);
  return NextResponse.json({ ok: true, draft });
}
