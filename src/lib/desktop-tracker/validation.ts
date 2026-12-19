// Pure validation, grouping and time rules for the desktop tracker.
// Kept free of server/database imports so unit tests can run anywhere.
import {
  ALLOWED_METADATA_KEYS,
  EVENT_TYPES,
  FILE_EVENT_TYPES,
  MAX_EVENT_AGE_DAYS,
  MAX_EVENT_FUTURE_SKEW_MS,
  type ApprovedFolderContext,
  type DesktopEventType,
  type DraftGroup,
  type ValidatedDesktopEvent,
} from "./types";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_EXT = /^[a-z0-9]{1,16}$/i;
const FORBIDDEN_NAME_RE = /[\\/]/;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

// Windows system/private locations the desktop agent must never scan, even
// if an administrator types one by mistake. Kept intentionally conservative
// and matched case-insensitively on the normalised path.
const BLOCKED_PATH_FRAGMENTS = [
  "\\windows",
  "\\program files",
  "\\program files (x86)",
  "\\programdata",
  "\\appdata",
  "\\$recycle.bin",
  "\\system volume information",
  "\\users\\default",
];

export function normalizeWindowsPath(input: string): string {
  let p = input.trim().replace(/\//g, "\\").replace(/\\+/g, "\\");
  p = p.replace(/\\+$/, "");
  return p;
}

export function validateApprovedFolderPath(input: string): { ok: true; path: string } | { ok: false; error: string } {
  // A drive root (C:\ or D:/ or C:) is too broad to approve.
  if (/^[A-Za-z]:[\\/]?$/.test(input.trim())) {
    return { ok: false, error: "A whole drive cannot be approved. Choose a work folder." };
  }
  const path = normalizeWindowsPath(input);
  if (!/^[A-Za-z]:\\/.test(path)) {
    return { ok: false, error: "Folder path must be an absolute Windows path (for example D:\\Work\\Orders)." };
  }
  const lower = path.toLowerCase();
  if (BLOCKED_PATH_FRAGMENTS.some((frag) => lower === frag.slice(1) || lower.includes(frag))) {
    return { ok: false, error: "System, AppData, Program Files and browser profile folders cannot be tracked." };
  }
  if (lower.includes("\\browser") || lower.includes("\\chrome") || lower.includes("\\edge") || lower.includes("\\firefox")) {
    return { ok: false, error: "Browser profile folders cannot be tracked." };
  }
  return { ok: true, path: path.slice(0, 500) };
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\s+/g, " ");
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function cleanFileName(value: unknown): string | null {
  const name = cleanText(value, 255);
  if (!name) return null;
  // Store a base file name only. A full path could expose a personal/private
  // directory outside the approved folder scope.
  if (FORBIDDEN_NAME_RE.test(name) || name === "." || name === "..") return null;
  return name;
}

const WEBSITE_DOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Keeps only a safe lower-case host name. Path, query and page text are rejected. */
export function normalizeWebsiteDomain(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const host = value.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  if (!host || host.length > 100) return null;
  // Reject IP addresses: the last label must not be all digits.
  const lastLabel = host.slice(host.lastIndexOf(".") + 1);
  if (!lastLabel || /^\d+$/.test(lastLabel)) return null;
  return WEBSITE_DOMAIN_RE.test(host) ? host : null;
}

const SKU_TOKEN_RE = /^(?=.*[A-Z])(?=.*\d)[A-Z0-9]{2,8}(?:-[A-Z0-9]{1,8}){0,3}$/;

/**
 * Keeps only SKU-shaped codes from metadata.sku (for example "CJ-24,ST-39B").
 * Anything that is not a SKU code is dropped.
 */
export function normalizeSkuMetadata(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const tokens = value.toUpperCase().split(/[,\s]+/).filter(Boolean);
  const out: string[] = [];
  for (const token of tokens) {
    if (!SKU_TOKEN_RE.test(token)) continue;
    if (!out.includes(token)) out.push(token);
    if (out.length >= 20) break;
  }
  const joined = out.join(",").slice(0, 160);
  return joined || null;
}

function cleanMetadata(value: unknown): Record<string, string | number | boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string | number | boolean> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!ALLOWED_METADATA_KEYS.has(key)) continue;
    if (key === "website_domain") {
      const domain = normalizeWebsiteDomain(raw);
      if (domain) out[key] = domain;
      continue;
    }
    if (key === "sku") {
      const sku = normalizeSkuMetadata(raw);
      if (sku) out[key] = sku;
      continue;
    }
    if (typeof raw === "string") out[key] = raw.slice(0, 160);
    else if (typeof raw === "number" && Number.isFinite(raw)) out[key] = raw;
    else if (typeof raw === "boolean") out[key] = raw;
  }
  if (typeof out.duration_seconds === "number") {
    out.duration_seconds = Math.max(0, Math.min(86_400, Math.round(out.duration_seconds)));
  }
  return out;
}

