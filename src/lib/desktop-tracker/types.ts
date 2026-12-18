// Shared JSON contract for the Windows Work Tracker desktop agent.
// The desktop app (desktop-app/windows-tracker) sends only these metadata
// fields. File contents, keystrokes, clipboard data, screenshots, browser
// content and passwords are never part of this contract.

export const EVENT_TYPES = [
  "file_created",
  "file_modified",
  "file_renamed",
  "file_deleted",
  "file_moved",
  "folder_activity",
  "app_active",
  "idle_start",
  "idle_end",
  "tracking_paused",
  "tracking_resumed",
] as const;

export type DesktopEventType = (typeof EVENT_TYPES)[number];

export const FILE_EVENT_TYPES = new Set<string>([
  "file_created",
  "file_modified",
  "file_renamed",
  "file_deleted",
  "file_moved",
  "folder_activity",
]);

export const ALLOWED_METADATA_KEYS = new Set<string>([
  "source",
  "duration_seconds",
  "size_bytes",
  "renamed_from",
  "app_group",
  "interval_type",
  // Host name only (for example pinterest.com). Never a full URL or page text.
  "website_domain",
  // Product SKU code(s) read from an approved folder name or file name
  // (for example "CJ-24" or "CJ-24,ST-39B"). Never file or page content.
  "sku",
]);

export const MAX_BATCH_EVENTS = 200;
export const MAX_BATCH_INTERVALS = 200;
export const MAX_EVENT_PAYLOAD_CHARS = 256_000;
export const MAX_EVENT_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const MAX_EVENT_AGE_DAYS = 35;

export type DesktopEventInput = {
  eventUuid: string;
  eventType: string;
  eventAt: string;
  folderMappingId?: string | null;
  fileName?: string | null;
  fileExtension?: string | null;
  applicationName?: string | null;
  executableName?: string | null;
  metadata?: unknown;
};

export type DesktopIntervalInput = {
  intervalUuid: string;
  intervalType: string;
  startAt: string;
  endAt?: string | null;
  source?: string | null;
};

export type ValidatedDesktopEvent = {
  eventUuid: string;
  eventType: DesktopEventType;
  eventAt: string;
  folderMappingId: string | null;
  fileName: string | null;
  fileExtension: string | null;
  applicationName: string | null;
  executableName: string | null;
  metadata: Record<string, string | number | boolean>;
};

export type ApprovedFolderContext = {
  mappingId: string;
  employeeId: string;
  deviceId: string | null;
  folderDisplayName: string;
  projectId: string | null;
  approvalStatus: string;
};

export type AuthenticatedDevice = {
  deviceId: string;
  employeeId: string;
  companyId: string;
  deviceName: string;
  deviceType: string;
  status: string;
  trackingState: string;
  employeeName: string;
  lastHeartbeatAt: string | null;
};

export type DraftGroup = {
  key: string;
  title: string;
  folderMappingId: string | null;
  projectId: string | null;
  generatedDescription: string;
  suggestedDurationMinutes: number;
  sourceEventIds: string[];
  unmapped: boolean;
};
