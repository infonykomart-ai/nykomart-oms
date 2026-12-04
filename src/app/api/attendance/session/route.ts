// 2026-12-04a (Phase 5) — work-session heartbeat endpoint.
//
// Deliberately tiny, same shape as the page-view beacon: authenticate from the
// session cookie (never trust the body), check same-origin (this writes), then
// call ONE RPC. The employee id always comes from the session, so a forged
// request can only move the caller's own session.
//
// Events: "start" (once per tab), "heartbeat" (every HEARTBEAT_SECONDS while
// visible) and "end" (the logout click). A missing heartbeat is by design not
// an error: close_stale_work_sessions() ends the session at its LAST seen
// moment, so silence can never be credited as work.
import { NextResponse } from "next/server";
import { getAuthedEmployee } from "@/lib/auth/require-capability";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";

const EVENTS = new Set(["start", "heartbeat", "end"]);

export async function POST(request: Request) {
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

  let body: { event?: unknown; sessionKey?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const event = typeof body.event === "string" ? body.event.trim() : "";
  if (!EVENTS.has(event)) {
    return NextResponse.json({ error: "Unknown event." }, { status: 400 });
  }

  const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey.trim() : "";
  if (!sessionKey || sessionKey.length > 80) {
    return NextResponse.json({ error: "Invalid session key." }, { status: 400 });
  }

  // employee_work_sessions and its RPCs are not in the generated Database
  // types yet (same reason the activity tables use this factory).
  const supabase = createServiceRoleClientUnchecked();
  const base = { p_employee_id: employee.id, p_session_key: sessionKey };

  if (event === "start") {
    const { error } = await supabase.rpc("start_work_session", {
      ...base,
      p_company_id: employee.currentCompanyId,
    });
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }

  if (event === "heartbeat") {
    const { error } = await supabase.rpc("touch_work_session", base);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }

  // "end" is the explicit logout; the reason is fixed here, never taken from
  // the browser.
  const { error } = await supabase.rpc("end_work_session", {
    ...base,
    p_reason: "logout",
  });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
