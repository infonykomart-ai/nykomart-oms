// PATCH /api/work-tracer/blocks/[id] — confirm, correct, reject or unassign
// the employee's own work block. Identity is resolved server-side.
import { NextResponse } from "next/server";
import { authenticateEmployee } from "@/lib/desktop-tracker/auth";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";
import { confirmOrCorrectWorkBlock } from "@/lib/work-tracer/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTIONS = new Set(["confirm", "correct", "reject", "unassign"]);

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await authenticateEmployee(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);
  const { id } = await context.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return jsonError("Invalid work block id.", 400);

  const parsed = await readJsonBody(request, 8_000);
  if (!parsed.ok) return parsed.response;
  const action = String(parsed.body.action ?? "confirm");
  if (!ACTIONS.has(action)) return jsonError("Unknown action.", 400);
  const rawCorrection = parsed.body.correction;
  const correction = rawCorrection && typeof rawCorrection === "object" && !Array.isArray(rawCorrection)
    ? (rawCorrection as Record<string, unknown>)
    : {};
  const skus = Array.isArray(correction.skus)
    ? correction.skus.filter((s): s is string => typeof s === "string").slice(0, 100)
    : null;

  const result = await confirmOrCorrectWorkBlock({
    blockId: id,
    employeeId: auth.employeeId,
    action: action as "confirm" | "correct" | "reject" | "unassign",
    correction: {
      category: typeof correction.category === "string" ? correction.category : null,
      portal: typeof correction.portal === "string" ? correction.portal : undefined,
      store: typeof correction.store === "string" ? correction.store : undefined,
      skus,
      note: typeof correction.note === "string" ? correction.note : null,
    },
  });
  if (!result.ok) {
    const status = result.error === "Work block not found." ? 404 : result.error === "Not your work block." ? 403 : 400;
    return jsonError(result.error, status);
  }
  return NextResponse.json({ ok: true, block: result.block });
}
