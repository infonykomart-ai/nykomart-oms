// GET  /api/desktop/notifications — actionable notifications for this device
// POST /api/desktop/notifications — report delivered/displayed/acknowledged/read
//
// Device credential only. Employee identity is resolved from the device row,
// never from the request body. Delivery state is monotonic: delivered never
// marks read, acknowledged never marks the task complete.
import { NextResponse } from "next/server";
import { authenticateDevice } from "@/lib/desktop-tracker/auth";
import { jsonError, readJsonBody } from "@/lib/desktop-tracker/http";
import {
  getPendingNotificationsForDevice,
  recordNotificationDelivery,
} from "@/lib/notifications/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTIONS = ["delivered", "displayed", "acknowledged", "read", "failed"] as const;
type DeliveryAction = (typeof ACTIONS)[number];

export async function GET(request: Request) {
  const auth = await authenticateDevice(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);
  const payload = await getPendingNotificationsForDevice(auth.device.employeeId, auth.device.companyId);
  return NextResponse.json({ ok: true, ...payload });
}

export async function POST(request: Request) {
  const auth = await authenticateDevice(request);
  if (!auth.ok) return jsonError(auth.error, auth.status);

  const parsed = await readJsonBody(request, 8_000);
  if (!parsed.ok) return parsed.response;
  const notificationId = String(parsed.body.notificationId || "");
  const action = String(parsed.body.action || "") as DeliveryAction;
  if (!notificationId) return jsonError("notificationId is required.", 400);
  if (!ACTIONS.includes(action)) return jsonError("Unknown notification action.", 400);

  const ok = await recordNotificationDelivery({
    notificationId,
    employeeId: auth.device.employeeId,
    deviceId: auth.device.deviceId,
    action,
    errorMessage: typeof parsed.body.errorMessage === "string" ? parsed.body.errorMessage.slice(0, 500) : null,
  });
  if (!ok) return jsonError("Notification not found.", 404);
  return NextResponse.json({ ok: true, serverTime: new Date().toISOString() });
}