export type EventValidationResult =
  | { ok: true; value: ValidatedDesktopEvent }
  | { ok: false; error: string };

export function validateDesktopEvent(
  input: unknown,
  ctx: {
    folders: Map<string, ApprovedFolderContext>;
    employeeId: string;
    deviceId: string;
    now?: Date;
  }
): EventValidationResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Event must be an object." };
  }
  const raw = input as Record<string, unknown>;
  if (!isUuid(raw.eventUuid)) return { ok: false, error: "eventUuid must be a UUID." };
  const eventType = String(raw.eventType ?? "");
  if (!EVENT_TYPES.includes(eventType as DesktopEventType)) {
    return { ok: false, error: "Unknown eventType." };
  }
  const eventAtRaw = String(raw.eventAt ?? "");
  const eventDate = new Date(eventAtRaw);
  if (Number.isNaN(eventDate.getTime())) return { ok: false, error: "Invalid eventAt." };
  const now = ctx.now ?? new Date();
  if (eventDate.getTime() > now.getTime() + MAX_EVENT_FUTURE_SKEW_MS) {
    return { ok: false, error: "eventAt is in the future." };
  }
  if (eventDate.getTime() < now.getTime() - MAX_EVENT_AGE_DAYS * 86_400_000) {
    return { ok: false, error: "Event is too old." };
  }

  let folderMappingId: string | null = null;
  if (raw.folderMappingId != null && raw.folderMappingId !== "") {
    if (!isUuid(raw.folderMappingId)) return { ok: false, error: "Invalid folderMappingId." };
    const folder = ctx.folders.get(raw.folderMappingId);
    if (!folder || folder.approvalStatus !== "approved") {
      return { ok: false, error: "Folder is not approved for this employee." };
    }
    if (folder.employeeId !== ctx.employeeId) {
      return { ok: false, error: "Folder belongs to another employee." };
    }
    if (folder.deviceId && folder.deviceId !== ctx.deviceId) {
      return { ok: false, error: "Folder is assigned to another device." };
    }
    folderMappingId = folder.mappingId;
    if (FILE_EVENT_TYPES.has(eventType)) {
      // File metadata events are accepted only for an approved folder.
      const fileName = cleanFileName(raw.fileName);
      if (!fileName) return { ok: false, error: "fileName must be a base file name." };
    }
  } else if (FILE_EVENT_TYPES.has(eventType)) {
    return { ok: false, error: "File activity requires an approved folder mapping." };
  }

  const extRaw = cleanText(raw.fileExtension, 16);
  const fileExtension = extRaw && ALLOWED_EXT.test(extRaw) ? extRaw.toLowerCase() : null;

  return {
    ok: true,
    value: {
      eventUuid: raw.eventUuid,
      eventType: eventType as DesktopEventType,
      eventAt: eventDate.toISOString(),
      folderMappingId,
      fileName: cleanFileName(raw.fileName),
      fileExtension,
      applicationName: cleanText(raw.applicationName, 120),
      executableName: cleanText(raw.executableName, 160)?.toLowerCase() ?? null,
      metadata: cleanMetadata(raw.metadata),
    },
  };
}

// ---------------------------------------------------------------------------
// Time reconciliation
// ---------------------------------------------------------------------------

export type StoredInterval = {
  id?: string;
  deviceId: string;
  intervalType: "active" | "idle" | "paused";
  startAt: string;
  endAt: string | null;
};

type Range = { start: number; end: number };

