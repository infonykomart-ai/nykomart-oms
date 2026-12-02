import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Development-only: the hosted preview serves the app from a per-workspace
  // *.e2b.app origin, which Next otherwise blocks from loading dev assets
  // ("Blocked cross-origin request to Next.js dev resource") — the page then
  // renders unstyled/broken. Production hosts are unaffected by this list.
  // 2026-11-30 — the local Desktop preview opens http://127.0.0.1:<port>,
  // which was blocked the same way: the page rendered but never hydrated, so
  // the search box and buttons silently did nothing.
  allowedDevOrigins: ["*.e2b.app", "127.0.0.1"],
  // pdfjs-dist (courier-bill PDF parsing, src/lib/courier-bills/pdf-layout.ts)
  // must NOT be webpack-bundled — its legacy Node build does its own runtime
  // conditional requires that break under bundling. Left external, Node
  // requires it natively at runtime, same as it works under plain `node`.
  serverExternalPackages: ["pdfjs-dist", "@napi-rs/canvas"],
  // pdfjs-dist's main module loads pdf.worker.mjs itself via a runtime-
  // computed path (not a literal import), so Next's output file tracer
  // can't discover it and leaves it out of the deployed function bundle —
  // surfaced on Vercel as "Cannot find module '.../pdf.worker.mjs'" even
  // though pdf.mjs itself loads fine. Force it into the bundle explicitly.
  // 2026-09-02: order-whatsapp-image/route.ts reads 2 .ttf files from
  // src/lib/fonts/ at request time via fs.readFileSync (see that route's
  // header comment — @napi-rs/canvas font registration, fontconfig-free
  // text rendering). Next's output tracer follows literal `import`s, not
  // a runtime-computed fs path, so — same reasoning as the pdf.worker.mjs
  // entry above — it has to be listed explicitly or Vercel deploys the
  // function without the fonts and every glyph silently goes missing
  // again.
  outputFileTracingIncludes: {
    "/dashboard/documents": ["./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"],
    "/api/order-whatsapp-image": ["./src/lib/fonts/*.ttf"],
  },
  // 2026-08-14: Direct Messaging (src/app/dashboard/messages) lets an
  // employee attach one file/image per message via a Server Action —
  // Next's default Server Action body-size cap is 1MB, too small for a
  // real photo. Raised to 10MB (matches the server-side check in
  // sendMessage() in messages/actions.ts — keep both in sync if changed).
  experimental: {
    serverActions: {
      bodySizeLimit: "10mb",
    },
  },
  // 2026-11-04 (security audit) — baseline response headers for every route.
  // These are the OWASP-recommended defaults the app was missing entirely:
  // MIME sniffing off, clickjacking blocked outside our own origin (the app
  // previews its own dashboard pages in same-origin iframes — see proxy.ts's
  // ?embed=1 handler — so SAMEORIGIN, not DENY), referrer trimmed on
  // cross-origin hops (tokens can appear in URLs on the vendor agreement
  // page), and browser features the OMS never uses switched off.
  // A full Content-Security-Policy is deliberately NOT set here: it needs a
  // per-request nonce, so it lives in src/proxy.ts (2026-11-27, audit 3.11) and
  // ships as Content-Security-Policy-Report-Only first — violations go to
  // /api/csp-report, and the same policy is switched to enforcing only once
  // those reports are clean. See SECURITY.md.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-DNS-Prefetch-Control", value: "off" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
