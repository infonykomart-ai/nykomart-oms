// Google Drive storage for the automated backups (2026-12-19).
//
// Replaces the old Cloudflare R2 backup store. Uses a Google Cloud service
// account with the Drive API enabled. The target folder in Google Drive must
// be shared with the service account email as "Editor"; the folder id goes in
// GOOGLE_DRIVE_FOLDER_ID.
//
// Env vars (set in Settings -> Environment, never in the repo):
//   GOOGLE_DRIVE_CLIENT_EMAIL   service account email (…iam.gserviceaccount.com)
//   GOOGLE_DRIVE_PRIVATE_KEY    service account private key (PEM, \n allowed)
//   GOOGLE_DRIVE_FOLDER_ID      Drive folder id from the folder URL
//
// Dependency-free: OAuth JWT + Drive REST calls use node:crypto and fetch.
import { createSign } from "node:crypto";

export const GOOGLE_DRIVE_ENV_VARS = [
  "GOOGLE_DRIVE_CLIENT_EMAIL",
  "GOOGLE_DRIVE_PRIVATE_KEY",
  "GOOGLE_DRIVE_FOLDER_ID",
] as const;

export type GoogleDriveConfig = {
  clientEmail: string;
  privateKey: string;
  folderId: string;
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

export function googleDriveConfigFromEnv(): GoogleDriveConfig | null {
  const clientEmail = process.env.GOOGLE_DRIVE_CLIENT_EMAIL?.trim();
  const rawKey = process.env.GOOGLE_DRIVE_PRIVATE_KEY?.trim();
  const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID?.trim();
  if (!clientEmail || !rawKey || !folderId) return null;
  const privateKey = rawKey.replace(/\\n/g, "\n");
  return { clientEmail, privateKey, folderId };
}

export function missingGoogleDriveEnvVars(): string[] {
  return GOOGLE_DRIVE_ENV_VARS.filter((name) => !process.env[name]?.trim());
}

function base64url(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

async function getAccessToken(config: GoogleDriveConfig): Promise<string> {
  const cacheKey = `${config.clientEmail}:${config.folderId}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt - 60_000) return cached.token;

  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64url(
    JSON.stringify({
      iss: config.clientEmail,
      scope: "https://www.googleapis.com/auth/drive",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claim}`);
  let signature: string;
  try {
    signature = signer.sign(config.privateKey).toString("base64url");
  } catch {
    throw new Error("GOOGLE_DRIVE_PRIVATE_KEY is not a valid PEM private key for the service account.");
  }
  const assertion = `${header}.${claim}.${signature}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    cache: "no-store",
  });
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

async function driveFetch(
  config: GoogleDriveConfig,
  url: string,
  init: RequestInit = {},
  retryOnUnauthorized = true
): Promise<Response> {
  const token = await getAccessToken(config);
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  const res = await fetch(url, { ...init, headers, cache: "no-store" });
  if (res.status === 401 && retryOnUnauthorized) {
    tokenCache.delete(`${config.clientEmail}:${config.folderId}`);
    return driveFetch(config, url, init, false);
  }
  return res;
}

async function driveJson<T>(config: GoogleDriveConfig, url: string, init: RequestInit = {}): Promise<T> {
  const res = await driveFetch(config, url, init);
  if (!res.ok) {
    throw new Error(`Google Drive request failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

function escapeQueryValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function driveListUrl(query: string, extra = ""): string {
  return (
    `${DRIVE_API}/files?q=${encodeURIComponent(query)}` +
    `&fields=${encodeURIComponent("nextPageToken,files(id,name,mimeType,size,modifiedTime)")}` +
    `&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${extra}`
  );
}

async function listChildren(config: GoogleDriveConfig, parentId: string): Promise<DriveFileInfo[]> {
  const out: DriveFileInfo[] = [];
  let pageToken: string | undefined;
  for (let guard = 0; guard < 100; guard++) {
    const query = `'${escapeQueryValue(parentId)}' in parents and trashed = false`;
    const extra = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "";
    const data = await driveJson<{
      nextPageToken?: string;
      files?: Array<{ id: string; name: string; mimeType: string; size?: string; modifiedTime?: string }>;
    }>(config, driveListUrl(query, extra));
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
  const data = await driveJson<{ files?: Array<{ id: string }> }>(config, driveListUrl(query));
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
  }>(config, driveListUrl(query));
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
 * Uses a resumable upload session, so any file size works.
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
    throw new Error(`Google Drive upload session failed (${initRes.status}): ${(await initRes.text()).slice(0, 300)}`);
  }
  const location = initRes.headers.get("location");
  if (!location) throw new Error("Google Drive upload session returned no upload URL.");

  const uploadRes = await fetch(location, {
    method: "PUT",
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(body.byteLength),
    },
    body: new Uint8Array(body),
    cache: "no-store",
  });
  if (!uploadRes.ok) {
    throw new Error(`Google Drive upload failed (${uploadRes.status}): ${(await uploadRes.text()).slice(0, 300)}`);
  }
  const file = (await uploadRes.json()) as { id: string; name: string; mimeType?: string; size?: string; modifiedTime?: string };
  return {
    id: file.id,
    name: file.name ?? name,
    mimeType: file.mimeType ?? contentType,
    size: Number(file.size ?? body.byteLength),
    modifiedTime: file.modifiedTime ?? null,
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
    throw new Error(`Google Drive file lookup failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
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
    throw new Error(`Google Drive download failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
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
