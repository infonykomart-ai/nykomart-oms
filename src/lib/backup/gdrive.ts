// Google Drive storage for the automated backups (2026-12-19).
//
// Replaces the old Cloudflare R2 backup store. Two auth modes are supported:
//
// 1. OAuth user refresh token (works with personal Gmail; files use the user's
//    own Drive quota):
//      GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, GOOGLE_DRIVE_REFRESH_TOKEN
//
// 2. Google Cloud service account:
//      GOOGLE_DRIVE_CLIENT_EMAIL, GOOGLE_DRIVE_PRIVATE_KEY
//    A service account has no Drive storage quota of its own. Uploads into a
//    normal "My Drive" folder shared with it can fail with storageQuotaExceeded.
//    Use one of these instead:
//      - a Google Workspace Shared Drive folder + GOOGLE_DRIVE_SHARED_DRIVE_ID
//        (service account added as Content manager), or
//      - GOOGLE_DRIVE_IMPERSONATE_USER (Workspace domain-wide delegation).
//
// Always required: GOOGLE_DRIVE_FOLDER_ID (folder in Drive; for service
// accounts share it with the service account email as Editor).
//
// Dependency-free: OAuth JWT + Drive REST calls use node:crypto and fetch.
import { createSign } from "node:crypto";

export const GOOGLE_DRIVE_ENV_VARS = [
  "GOOGLE_DRIVE_FOLDER_ID",
  // Option A — OAuth user refresh token
  "GOOGLE_DRIVE_CLIENT_ID",
  "GOOGLE_DRIVE_CLIENT_SECRET",
  "GOOGLE_DRIVE_REFRESH_TOKEN",
  // Option B — service account
  "GOOGLE_DRIVE_CLIENT_EMAIL",
  "GOOGLE_DRIVE_PRIVATE_KEY",
  "GOOGLE_DRIVE_IMPERSONATE_USER",
  // Shared Drive (needed for service accounts in Workspace)
  "GOOGLE_DRIVE_SHARED_DRIVE_ID",
] as const;

export type GoogleDriveAuth =
  | { mode: "oauth"; clientId: string; clientSecret: string; refreshToken: string }
  | { mode: "service_account"; clientEmail: string; privateKey: string; impersonateUser?: string };

export type GoogleDriveConfig = {
  auth: GoogleDriveAuth;
  folderId: string;
  sharedDriveId?: string;
};

export type DriveFileInfo = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  modifiedTime: string | null;
};

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

export function googleDriveConfigFromEnv(): GoogleDriveConfig | null {
  const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID?.trim();
  if (!folderId) return null;

  const clientId = process.env.GOOGLE_DRIVE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim();
  const refreshToken = process.env.GOOGLE_DRIVE_REFRESH_TOKEN?.trim();
  const clientEmail = process.env.GOOGLE_DRIVE_CLIENT_EMAIL?.trim();
  const rawKey = process.env.GOOGLE_DRIVE_PRIVATE_KEY?.trim();
  const sharedDriveId = process.env.GOOGLE_DRIVE_SHARED_DRIVE_ID?.trim() || undefined;

  if (clientId && clientSecret && refreshToken) {
    return { auth: { mode: "oauth", clientId, clientSecret, refreshToken }, folderId, sharedDriveId };
  }
  if (clientEmail && rawKey) {
    return {
      auth: {
        mode: "service_account",
        clientEmail,
        privateKey: rawKey.replace(/\\n/g, "\n"),
        impersonateUser: process.env.GOOGLE_DRIVE_IMPERSONATE_USER?.trim() || undefined,
      },
      folderId,
      sharedDriveId,
    };
  }
  return null;
}

/** Missing env var names for the mode that is partially configured (or the default service-account mode). */
export function missingGoogleDriveEnvVars(): string[] {
  const missing: string[] = [];
  if (!process.env.GOOGLE_DRIVE_FOLDER_ID?.trim()) missing.push("GOOGLE_DRIVE_FOLDER_ID");

  const oauthStarted = Boolean(
    process.env.GOOGLE_DRIVE_CLIENT_ID?.trim() ||
      process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim() ||
      process.env.GOOGLE_DRIVE_REFRESH_TOKEN?.trim()
  );
  if (oauthStarted) {
    for (const name of ["GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_CLIENT_SECRET", "GOOGLE_DRIVE_REFRESH_TOKEN"] as const) {
      if (!process.env[name]?.trim()) missing.push(name);
    }
    return missing;
  }
  for (const name of ["GOOGLE_DRIVE_CLIENT_EMAIL", "GOOGLE_DRIVE_PRIVATE_KEY"] as const) {
    if (!process.env[name]?.trim()) missing.push(name);
  }
  return missing;
}

