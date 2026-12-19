// Mirrors every Supabase Storage file (photos, chat attachments, employee
// documents, certificates, installers) into the same Google Drive backup
// folder as the weekly database snapshot, under <root>/storage/<bucket>/<path>.
//
// Incremental: "storage-index.json" in Drive remembers each synced object's
// size and updated_at. Unchanged files are skipped, so weekly runs only upload
// new or changed files. The database itself stays in Supabase; this sync only
// copies the files to Google Drive.
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { driveDownloadFile, driveFindObjectByKey, drivePutObject, type GoogleDriveConfig } from "@/lib/backup/gdrive";

export type StorageSyncResult = {
  buckets: number;
  totalFiles: number;
  uploaded: number;
  skipped: number;
  failed: number;
  failedFiles: string[];
  indexKey: string;
  error?: string;
};

type IndexEntry = { size: number; updatedAt: string | null; fileId: string; syncedAt: string };
type StorageIndex = { version: 1; updatedAt: string; files: Record<string, IndexEntry> };

const INDEX_KEY = "storage-index.json";
const CONCURRENCY = 3;

function contentTypeFor(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".avif")) return "image/avif";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".exe")) return "application/vnd.microsoft.portable-executable";
  if (lower.endsWith(".cer")) return "application/pkix-cert";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".txt")) return "text/plain";
  return "application/octet-stream";
}

type StorageObject = { bucket: string; path: string; size: number; updatedAt: string | null };

async function listBucketObjects(supabase: ReturnType<typeof createServiceRoleClientUnchecked>, bucket: string): Promise<StorageObject[]> {
  const out: StorageObject[] = [];
  async function walk(prefix: string) {
    let offset = 0;
    for (let guard = 0; guard < 200; guard++) {
      const { data, error } = await supabase.storage.from(bucket).list(prefix, {
        limit: 1000,
        offset,
        sortBy: { column: "name", order: "asc" },
      });
      if (error) throw new Error(`Storage list failed for ${bucket}/${prefix}: ${error.message}`);
      const rows = data ?? [];
      if (rows.length === 0) break;
      for (const row of rows) {
        const fullPath = prefix ? `${prefix}/${row.name}` : row.name;
        const metadata = (row.metadata ?? {}) as { size?: number };
        if (row.id === null || row.id === undefined) {
          await walk(fullPath);
        } else {
          out.push({
            bucket,
            path: fullPath,
            size: Number(metadata.size ?? 0),
            updatedAt: row.updated_at ?? null,
          });
        }
      }
      if (rows.length < 1000) break;
      offset += 1000;
    }
  }
  await walk("");
  return out;
}

export async function syncStorageToGoogleDrive(config: GoogleDriveConfig): Promise<StorageSyncResult> {
  const supabase = createServiceRoleClientUnchecked();
  const indexKey = INDEX_KEY;
  let index: StorageIndex = { version: 1, updatedAt: new Date().toISOString(), files: {} };
  try {
    const existing = await driveFindObjectByKey(config, INDEX_KEY);
    if (existing) {
      const raw = await driveDownloadFile(config, existing.id);
      const parsed = JSON.parse(raw.toString("utf8")) as Partial<StorageIndex>;
      if (parsed && typeof parsed.files === "object" && parsed.files) {
        index = { version: 1, updatedAt: parsed.updatedAt ?? new Date().toISOString(), files: parsed.files };
      }
    }
  } catch {
    // Missing or unreadable index is fine — it just means a full first sync.
  }

  const { data: buckets, error: bucketError } = await supabase.storage.listBuckets();
  if (bucketError) throw new Error(`Could not list storage buckets: ${bucketError.message}`);

  const objects: StorageObject[] = [];
  for (const bucket of buckets ?? []) {
    const items = await listBucketObjects(supabase, bucket.id);
    objects.push(...items);
  }

  const result: StorageSyncResult = {
    buckets: (buckets ?? []).length,
    totalFiles: objects.length,
    uploaded: 0,
    skipped: 0,
    failed: 0,
    failedFiles: [],
    indexKey,
  };

  let cursor = 0;
  let saveChain: Promise<void> = Promise.resolve();
  function queueIndexSave() {
    const snapshot = JSON.stringify({ ...index, updatedAt: new Date().toISOString() } satisfies StorageIndex);
    saveChain = saveChain.then(async () => {
      await drivePutObject(config, INDEX_KEY, Buffer.from(snapshot, "utf8"), "application/json");
    });
  }

  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= objects.length) return;
      const obj = objects[i];
      const key = `${obj.bucket}/${obj.path}`;
      const known = index.files[key];
      if (known && known.size === obj.size && known.updatedAt === obj.updatedAt) {
        result.skipped++;
        continue;
      }
      try {
        const { data: blob, error } = await supabase.storage.from(obj.bucket).download(obj.path);
        if (error || !blob) throw new Error(error?.message ?? "empty download");
        const buffer = Buffer.from(await blob.arrayBuffer());
        const uploaded = await drivePutObject(config, `storage/${key}`, buffer, contentTypeFor(obj.path));
        index.files[key] = {
          size: buffer.byteLength,
          updatedAt: obj.updatedAt,
          fileId: uploaded.id,
          syncedAt: new Date().toISOString(),
        };
        result.uploaded++;
        if (result.uploaded % 20 === 0) queueIndexSave();
      } catch (err) {
        result.failed++;
        if (result.failedFiles.length < 20) {
          result.failedFiles.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  } finally {
    queueIndexSave();
    try {
      await saveChain;
    } catch (err) {
      result.error = `Storage index save failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  return result;
}
