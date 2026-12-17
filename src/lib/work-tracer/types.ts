// Shared types for the Unified Work Block Engine.
// Pure data contracts: no server/database imports so unit tests run anywhere.

export const WORK_CATEGORIES = [
  "New Listing",
  "Listing Update",
  "SEO Work",
  "Ads Management",
  "Social Media",
  "Tracking & Dispatch",
  "Accounts & Billing",
  "Photo / Video / Design",
  "Mail & Inbox",
  "Order Management",
  "Returns & Refunds",
  "B2B Listing & Quotation",
  "Research",
  "Tech & Web",
  "Meeting",
  "Internal Management",
  "Other Work",
] as const;

export type WorkCategory = (typeof WORK_CATEGORIES)[number];

export const REVIEW_STATUSES = [
  "draft",
  "pending_confirmation",
  "confirmed",
  "corrected",
  "manager_reviewed",
  "rejected",
  "unassigned",
] as const;

export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const SOURCE_TYPES = [
  "auto_detected",
  "auto_confirmed",
  "manual",
  "assigned_task",
  "employee_corrected",
  "manager_corrected",
] as const;

export type SourceType = (typeof SOURCE_TYPES)[number];

export type PortalMapping = {
  id?: string;
  domainPattern: string;
  portalName: string;
  storeName: string | null;
  category: WorkCategory;
  activityType: string;
  priority: number;
  isActive: boolean;
};

/** One collected metadata signal (desktop event, OMS action, or manual input). */
export type ActivitySignal = {
  id: string;
  eventType:
    | "file_created"
    | "file_modified"
    | "file_renamed"
    | "file_deleted"
    | "file_moved"
    | "folder_activity"
    | "app_active"
    | "idle_start"
    | "idle_end"
    | "tracking_paused"
    | "tracking_resumed"
    | "oms_action"
    | "manual";
  eventAt: string;
  endAt?: string | null;
  applicationName?: string | null;
  executableName?: string | null;
  domain?: string | null;
  fileName?: string | null;
  fileExtension?: string | null;
  folderMappingId?: string | null;
  folderDisplayName?: string | null;
  taskId?: string | null;
  /** Permitted business reference (listing ID, invoice no, tracking ID). Never content. */
  label?: string | null;
  metadata?: Record<string, string | number | boolean>;
};

export type TimeInterval = {
  start: number;
  end: number;
  label?: string;
};

export type AttributedInterval = TimeInterval & {
  /** Explicit foreground attribution when the collector can prove it. */
  label?: string;
};

export type NoiseConfig = {
  /** Below this many seconds a switch is potential noise. */
  noiseBelowSeconds: number;
  /** Between noiseBelow and evaluateBelow is context-evaluated. */
  evaluateBelowSeconds: number;
};

export type WorkBlockSku = {
  masterSku: string | null;
  parentSku: string | null;
  channelSku: string | null;
  rawSku: string;
  actionType: string;
  completionStatus: "opened" | "reviewed" | "modified" | "completed" | "awaiting_confirmation";
  detectionSource: "master_exact" | "parent_mapping" | "channel_mapping" | "pattern" | "employee";
};

export type WorkBlockOutput = {
  outputType: string;
  outputIdentifier: string;
  outputIdentityKey: string;
  outputCount: number;
  verifiedStatus: "unverified" | "verified" | "duplicate";
  duplicateOfKey?: string | null;
};

export type WorkBlockEvidence = {
  sourceEventId: string;
  evidenceType: "event" | "interval" | "file" | "portal" | "sku" | "task" | "correction";
  evidenceReference: string;
  confidenceScore: number;
};

export type WorkBlock = {
  /** Stable per employee + work date + semantic key (idempotent rebuild key). */
  blockKey: string;
  employeeId: string;
  workDate: string;
  category: WorkCategory;
  portal: string | null;
  store: string | null;
  action: string | null;
  taskId: string | null;
  startedAt: string;
  endedAt: string;
  activeDurationSeconds: number;
  idleDurationSeconds: number;
  unassignedSeconds: number;
  confidenceScore: number;
  reviewStatus: ReviewStatus;
  sourceType: SourceType;
  skus: WorkBlockSku[];
  outputs: WorkBlockOutput[];
  evidence: WorkBlockEvidence[];
  noiseEventIds: string[];
  /** Deterministic human-readable summary. AI must never invent beyond this. */
  generatedSummary: string;
  intervals: TimeInterval[];
};

export type NoiseDecision = {
  eventId: string;
  kind: "noise" | "evaluate" | "eligible";
  seconds: number;
  mergedIntoBlockKey: string | null;
  reason: string;
};

export type WorkBlockBuildResult = {
  blocks: WorkBlock[];
  noise: NoiseDecision[];
  timeline: {
    activeSeconds: number;
    idleSeconds: number;
    breakSeconds: number;
    elapsedSeconds: number;
    unassignedSeconds: number;
  };
  duplicateDecisions: {
    outputIdentityKey: string;
    decision: "unique" | "exact_duplicate" | "probable_duplicate" | "later_work";
    explanation: string;
  }[];
};