export function mergeRanges(ranges: Range[]): Range[] {
  const valid = ranges
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .sort((a, b) => a.start - b.start);
  const out: Range[] = [];
  for (const r of valid) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/**
 * Active minutes for one employee on a day, unioned across all computers so
 * two devices cannot double-count the same minute. Open intervals are clipped
 * to the device's last valid heartbeat and never extended past it.
 */
export function computeActiveMinutesForDay(params: {
  intervals: StoredInterval[];
  dayStartMs: number;
  dayEndMs: number;
  heartbeatByDevice: Map<string, string | null>;
}): number {
  const dayStart = params.dayStartMs;
  const dayEnd = params.dayEndMs;
  const ranges: Range[] = [];
  for (const iv of params.intervals) {
    if (iv.intervalType !== "active") continue;
    const start = new Date(iv.startAt).getTime();
    if (Number.isNaN(start)) continue;
    let end: number;
    if (iv.endAt) {
      end = new Date(iv.endAt).getTime();
      if (Number.isNaN(end)) continue;
    } else {
      const hb = params.heartbeatByDevice.get(iv.deviceId);
      if (!hb) continue;
      end = new Date(hb).getTime();
      if (Number.isNaN(end)) continue;
    }
    const s = Math.max(start, dayStart);
    const e = Math.min(end, dayEnd);
    if (e > s) ranges.push({ start: s, end: e });
  }
  const totalMs = mergeRanges(ranges).reduce((sum, r) => sum + (r.end - r.start), 0);
  return Math.round(totalMs / 60_000);
}

// ---------------------------------------------------------------------------
// Draft grouping
// ---------------------------------------------------------------------------

/**
 * Lines appended to the employee's daily report remarks when they submit
 * through the existing submit_employee_daily_report RPC. The existing
 * employee formula/report is not changed by the desktop tracker; these are
 * only additional readable lines in the same remarks.
 *
 * 2026-12-15 — readable report: draft status "draft" is also included so an
 * employee does not have to Accept every line before submitting. A line the
 * employee explicitly Excluded is never added. Edited text always wins.
 */
export function buildDesktopSummaryLines(
  drafts: {
    title: string;
    employee_description: string | null;
    generated_description: string;
    suggested_duration_minutes: number;
    status: string;
  }[]
): string[] {
  return drafts
    .filter((d) => d.status !== "excluded")
    .map((d) => {
      const text = (d.employee_description || d.generated_description || d.title).replace(/\s+/g, " ").trim();
      const mins = d.suggested_duration_minutes > 0 ? ` (about ${d.suggested_duration_minutes} min desktop time)` : "";
      return `- ${d.title}: ${text}${mins}`;
    });
}

/**
 * Text used for the tracker's draft row in the Daily Work Report.
 * Accepted drafts (not hand-edited) always use the latest generated text so
 * Time Consumed and session count stay fresh when the page opens. Edited
 * drafts keep what the employee wrote. Excluded drafts are filtered out
 * before this helper is called.
 */
export function isAutoDraftText(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t) return false;
  const autoStart = /^(Used |Worked in folder |Desktop file activity outside a mapped folder)/.test(t);
  const autoBody = /(Time consumed:|file activity \()/.test(t);
  return autoStart && autoBody;
}

export function trackerRowBody(d: {
  status: string;
  employee_description: string | null;
  generated_description: string;
  title: string;
}): string {
  // An old auto-generated snapshot saved as the "edited" text is still old
  // time — refresh it. Only a real hand-written note is kept as-is.
  const keepEdited =
    d.status === "edited" && d.employee_description && !isAutoDraftText(d.employee_description);
  const text = keepEdited
    ? d.employee_description!
    : d.generated_description || d.employee_description || d.title;
  return text.replace(/\s+/g, " ").trim();
}

// 2026-12-19 — tracker report rows are now saved as clean human lines
// ("Website work — x" / "Application work — x" / "Work in x") without the
// old "[Work Tracker]" prefix, so submitted reports read like a normal
// employee report. Old rows keep the prefix and are still recognised.
export const TRACKER_LOG_PREFIX = "[Work Tracker]";
const TRACKER_ROW_TITLE_PREFIXES = [
  "Website work — ",
  "Application work — ",
  "Work in ",
  "General Desktop Activity",
  "Desktop file activity outside a mapped folder",
];

/** Returns the generated draft title for a tracker-created report row, or null for a manual row. */
export function trackerRowTitle(description: string | null | undefined): string | null {
  const first = (description ?? "").split("\n")[0]?.trim() ?? "";
  if (!first) return null;
  if (first.startsWith(`${TRACKER_LOG_PREFIX} `)) return first.slice(TRACKER_LOG_PREFIX.length + 1).trim() || null;
  return TRACKER_ROW_TITLE_PREFIXES.some((p) => first.startsWith(p)) ? first : null;
}

export function isTrackerRowDescription(description: string | null | undefined): boolean {
  return trackerRowTitle(description) !== null;
}

export function resolveSupersededBrowserDraft(
  d: { title: string; status: string; employee_description: string | null },
  browserNames: Set<string>
): "keep" | "delete" | "zero-time" {
  if (d.status === "excluded") return "keep";
  if (!d.title.startsWith("Application work — ")) return "keep";
  const appName = d.title.slice("Application work — ".length);
  if (!browserNames.has(appName)) return "keep";
  // A hand-written note from the employee is kept, but its time moves to the
  // new per-website rows so the day's time is not counted twice.
  if (d.status === "edited" && d.employee_description && !isAutoDraftText(d.employee_description)) {
    return "zero-time";
  }
  // Old auto browser row (draft/accepted/auto-edited): the website rows
  // replace it, so remove it.
  return "delete";
}

export type DailyWorkSummary = {
  websites: { domain: string; minutes: number }[];
  folders: { name: string; minutes: number }[];
};

/**
 * One full-day total per website and one per folder, even when the work was
 * done in many short sessions with gaps in between.
 */
export function summarizeDailyWork(params: {
  events?: { metadata?: Record<string, string | number | boolean> }[];
  drafts?: { title: string; status: string; suggested_duration_minutes: number }[];
}): DailyWorkSummary {
  const secByDomain = new Map<string, number>();
  for (const ev of params.events ?? []) {
    const domain = normalizeWebsiteDomain(ev.metadata?.website_domain);
    if (!domain) continue;
    const d = ev.metadata?.duration_seconds;
    const seconds = typeof d === "number" && Number.isFinite(d) ? d : 0;
    if (seconds <= 0) continue;
    secByDomain.set(domain, (secByDomain.get(domain) ?? 0) + seconds);
  }
  const websites = Array.from(secByDomain.entries())
    .map(([domain, seconds]) => ({ domain, minutes: Math.max(1, Math.round(seconds / 60)) }))
    .sort((a, b) => b.minutes - a.minutes || a.domain.localeCompare(b.domain));
  const minutesByFolder = new Map<string, number>();
  for (const d of params.drafts ?? []) {
    if (d.status === "excluded" || !d.title.startsWith("Work in ")) continue;
    const name = d.title.slice("Work in ".length);
    const minutes = Math.max(0, Math.round(d.suggested_duration_minutes || 0));
    minutesByFolder.set(name, (minutesByFolder.get(name) ?? 0) + minutes);
  }
  const folders = Array.from(minutesByFolder.entries())
    .map(([name, minutes]) => ({ name, minutes }))
    .filter((f) => f.minutes > 0)
    .sort((a, b) => b.minutes - a.minutes || a.name.localeCompare(b.name));
  return { websites, folders };
}

export type DraftSourceEvent = ValidatedDesktopEvent & {
  id: string; // stored desktop_activity_events.id
  folderDisplayName?: string | null;
  projectId?: string | null;
  deviceId?: string | null;
  deviceName?: string | null;
};

function formatReadableDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.round(totalSeconds));
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h} hour${h === 1 ? "" : "s"} ${m} minute${m === 1 ? "" : "s"}` : `${h} hour${h === 1 ? "" : "s"}`;
}

function countEventsByType(list: DraftSourceEvent[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const ev of list) counts.set(ev.eventType, (counts.get(ev.eventType) ?? 0) + 1);
  return counts;
}

function readableCountText(list: DraftSourceEvent[]): string {
  return Array.from(countEventsByType(list).entries())
    .map(([type, n]) => {
      const label = type.replace(/^file_/, "").replaceAll("_", " ");
      return `${label}: ${n}`;
    })
    .join(", ");
}

function readableTimeRange(list: DraftSourceEvent[]): string | null {
  const times = list.map((e) => new Date(e.eventAt).getTime()).filter(Number.isFinite).sort((a, b) => a - b);
  if (!times.length) return null;
  const fmt = (ms: number) => new Date(ms).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });
  return times.length === 1 ? fmt(times[0]) : `${fmt(times[0])}–${fmt(times[times.length - 1])}`;
}

function perDeviceText(list: DraftSourceEvent[], secondsByDevice?: Map<string, number>): string {
  const byDevice = new Map<string, DraftSourceEvent[]>();
  for (const ev of list) {
    const key = ev.deviceName || ev.deviceId || "";
    const bucket = byDevice.get(key) ?? [];
    bucket.push(ev);
    byDevice.set(key, bucket);
  }
  if (byDevice.size <= 1) return "";
  const parts = Array.from(byDevice.entries()).map(([name, evs]) => {
    const devKey = evs[0]?.deviceId || name;
    const seconds = secondsByDevice?.get(devKey) ?? evs.reduce((sum, ev) => {
      const d = ev.metadata.duration_seconds;
      return sum + (typeof d === "number" ? d : 0);
    }, 0);
    const timeText = seconds > 0 ? ` — ${formatReadableDuration(seconds)}` : "";
    return `${name || "Another PC"}: ${evs.length} activity${timeText}`;
  });
  return ` Devices: ${parts.join("; ")}.`;
}

function shortList(items: string[], max = 8): string {
  const unique = Array.from(new Set(items)).slice(0, max);
  return unique.join(", ") + (new Set(items).size > max ? ` +${new Set(items).size - max} more` : "");
}

export function buildDraftGroups(params: {
  events: DraftSourceEvent[];
  activeMinutes: number;
}): DraftGroup[] {
  const folderGroups = new Map<string, DraftSourceEvent[]>();
  const appGroups = new Map<string, DraftSourceEvent[]>();
  // Browser time is grouped by website host name, so all visits to the same
  // site across the whole day become ONE report line with the full day time.
  const webGroups = new Map<string, DraftSourceEvent[]>();
  const other: DraftSourceEvent[] = [];

  for (const ev of params.events) {
    if (FILE_EVENT_TYPES.has(ev.eventType)) {
      const key = ev.folderMappingId ?? "unmapped";
      const bucket = folderGroups.get(key) ?? [];
      bucket.push(ev);
      folderGroups.set(key, bucket);
    } else if (ev.eventType === "app_active") {
      const domain = normalizeWebsiteDomain(ev.metadata.website_domain);
      if (domain) {
        const bucket = webGroups.get(domain) ?? [];
        bucket.push(ev);
        webGroups.set(domain, bucket);
      } else {
        const key = ev.executableName || ev.applicationName || "unknown-app";
        const bucket = appGroups.get(key) ?? [];
        bucket.push(ev);
        appGroups.set(key, bucket);
      }
    } else if (ev.eventType === "folder_activity") {
      const key = ev.folderMappingId ?? "unmapped";
      const bucket = folderGroups.get(key) ?? [];
      bucket.push(ev);
      folderGroups.set(key, bucket);
    } else {
      other.push(ev);
    }
  }

  type Pending = {
    group: Omit<DraftGroup, "suggestedDurationMinutes">;
    weight: number;
  };
  const pending: Pending[] = [];

  for (const [key, list] of folderGroups) {
    const first = list[0];
    const mapped = key !== "unmapped";
    const folderName = mapped ? first.folderDisplayName || "Approved Folder" : "General Desktop Activity";
    const files = list.map((e) => e.fileName).filter((n): n is string => !!n);
    const countText = readableCountText(list);
    const range = readableTimeRange(list);
    const deviceText = perDeviceText(list);
    const fileText = files.length ? ` Files worked on: ${shortList(files)}.` : "";
    const description = mapped
      ? `Worked in folder "${folderName}" — ${list.length} file activity (${countText})${range ? `, ${range}` : ""}.${fileText}${deviceText}`
      : `Desktop file activity outside a mapped folder — ${countText}${range ? `, ${range}` : ""}.${fileText}${deviceText}`;
    pending.push({
      group: {
        key: `folder:${key}`,
        title: mapped ? `Work in ${folderName}` : "General Desktop Activity",
        folderMappingId: mapped ? key : null,
        projectId: first.projectId ?? null,
        generatedDescription: description,
        sourceEventIds: list.map((e) => e.id),
        unmapped: !mapped,
      },
      weight: list.length,
    });
  }

  for (const [exe, list] of appGroups) {
    const first = list[0];
    const appName = first.applicationName || exe;
    const seconds = list.reduce((sum, ev) => {
      const d = ev.metadata.duration_seconds;
      return sum + (typeof d === "number" ? d : 0);
    }, 0);
    const byDeviceSeconds = new Map<string, number>();
    for (const ev of list) {
      if (!ev.deviceId) continue;
      const d = ev.metadata.duration_seconds;
      byDeviceSeconds.set(ev.deviceId, (byDeviceSeconds.get(ev.deviceId) ?? 0) + (typeof d === "number" ? d : 0));
    }
    const range = readableTimeRange(list);
    const deviceText = perDeviceText(list, byDeviceSeconds);
    const durationText = seconds > 0
      ? `Time consumed: ${formatReadableDuration(seconds)} (${list.length} session${list.length === 1 ? "" : "s"})${range ? `, ${range}` : ""}.`
      : `Time consumed: not reported by the device (${list.length} session${list.length === 1 ? "" : "s"})${range ? `, ${range}` : ""}.`;
    pending.push({
      group: {
        key: `app:${exe}`,
        title: `Application work — ${appName}`,
        folderMappingId: null,
        projectId: null,
        generatedDescription: `Used ${appName}. ${durationText}${deviceText}`,
        sourceEventIds: list.map((e) => e.id),
        unmapped: true,
      },
      weight: Math.max(1, seconds / 60),
    });
  }

  for (const [domain, list] of webGroups) {
    const first = list[0];
    const seconds = list.reduce((sum, ev) => {
      const d = ev.metadata.duration_seconds;
      return sum + (typeof d === "number" ? d : 0);
    }, 0);
    const byDeviceSeconds = new Map<string, number>();
    for (const ev of list) {
      if (!ev.deviceId) continue;
      const d = ev.metadata.duration_seconds;
      byDeviceSeconds.set(ev.deviceId, (byDeviceSeconds.get(ev.deviceId) ?? 0) + (typeof d === "number" ? d : 0));
    }
    const range = readableTimeRange(list);
    const deviceText = perDeviceText(list, byDeviceSeconds);
    const browsers = Array.from(new Set(list.map((e) => e.applicationName).filter((n): n is string => !!n)));
    const browserName = browsers.length ? browsers.join(", ") : "browser";
    const durationText = seconds > 0
      ? `Time consumed: ${formatReadableDuration(seconds)} (${list.length} session${list.length === 1 ? "" : "s"})${range ? `, ${range}` : ""}.`
      : `Time consumed: not reported by the device (${list.length} session${list.length === 1 ? "" : "s"})${range ? `, ${range}` : ""}.`;
    void first;
    pending.push({
      group: {
        key: `web:${domain}`,
        title: `Website work — ${domain}`,
        folderMappingId: null,
        projectId: null,
        generatedDescription: `Worked on ${domain} in ${browserName}. ${durationText}${deviceText}`,
        sourceEventIds: list.map((e) => e.id),
        unmapped: true,
      },
      weight: Math.max(1, seconds / 60),
    });
  }

  // Events like idle/pause transitions are evidence, not report items. Keep
  // them out of drafts; work intervals carry the active time instead.

  // Distribute the day's union active minutes proportionally by activity
  // weight. This is a suggestion only; verified_duration_minutes stays null.
  const totalWeight = pending.reduce((sum, p) => sum + p.weight, 0);
  const result: DraftGroup[] = pending.map((p) => ({
    ...p.group,
    suggestedDurationMinutes:
      totalWeight > 0 ? Math.round((params.activeMinutes * p.weight) / totalWeight) : 0,
  }));
  // Stable order: folder items first, then applications.
  result.sort((a, b) => a.key.localeCompare(b.key));
  return result;
}