function base64url(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

function authCacheKey(config: GoogleDriveConfig): string {
  return config.auth.mode === "oauth"
    ? `oauth:${config.auth.clientId}`
    : `sa:${config.auth.clientEmail}:${config.auth.impersonateUser ?? ""}`;
}

async function getAccessToken(config: GoogleDriveConfig): Promise<string> {
  const cacheKey = authCacheKey(config);
  const cached = tokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt - 60_000) return cached.token;

  let res: Response;
  if (config.auth.mode === "oauth") {
    res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: config.auth.clientId,
        client_secret: config.auth.clientSecret,
        refresh_token: config.auth.refreshToken,
      }),
      cache: "no-store",
    });
  } else {
    const now = Math.floor(Date.now() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims: Record<string, string | number> = {
      iss: config.auth.clientEmail,
      scope: "https://www.googleapis.com/auth/drive",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    };
    if (config.auth.impersonateUser) claims.sub = config.auth.impersonateUser;
    const claim = base64url(JSON.stringify(claims));
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${claim}`);
    let signature: string;
    try {
      signature = signer.sign(config.auth.privateKey).toString("base64url");
    } catch {
      throw new Error("GOOGLE_DRIVE_PRIVATE_KEY is not a valid PEM private key for the service account.");
    }
    res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${header}.${claim}.${signature}`,
      }),
      cache: "no-store",
    });
  }

  if (!res.ok) {
    throw new Error(`Google Drive auth failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
  const data = (await res.json()) as { access_token: string; expires_in?: number };
  tokenCache.set(cacheKey, {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
  });
  return data.access_token;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Converts a Drive API error into an actionable message (quota, permission, folder). */
function describeDriveFailure(status: number, bodyText: string): string {
  const body = bodyText.slice(0, 500);
  const lower = body.toLowerCase();
  if (status === 403 && (lower.includes("storagequotaexceeded") || lower.includes("storage quota") || lower.includes("quota"))) {
    return (
      "Google Drive storage quota error: a service account has no Drive storage of its own. " +
      "Use a Google Workspace Shared Drive folder and set GOOGLE_DRIVE_SHARED_DRIVE_ID, " +
      "or use OAuth user auth (GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, GOOGLE_DRIVE_REFRESH_TOKEN). " +
      `Drive said (${status}): ${body}`
    );
  }
  if (status === 404) {
    return `Google Drive folder or file not found. Check GOOGLE_DRIVE_FOLDER_ID and, for a service account, share the folder with the service account email as Editor. Drive said (${status}): ${body}`;
  }
  if (status === 403) {
    return `Google Drive permission denied. Share the folder with the service account (Editor / Content manager) or check the OAuth account. Drive said (${status}): ${body}`;
  }
  return `Google Drive request failed (${status}): ${body}`;
}

async function driveFetch(
  config: GoogleDriveConfig,
  url: string,
  init: RequestInit = {},
  retryOnUnauthorized = true
): Promise<Response> {
  const token = await getAccessToken(config);
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  let res = await fetch(url, { ...init, headers, cache: "no-store" });
  if (res.status === 401 && retryOnUnauthorized) {
    tokenCache.delete(authCacheKey(config));
    res = await driveFetch(config, url, init, false);
  }
  return res;
}

async function driveJson<T>(config: GoogleDriveConfig, url: string, init: RequestInit = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await driveFetch(config, url, init);
    if (res.ok) return (await res.json()) as T;
    const text = await res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await sleep(1000 * (attempt + 1));
      continue;
    }
    throw new Error(describeDriveFailure(res.status, text));
  }
}

function escapeQueryValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function driveListUrl(config: GoogleDriveConfig, query: string, pageToken?: string): string {
  let extra =
    "&supportsAllDrives=true&includeItemsFromAllDrives=true" + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
  if (config.sharedDriveId) {
    extra += `&corpora=drive&driveId=${encodeURIComponent(config.sharedDriveId)}`;
  }
  return (
    `${DRIVE_API}/files?q=${encodeURIComponent(query)}` +
    `&fields=${encodeURIComponent("nextPageToken,files(id,name,mimeType,size,modifiedTime)")}` +
    `&pageSize=1000${extra}`
  );
}

async function listChildren(config: GoogleDriveConfig, parentId: string): Promise<DriveFileInfo[]> {
  const out: DriveFileInfo[] = [];
  let pageToken: string | undefined;
  for (let guard = 0; guard < 100; guard++) {
    const query = `'${escapeQueryValue(parentId)}' in parents and trashed = false`;
    const data = await driveJson<{
      nextPageToken?: string;
      files?: Array<{ id: string; name: string; mimeType: string; size?: string; modifiedTime?: string }>;
    }>(config, driveListUrl(config, query, pageToken));
    for (const f of data.files ?? []) {
      out.push({
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        size: Number(f.size ?? 0),
        modifiedTime: f.modifiedTime ?? null,
      });
    }
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return out;
}

const folderCache = new Map<string, string>();

async function findFolder(config: GoogleDriveConfig, parentId: string, name: string): Promise<string | null> {
  const cacheKey = `${config.folderId}:${parentId}:${name}`;
  const cached = folderCache.get(cacheKey);
  if (cached) return cached;
  const query =
    `name = '${escapeQueryValue(name)}' and '${escapeQueryValue(parentId)}' in parents ` +
    `and mimeType = '${FOLDER_MIME}' and trashed = false`;
  const data = await driveJson<{ files?: Array<{ id: string }> }>(config, driveListUrl(config, query));
  const found = data.files?.[0]?.id ?? null;
  if (found) folderCache.set(cacheKey, found);
  return found;
}

async function ensureFolder(config: GoogleDriveConfig, parentId: string, name: string): Promise<string> {
  const existing = await findFolder(config, parentId, name);
  if (existing) return existing;
  const created = await driveJson<{ id: string }>(
    config,
    `${DRIVE_API}/files?supportsAllDrives=true&fields=id`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    }
  );
  folderCache.set(`${config.folderId}:${parentId}:${name}`, created.id);
  return created.id;
}

function splitKey(key: string): { folders: string[]; name: string } {
  const parts = key.split("/").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === "..")) {
    throw new Error(`Invalid Drive key: ${key}`);
  }
  const name = parts.pop() as string;
  return { folders: parts, name };
}

/** Ensures the folder path under the configured root exists and returns the parent id. */
async function ensureParentForFolders(config: GoogleDriveConfig, folders: string[]): Promise<string> {
  let parentId = config.folderId;
  for (const folder of folders) {
    parentId = await ensureFolder(config, parentId, folder);
  }
  return parentId;
}

async function findFileInFolder(config: GoogleDriveConfig, parentId: string, name: string): Promise<DriveFileInfo | null> {
  const query =
    `name = '${escapeQueryValue(name)}' and '${escapeQueryValue(parentId)}' in parents ` +
    `and mimeType != '${FOLDER_MIME}' and trashed = false`;
  const data = await driveJson<{
    files?: Array<{ id: string; name: string; mimeType: string; size?: string; modifiedTime?: string }>;
  }>(config, driveListUrl(config, query));
  const f = data.files?.[0];
  if (!f) return null;
  return {
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    size: Number(f.size ?? 0),
    modifiedTime: f.modifiedTime ?? null,
  };
}

/**
 * Uploads a file to Drive at a logical path under the configured root folder.
 * Existing files with the same name are updated in place (new revision).
 * Uses a chunked resumable upload session (8 MB chunks), so large files are
 * not sent as one fragile request. Retries transient 429/5xx failures.
 */
export async function drivePutObject(
  config: GoogleDriveConfig,
  key: string,
  body: Buffer,
  contentType: string
): Promise<DriveFileInfo> {
  const { folders, name } = splitKey(key);
  const parentId = await ensureParentForFolders(config, folders);
  const existing = await findFileInFolder(config, parentId, name);

  const uploadUrl = existing
    ? `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(existing.id)}?uploadType=resumable&supportsAllDrives=true&fields=id,name,mimeType,size,modifiedTime`
    : `${DRIVE_UPLOAD_API}/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,mimeType,size,modifiedTime`;

  const initRes = await driveFetch(config, uploadUrl, {
    method: existing ? "PATCH" : "POST",
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": contentType,
      "X-Upload-Content-Length": String(body.byteLength),
    },
    body: JSON.stringify(existing ? { name } : { name, parents: [parentId] }),
  });
  if (!initRes.ok) {
    throw new Error(describeDriveFailure(initRes.status, await initRes.text()));
  }
  const location = initRes.headers.get("location");
  if (!location) throw new Error("Google Drive upload session returned no upload URL.");

  if (body.byteLength === 0) {
    const emptyRes = await fetch(location, {
      method: "PUT",
      headers: { "Content-Type": contentType, "Content-Range": "bytes */0", "Content-Length": "0" },
      cache: "no-store",
    });
    if (!emptyRes.ok) throw new Error(describeDriveFailure(emptyRes.status, await emptyRes.text()));
    const file = (await emptyRes.json()) as { id: string; name: string; mimeType?: string; size?: string; modifiedTime?: string };
    return {
      id: file.id,
      name: file.name ?? name,
      mimeType: file.mimeType ?? contentType,
      size: Number(file.size ?? 0),
      modifiedTime: file.modifiedTime ?? null,
    };
  }

  let offset = 0;
  let finalFile: { id: string; name: string; mimeType?: string; size?: string; modifiedTime?: string } | null = null;
  while (offset < body.byteLength) {
    const end = Math.min(offset + UPLOAD_CHUNK_BYTES, body.byteLength) - 1;
    const chunk = Uint8Array.from(body.subarray(offset, end + 1));
    const rangeHeader = `bytes ${offset}-${end}/${body.byteLength}`;
    let chunkDone = false;
    for (let attempt = 0; attempt < 4 && !chunkDone; attempt++) {
      let res: Response;
      try {
        res = await fetch(location, {
          method: "PUT",
          headers: {
            "Content-Type": contentType,
            "Content-Range": rangeHeader,
            "Content-Length": String(chunk.byteLength),
          },
          body: chunk,
          cache: "no-store",
        });
      } catch (err) {
        if (attempt === 3) throw err;
        await sleep(1500 * (attempt + 1));
        continue;
      }
      if (res.status === 308) {
        // Resume Incomplete — server tells how much it stored.
        const range = res.headers.get("Range");
        const match = range ? /bytes=(\d+)-(\d+)/.exec(range) : null;
        offset = match ? Number(match[2]) + 1 : end + 1;
        chunkDone = true;
        break;
      }
      if (res.ok) {
        finalFile = (await res.json()) as { id: string; name: string; mimeType?: string; size?: string; modifiedTime?: string };
        offset = body.byteLength;
        chunkDone = true;
        break;
      }
      const text = await res.text();
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      throw new Error(describeDriveFailure(res.status, text));
    }
    if (!chunkDone) throw new Error("Google Drive chunk upload failed after retries.");
  }

  if (!finalFile) throw new Error("Google Drive upload finished without a file response.");
  return {
    id: finalFile.id,
    name: finalFile.name ?? name,
    mimeType: finalFile.mimeType ?? contentType,
    size: Number(finalFile.size ?? body.byteLength),
    modifiedTime: finalFile.modifiedTime ?? null,
  };
}

/** Finds a file by logical path without creating any folders. */
export async function driveFindObjectByKey(config: GoogleDriveConfig, key: string): Promise<DriveFileInfo | null> {
  const { folders, name } = splitKey(key);
  let parentId = config.folderId;
  for (const folder of folders) {
    const found = await findFolder(config, parentId, folder);
    if (!found) return null;
    parentId = found;
  }
  return findFileInFolder(config, parentId, name);
}

/** Downloads a file by logical path, or returns null when it does not exist. */
export async function driveGetObjectByKey(config: GoogleDriveConfig, key: string): Promise<Buffer | null> {
  const meta = await driveFindObjectByKey(config, key);
  if (!meta) return null;
  return driveDownloadFile(config, meta.id);
}

export async function driveGetFileMeta(config: GoogleDriveConfig, fileId: string): Promise<DriveFileInfo> {
  const res = await driveFetch(
    config,
    `${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,name,mimeType,size,modifiedTime`
  );
  if (!res.ok) {
    throw new Error(describeDriveFailure(res.status, await res.text()));
  }
  const f = (await res.json()) as { id: string; name: string; mimeType: string; size?: string; modifiedTime?: string };
  return {
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    size: Number(f.size ?? 0),
    modifiedTime: f.modifiedTime ?? null,
  };
}

export async function driveDownloadFile(config: GoogleDriveConfig, fileId: string): Promise<Buffer> {
  const res = await driveFetch(config, `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`);
  if (!res.ok) {
    throw new Error(describeDriveFailure(res.status, await res.text()));
  }
  return Buffer.from(await res.arrayBuffer());
}

/** Lists all run folders under <root>/backups and their files. Newest run first. */
export async function driveListBackupRuns(
  config: GoogleDriveConfig
): Promise<Array<{ runId: string; files: Array<{ name: string; id: string; size: number; modifiedTime: string | null }> }>> {
  const backupsFolderId = await findFolder(config, config.folderId, "backups");
  if (!backupsFolderId) return [];
  const children = await listChildren(config, backupsFolderId);
  const runs = children.filter((c) => c.mimeType === FOLDER_MIME);
  runs.sort((a, b) => b.name.localeCompare(a.name));
  const out: Array<{ runId: string; files: Array<{ name: string; id: string; size: number; modifiedTime: string | null }> }> = [];
  for (const run of runs) {
    if (!/^\d{4}-\d{2}-\d{2}_\d{6}$/.test(run.name)) continue;
    const files = await listChildren(config, run.id);
    out.push({
      runId: run.name,
      files: files
        .filter((f) => f.mimeType !== FOLDER_MIME)
        .map((f) => ({ name: f.name, id: f.id, size: f.size, modifiedTime: f.modifiedTime }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
  }
  return out;
}
