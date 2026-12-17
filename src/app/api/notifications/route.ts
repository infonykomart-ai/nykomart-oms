// GET /api/notifications — the signed-in employee's notification center data.
// Used by the header bell to refresh unread counts and recent notifications.
import { NextResponse } from "next/server";
import { getAuthedEmployee, UnauthorizedError } from "@/lib/auth/require-capability";
import { getNotificationCenterData, getNotificationSettings } from "@/lib/notifications/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const employee = await getAuthedEmployee();
    const [center, settings] = await Promise.all([
      getNotificationCenterData(employee.id),
      getNotificationSettings(employee.id),
    ]);
    return NextResponse.json({ ok: true, ...center, settings });
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      return NextResponse.json({ ok: false, error: "Sign in required." }, { status: 401 });
    }
    return NextResponse.json({ ok: false, error: "Could not load notifications." }, { status: 500 });
  }
}
