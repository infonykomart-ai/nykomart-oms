// Writes latest.json next to the signed installer in Supabase Storage.
// The desktop app reads this file to offer auto-updates.
//
// Usage (from repo root, with .env.local):
//   node --env-file=.env.local desktop-app/windows-tracker/scripts/upload-update-manifest.mjs --version 1.0.1
//
// Optional flags:
//   --min-required 1.0.0   older builds must update
//   --notes "Fixed login"  shown in the app update box
//   --mandatory            hide "Remind me later"
//
// The SHA-256 is computed from the installer file on disk and written into
// latest.json. The app refuses to run an installer whose hash differs.
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const trackerRoot = resolve(__dirname, "..");
const env = process.env;

const args = process.argv.slice(2);
function flag(name) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
}
const version = flag("version");
if (!version || !/^\d+\.\d+\.\d+$/.test(version) && !/^\d+\.\d+\.\d+\.\d+$/.test(version)) {
  console.error("Usage: --version 1.0.1 [--min-required 1.0.0] [--notes \"...\"] [--mandatory]");
  process.exit(1);
}

const url = env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  console.error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required (use --env-file=.env.local).");
  process.exit(1);
}

const BUCKET = "desktop-tracker";
const installerName = `NYKOMART-Work-Tracker-Setup-${version}.exe`;
const installerPath = join(trackerRoot, "installer", "output", installerName);
if (!existsSync(installerPath)) {
  console.error(`Installer not found: ${installerPath}`);
  console.error("Build it first: powershell -File desktop-app/windows-tracker/scripts/build-signed-installer.ps1");
  process.exit(1);
}

const bytes = readFileSync(installerPath);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const manifest = {
  latestVersion: version,
  minRequiredVersion: flag("min-required"),
  downloadUrl: `${url.replace(/\/+$/, "")}/storage/v1/object/public/${BUCKET}/${installerName}`,
  sha256,
  releaseNotes: flag("notes"),
  mandatory: args.includes("--mandatory"),
  publishedAt: new Date().toISOString(),
};

const supabase = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
const { error } = await supabase.storage.from(BUCKET).upload("latest.json", JSON.stringify(manifest, null, 2), {
  contentType: "application/json",
  cacheControl: "0",
  upsert: true,
});
if (error) {
  console.error("Upload failed:", error.message);
  process.exit(1);
}
console.log(`WROTE latest.json version=${version} sha256=${sha256} bytes=${bytes.length}`);
console.log(`URL ${url.replace(/\/+$/, "")}/storage/v1/object/public/${BUCKET}/latest.json`);
