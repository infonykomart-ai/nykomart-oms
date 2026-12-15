import { NextResponse } from "next/server";
import { MAX_EVENT_PAYLOAD_CHARS } from "./types";

export function jsonError(error: string, status: number, extra?: Record<string, unknown>) {
  return NextResponse.json({ ok: false, error, ...extra }, { status });
}

export async function readJsonBody(
  request: Request,
  maxChars = MAX_EVENT_PAYLOAD_CHARS
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: NextResponse }> {
  const len = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(len) && len > maxChars) {
    return { ok: false, response: jsonError("Payload too large.", 413) };
  }
  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: jsonError("Could not read request body.", 400) };
  }
  if (text.length > maxChars) {
    return { ok: false, response: jsonError("Payload too large.", 413) };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, response: jsonError("Invalid JSON body.", 400) };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, response: jsonError("Invalid JSON body.", 400) };
  }
}
