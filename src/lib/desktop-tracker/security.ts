import { createHash, randomBytes } from "node:crypto";

/** Device credentials are stored only as a SHA-256 hash (like biometric tokens). */
export function hashDeviceToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateDeviceToken(): string {
  return `nkd_${randomBytes(32).toString("base64url")}`;
}

export function bearerToken(request: Request): string {
  const auth = request.headers.get("authorization") ?? "";
  return auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
}
