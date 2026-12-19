// Uploads the signed Windows installer and public signing certificate to
// Supabase Storage so employees can download them from the OMS Attendance page.
//
// Usage (from repo root, with .env.local containing Supabase keys):
//   node --env-file=.env.local desktop-app/windows-tracker/scripts/upload-to-supabase.mjs
//
// The bucket is public because employees download these two release files
// directly (the installer is ~55 MB; serving it through a Vercel function
// would hit the response size limit). Never upload private keys or PFX files.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../..");
const trackerRoot = resolve(__dirname, "..");
const env = process.env;

const url = env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  console.error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required (use --env-file=.env.local).");
  process.exit(1);
}

const BUCKET = "desktop-tracker";
const INSTALLER_FILE = "NYKOMART-Work-Tracker-Setup-1.0.4.exe";
const CERT_FILE = "NYKOMART-Work-Tracker-Test-Signing.cer";

const installerPath = env.TRACKER_INSTALLER_PATH
  ? resolve(env.TRACKER_INSTALLER_PATH)
  : join(trackerRoot, "installer", "output", INSTALLER_FILE);
const certPath = env.TRACKER_CERT_PATH
  ? resolve(env.TRACKER_CERT_PATH)
  : join(repoRoot, "public", "downloads", CERT_FILE);

// Versioned installer name: NYKOMART-Work-Tracker-Setup-<version>.exe
// Falls back to 1.0.0 when TRACKER_VERSION is not set.
const version = env.TRACKER_VERSION || "1.0.4";
const versionedInstaller = `NYKOMART-Work-Tracker-Setup-${version}.exe`;
const versionedPath = join(trackerRoot, "installer", "output", versionedInstaller);

const effectiveInstallerPath = existsSync(versionedPath) ? versionedPath : installerPath;
const effectiveInstallerName = existsSync(versionedPath) ? versionedInstaller : INSTALLER_FILE;

for (const [label, p] of [["installer", effectiveInstallerPath], ["certificate", certPath]]) {
  if (!existsSync(p)) {
    console.error(`${label} not found: ${p}`);
    process.exit(1);
  }
}

const supabase = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

const { data: buckets, error: listError } = await supabase.storage.listBuckets();
if (listError) {
  console.error("Could not list storage buckets:", listError.message);
  process.exit(1);
}

if (!(buckets ?? []).some((b) => b.name === BUCKET)) {
  const { error: createError } = await supabase.storage.createBucket(BUCKET, {
    public: true,
  });
  if (createError) {
    console.error("Could not create bucket:", createError.message);
    process.exit(1);
  }
  console.log(`Created public bucket: ${BUCKET}`);
}

async function upload(filePath, objectName, contentType) {
  const bytes = readFileSync(filePath);
  const { error } = await supabase.storage.from(BUCKET).upload(objectName, bytes, {
    contentType,
    cacheControl: "3600",
    upsert: true,
  });
  if (error) {
    console.error(`Upload failed for ${objectName}:`, error.message);
    process.exit(1);
  }
  const { data } = supabase.storage.from(BUCKET).getPublicUrl(objectName);
  console.log(`UPLOADED ${objectName} (${bytes.length} bytes)`);
  console.log(`URL ${data.publicUrl}`);
}

await upload(effectiveInstallerPath, effectiveInstallerName, "application/octet-stream");
await upload(certPath, CERT_FILE, "application/pkix-cert");
