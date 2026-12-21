import type { ReactNode } from "react";
import { connection } from "next/server";

// 2026-12-21 — /login and /login/verify-2fa are client pages that Next used to
// prerender at build time. A prerendered page has no request, so the CSP nonce
// from src/proxy.ts cannot be stamped on its scripts; the report-only policy
// then flagged every chunk and inline script as a violation, flooding the
// Error Tab (5400+ rows). Awaiting the request keeps these pages dynamic so
// the nonce is applied.
export default async function LoginLayout({ children }: { children: ReactNode }) {
  await connection();
  return children;
}
