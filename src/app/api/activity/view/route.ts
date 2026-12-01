// 2026-12-02 — page-view beacon endpoint for the activity system (Phase 2).
//
// Deliberately tiny: authenticate from the session cookie (never trust the
// body), check same-origin (this is a mutation of the activity log), then
// write ONE event with enqueue=false — a page view needs no derived work yet,
// so it must not fill the outbox.
//
// Rate limiting is left to the client (one beacon per pathname per tab) plus
// this route's cheap path validation; a forged burst can only add view rows
// for the caller's own employee id, which is why this is safe without a
// token beyond the session.
import { NextResponse } from "next/server";
import { getAuthedEmployee } from "@/lib/auth/require-capability";
import { moduleForPath } from "@/lib/activity/registry";
import { recordActivityEvent } from "@/lib/activity/record";

export async function POST(request: Request) {
  // Same-origin only: blocks a third-party page from writing views for a
  // signed-in employee through a cross-site form/fetch.
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (origin && host) {
    try {
      if (new URL(origin).host !== host) {
        return NextResponse.json({ error: "Cross-origin request refused." }, { status: 403 });
      }
    } catch {
      return NextResponse.json({ error: "Bad origin." }, { status: 400 });
    }
  }

  let employee;
  try {
    employee = await getAuthedEmployee();
  } catch {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }

  let body: { path?: unknown; sessionKey?: unknown; viewedAt?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const path = typeof body.path === "string" ? body.path.trim() : "";
  if (!path.startsWith("/dashboard/") || path.length > 300 || path.includes("://")) {
    return NextResponse.json({ error: "Invalid path." }, { status: 400 });
  }

  const sessionKey = typeof body.sessionKey === "string" && body.sessionKey.length <= 80 ? body.sessionKey : null;
  const viewedAt =
    typeof body.viewedAt === "string" && !Number.isNaN(Date.parse(body.viewedAt)) ? body.viewedAt : new Date().toISOString();

  await recordActivityEvent({
    eventKey: crypto.randomUUID(),
    module: moduleForPath(path),
    actionCode: `${moduleForPath(path)}.view`,
    verb: "view",
    employeeId: employee.id,
    employeeName: employee.name,
    companyId: employee.currentCompanyId,
    pagePath: path,
    entityType: null,
    status: "completed",
    eventSource: "page_view",
    completedAt: viewedAt,
    durationSource: "none",
    sessionKey,
    enqueue: false,
    metadata: { kind: "page_view" },
  });

  return NextResponse.json({ ok: true });
}
