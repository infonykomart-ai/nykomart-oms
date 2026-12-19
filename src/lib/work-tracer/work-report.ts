// Work Done Report — merges desktop evidence (folders, files, websites,
// applications) with the OMS core fields (Daily Work Report work type,
// description, qty done, SKU remark and tasks) into one product-wise report.
//
// Pure module: no server/database imports so it can be unit tested anywhere.
// Rules:
//   * A product entry is created when a SKU is present in a file/folder name,
//     a block SKU, an OMS work log (description/remark SKU) or a task.
//   * Folder + website + OMS work for the same SKU merge into one entry.
//   * Counts are shown only when the employee stated them (qty done or an
//     explicit number in the description) or when SKUs are explicitly listed.
//     An unknown count stays null; it is never invented.
//   * Tracked active time (desktop intervals) and OMS reported time are kept
//     separate so they are never double-counted.
import { detectSkus, normalizeSku } from "./sku";
import { WORK_CATEGORIES, type WorkBlock, type WorkCategory } from "./types";

export const WORK_ITEM_TYPES = [
  "new_listing",
  "listing_update",
  "price_update",
  "language_update",
  "photo_edit",
  "video_edit",
  "social_post",
  "tracking_check",
  "shipment_invoice",
  "bill_work",
  "design_logo",
  "scene",
  "ads",
  "seo",
  "order_update",
  "mail",
  "meeting",
  "quotation",
  "report",
  "tech_web",
  "admin",
  "other",
] as const;

export type WorkItemType = (typeof WORK_ITEM_TYPES)[number];

export const WORK_ITEM_LABELS: Record<WorkItemType, string> = {
  new_listing: "New Listing",
  listing_update: "Listing Update",
  price_update: "Price Update",
  language_update: "Language Update",
  photo_edit: "Photo Edit",
  video_edit: "Video Edit",
  social_post: "Social Media Post",
  tracking_check: "Tracking Check",
  shipment_invoice: "Shipment / Invoice",
  bill_work: "Bill / Accounts",
  design_logo: "Logo / Banner / Design",
  scene: "Room Scene / 3D",
  ads: "Ads Work",
  seo: "SEO Work",
  order_update: "Order Update",
  mail: "Mail / Inquiry",
  meeting: "Meeting",
  quotation: "Quotation",
  report: "Report / Research",
  tech_web: "Tech / Website",
  admin: "Admin / Coordination",
  other: "Other Work",
};

export type CountBasis = "qty_done" | "explicit_text" | "sku_list" | "unknown";

export type ReportWorkItem = {
  id: string;
  source: "oms_log" | "task" | "desktop";
  category: string;
  workCategory: WorkCategory;
  workType: WorkItemType;
  workTypeLabel: string;
  description: string;
  count: number | null;
  countBasis: CountBasis;
  skus: string[];
  reportedSeconds: number;
  status: string | null;
};

export type WorkReportEntry = {
  key: string;
  kind: "product" | "work";
  title: string;
  skus: string[];
  workItems: ReportWorkItem[];
  sources: {
    portals: string[];
    stores: string[];
    folders: string[];
    files: string[];
  };
  activeSeconds: number;
  reportedSeconds: number;
};

export type WorkTypeSummary = {
  workType: WorkItemType;
  label: string;
  items: number;
  quantity: number;
  quantityKnownItems: number;
};

export type WorkReport = {
  date: string;
  entries: WorkReportEntry[];
  totals: {
    productEntries: number;
    workEntries: number;
    activeSeconds: number;
    reportedSeconds: number;
    uniqueSkus: number;
    workItemCount: number;
    byWorkType: WorkTypeSummary[];
  };
};

export type DailyLogRow = {
  id: string;
  category: string | null;
  description: string | null;
  qty_done: string | null;
  remark_sku: string | null;
  work_status: string | null;
  time_spent_seconds: number | null;
  submitted_at?: string | null;
};

export type TaskRow = {
  id: string;
  description: string | null;
  category: string | null;
  website: string | null;
  status: string | null;
  completed_at: string | null;
};

// Auto-generated desktop tracker rows (old "[Work Tracker]" prefix and the
// current clean title lines) are evidence, not employee-reported work items.
function isAutoTrackerRow(text: string): boolean {
  return (
    text.startsWith("[Work Tracker]") ||
    /^(Website work — |Application work — |Work in |General Desktop Activity|Desktop file activity outside a mapped folder)/.test(text)
  );
}

export function emptyWorkReport(date: string): WorkReport {
  return {
    date,
    entries: [],
    totals: {
      productEntries: 0,
      workEntries: 0,
      activeSeconds: 0,
      reportedSeconds: 0,
      uniqueSkus: 0,
      workItemCount: 0,
      byWorkType: [],
    },
  };
}

/** Map the Daily Work Report's Work Type to the unified work category list. */
export function mapToWorkCategory(category: string | null | undefined): WorkCategory {
  const c = (category ?? "").trim().toLowerCase();
  const pick = (value: WorkCategory): WorkCategory => value;
  if (/new listing|product upload/.test(c)) return pick("New Listing");
  if (/listing update|update listing|language update/.test(c)) return pick("Listing Update");
  if (/seo/.test(c)) return pick("SEO Work");
  if (/ads/.test(c)) return pick("Ads Management");
  if (/social/.test(c)) return pick("Social Media");
  if (/tracking|dispatch|shipping|customs/.test(c)) return pick("Tracking & Dispatch");
  if (/accounts|billing|bill payment/.test(c)) return pick("Accounts & Billing");
  if (/photo|video|design/.test(c)) return pick("Photo / Video / Design");
  if (/mail|inquiry/.test(c)) return pick("Mail & Inbox");
  if (/order/.test(c)) return pick("Order Management");
  if (/return|refund/.test(c)) return pick("Returns & Refunds");
  if (/quotation|b2b|alibaba|tradeindia/.test(c)) return pick("B2B Listing & Quotation");
  if (/technical|web|server/.test(c)) return pick("Tech & Web");
  if (/meeting|communication|admin/.test(c)) return pick("Internal Management");
  if (/report/.test(c)) return pick("Research");
  const fallback = WORK_CATEGORIES.includes(category as WorkCategory) ? (category as WorkCategory) : "Other Work";
  return fallback;
}

/** Classify what kind of work was done from the Work Type and description. */
export function classifyWorkType(category: string | null | undefined, description: string | null | undefined): WorkItemType {
  const cat = (category ?? "").trim().toLowerCase();
  const desc = (description ?? "").trim().toLowerCase();
  const text = `${cat} ${desc}`.trim();

  // Category-specific rules first so category names stay authoritative.
  if (/^ads?\b|ads work/.test(cat)) return "ads";
  if (cat === "seo") return "seo";
  if (/social/.test(cat)) return "social_post";
  if (/video/.test(cat)) return "video_edit";
  if (/photo|photography/.test(cat)) return "photo_edit";
  if (/new listing|product uploading/.test(cat)) return "new_listing";
  if (/listing update|update listing/.test(cat)) {
    if (/language/.test(text)) return "language_update";
    if (/price|discount/.test(text)) return "price_update";
    return "listing_update";
  }
  if (/tracking|shipment|shipping|dispatch/.test(cat)) {
    if (/invoice/.test(text)) return "shipment_invoice";
    if (/bill|payment/.test(text)) return "bill_work";
    return "tracking_check";
  }
  if (/accounts|billing/.test(cat)) return "bill_work";
  if (/order/.test(cat)) return "order_update";
  if (/mail|inquiry/.test(cat)) return "mail";
  if (/quotation|b2b/.test(cat)) return "quotation";
  if (/report/.test(cat)) return "report";
  if (/technical|web/.test(cat)) return "tech_web";
  if (/admin|communication/.test(cat)) return /meeting/.test(desc) ? "meeting" : "admin";

  // Generic/other categories: classify from the description.
  if (/language\s*update/.test(text)) return "language_update";
  if (/meeting|metting|discuss|call support/.test(desc)) return "meeting";
  if (/logo|banner/.test(desc)) return "design_logo";
  if (/room\s*seen|room\s*scene|\b3d\b/.test(desc)) return "scene";
  if (/price|discount/.test(desc) && /listing|update/.test(desc)) return "price_update";
  if (/new listing|listed products|product upload/.test(desc)) return "new_listing";
  if (/listing/.test(desc)) return "listing_update";
  if (/photo|thumbnail|catalogue/.test(desc)) return "photo_edit";
  if (/video/.test(desc)) return "video_edit";
  if (/social|instagram|facebook|pinterest|twitter|linkedin|\bpost\b|\bpin\b/.test(desc)) return "social_post";
  if (/invoice/.test(desc)) return "shipment_invoice";
  if (/tracking|awb|courier|parcel/.test(desc)) return "tracking_check";
  if (/bill|payment|accounts?/.test(desc)) return "bill_work";
  if (/order/.test(desc)) return "order_update";
  if (/quotation/.test(desc)) return "quotation";
  if (/mail|inquiry/.test(desc)) return "mail";
  if (/seo|keyword/.test(desc)) return "seo";
  if (/ads|campaign/.test(desc)) return "ads";
  if (/design|room|scene/.test(desc)) return "design_logo";
  return "other";
}

/**
 * Extract a work quantity. Priority: manual qty done -> explicit number in
 * description -> explicit SKU list count. Never invents a number.
 */
export function extractWorkCount(params: {
  qtyDone?: string | number | null;
  description?: string | null;
  skuCount?: number;
}): { count: number | null; basis: CountBasis } {
  const qtyRaw = typeof params.qtyDone === "number" ? String(params.qtyDone) : (params.qtyDone ?? "").trim();
  if (qtyRaw) {
    const match = /^(\d{1,6})(?:\s|$|[a-z])/i.exec(qtyRaw);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n >= 0 && n <= 100000) return { count: n, basis: "qty_done" };
    }
  }
  const desc = params.description ?? "";
  if (desc) {
    const patterns = [
      /\b(?:total|qty|quantity)\s*[-:=]\s*(\d{1,5})\b/i,
      /\b(\d{1,5})\s+(?:new\s+)?(?:listings?|products?|posts?|mails?|invoices?|bills?|orders?|skus?|photos?|catalogues?|disputes?|pages?|keywords?|campaigns?|tracking|items?|parcels?|quotations?|quotes?|banners?|logos?)\b/i,
      /\b(?:new\s+listing|listing\s+update|price\s+update|post|pin|ads?|mail|invoices?|tracking)\s*[-:=]\s*(\d{1,5})\b/i,
    ];
    for (const re of patterns) {
      const match = re.exec(desc);
      if (!match) continue;
      const n = Number(match[1]);
      if (Number.isFinite(n) && n > 0 && n <= 100000) return { count: n, basis: "explicit_text" };
    }
  }
  const skuCount = Math.max(0, Math.round(params.skuCount ?? 0));
  if (skuCount > 0) return { count: skuCount, basis: "sku_list" };
  return { count: null, basis: "unknown" };
}

function detectNormalizedSkus(text: string): string[] {
  return Array.from(new Set(detectSkus(text).map((s) => normalizeSku(s.normalized)).filter(Boolean)));
}

/**
 * The same OMS work log can be stored more than once (for example repeated
 * draft syncs). Collapse identical rows (category + description + qty) so one
 * done task and its stated count are never multiplied. A later duplicate's
 * remark SKU and higher time value are kept.
 */
function collapseDuplicateLogs<T extends DailyLogRow & { employee_id?: string }>(rows: T[], includeEmployee = false): T[] {
  const byKey = new Map<string, T>();
  for (const row of rows) {
    const desc = (row.description ?? "").trim().replace(/\s+/g, " ");
    const cat = (row.category ?? "").trim().toLowerCase();
    const qty = String(row.qty_done ?? "").trim();
    const key = `${includeEmployee ? row.employee_id ?? "" : ""}|${cat}|${desc}|${qty}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { ...row });
      continue;
    }
    const merged = { ...prev };
    if (!merged.remark_sku && row.remark_sku) merged.remark_sku = row.remark_sku;
    merged.time_spent_seconds = Math.max(Number(merged.time_spent_seconds) || 0, Number(row.time_spent_seconds) || 0);
    byKey.set(key, merged);
  }
  return Array.from(byKey.values());
}

export function buildWorkItemFromLog(row: DailyLogRow): ReportWorkItem | null {
  const description = (row.description ?? "").trim();
  const remark = (row.remark_sku ?? "").trim();
  if (!description && !remark && !(row.qty_done ?? "").trim()) return null;
  const skus = detectNormalizedSkus([remark, description].filter(Boolean).join(" "));
  const workType = classifyWorkType(row.category, description);
  const { count, basis } = extractWorkCount({
    qtyDone: row.qty_done,
    description,
    skuCount: skus.length,
  });
  const status = row.work_status
    ? `${row.work_status}${row.submitted_at ? "" : " (draft)"}`
    : row.submitted_at
      ? "Submitted"
      : "Draft";
  return {
    id: `log:${row.id}`,
    source: "oms_log",
    category: (row.category ?? "Other").trim() || "Other",
    workCategory: mapToWorkCategory(row.category),
    workType,
    workTypeLabel: WORK_ITEM_LABELS[workType],
    description: description.slice(0, 600),
    count,
    countBasis: basis,
    skus,
    reportedSeconds: Math.max(0, Math.round(Number(row.time_spent_seconds) || 0)),
    status,
  };
}

export function buildWorkItemFromTask(row: TaskRow): ReportWorkItem | null {
  const description = (row.description ?? "").trim();
  if (!description) return null;
  const skus = detectNormalizedSkus(description);
  const workType = classifyWorkType(row.category, description);
  return {
    id: `task:${row.id}`,
    source: "task",
    category: (row.category ?? "Task").trim() || "Task",
    workCategory: mapToWorkCategory(row.category),
    workType,
    workTypeLabel: WORK_ITEM_LABELS[workType],
    description: description.slice(0, 600),
    count: null,
    countBasis: "unknown",
    skus,
    reportedSeconds: 0,
    status: row.status ? `Task: ${row.status}` : "Task",
  };
}

export function buildWorkReport(params: {
  date: string;
  blocks: (WorkBlock & { id?: string })[];
  logs: DailyLogRow[];
  tasks?: TaskRow[];
}): WorkReport {
  const report = emptyWorkReport(params.date);
  // Exact SKU-set groups only. Overlapping groups (for example a range
  // "CJ-01 to CJ-03" and a single "CJ-02") stay separate so one shared SKU
  // never merges two different SKU groups into one product entry.
  const productEntries = new Map<string, WorkReportEntry>();
  const workEntries = new Map<string, WorkReportEntry>();
  const reportedItems: ReportWorkItem[] = [];

  const ensureWorkEntry = (key: string, workType: WorkItemType): WorkReportEntry => {
    let entry = workEntries.get(key);
    if (!entry) {
      entry = {
        key,
        kind: "work",
        title: WORK_ITEM_LABELS[workType],
        skus: [],
        workItems: [],
        sources: { portals: [], stores: [], folders: [], files: [] },
        activeSeconds: 0,
        reportedSeconds: 0,
      };
      workEntries.set(key, entry);
    }
    return entry;
  };

  const ensureProductEntry = (skus: string[]): WorkReportEntry => {
    const sorted = Array.from(new Set(skus.map((s) => normalizeSku(s)).filter(Boolean))).sort();
    const key = `sku:${sorted.join(",")}`;
    let entry = productEntries.get(key);
    if (!entry) {
      entry = {
        key,
        kind: "product",
        title: sorted.length === 1 ? sorted[0] : `${sorted.length} SKUs`,
        skus: sorted,
        workItems: [],
        sources: { portals: [], stores: [], folders: [], files: [] },
        activeSeconds: 0,
        reportedSeconds: 0,
      };
      productEntries.set(key, entry);
    }
    return entry;
  };

  const attachItem = (item: ReportWorkItem) => {
    const normalizedSkus = item.skus.map((s) => normalizeSku(s)).filter(Boolean);
    if (normalizedSkus.length > 0) {
      item = { ...item, skus: Array.from(new Set(normalizedSkus)).sort() };
      const entry = ensureProductEntry(item.skus);
      entry.workItems.push(item);
      if (item.source === "oms_log") entry.reportedSeconds += item.reportedSeconds;
      return;
    }
    const key = `work:${item.workCategory}:${item.workType}`;
    const entry = ensureWorkEntry(key, item.workType);
    entry.workItems.push(item);
    if (item.source === "oms_log") entry.reportedSeconds += item.reportedSeconds;
  };

  // 1. OMS Daily Work Report rows are the employee's own statement of work.
  for (const row of collapseDuplicateLogs(params.logs)) {
    const text = (row.description ?? "").trim();
    if (isAutoTrackerRow(text)) continue; // auto-derived from desktop drafts
    const item = buildWorkItemFromLog(row);
    if (!item) continue;
    reportedItems.push(item);
    attachItem(item);
  }

  // 2. Assigned tasks (category, description, status).
  for (const row of params.tasks ?? []) {
    const item = buildWorkItemFromTask(row);
    if (!item) continue;
    attachItem(item);
  }

  // 3. Desktop work blocks add observed time, websites, folders and files.
  for (const block of params.blocks) {
    const skus = Array.from(
      new Set(block.skus.map((s) => normalizeSku(s.masterSku || s.rawSku || s.channelSku || "")).filter(Boolean))
    );
    const workType = classifyWorkType(block.category, block.generatedSummary);
    const item: ReportWorkItem = {
      id: `block:${block.id ?? block.blockKey}`,
      source: "desktop",
      category: block.category,
      workCategory: block.category,
      workType,
      workTypeLabel: WORK_ITEM_LABELS[workType],
      description: (block.generatedSummary || `${block.portal ?? block.category}`).slice(0, 600),
      count: null,
      countBasis: "unknown",
      skus,
      reportedSeconds: 0,
      status: block.reviewStatus,
    };

    let entry: WorkReportEntry;
    if (skus.length > 0) {
      entry = ensureProductEntry(skus);
    } else {
      const key = `work:block:${block.category}:${block.portal ?? ""}`;
      entry = ensureWorkEntry(key, workType);
      entry.title = block.portal ? `${block.portal} — ${block.category}` : block.category;
    }
    entry.workItems.push(item);
    entry.activeSeconds += Math.max(0, block.activeDurationSeconds);
    if (block.portal) addUnique(entry.sources.portals, block.portal);
    if (block.store) addUnique(entry.sources.stores, block.store);
    for (const ev of block.evidence) {
      if (ev.evidenceType !== "file") continue;
      const ref = ev.evidenceReference.trim();
      if (/^folder:/i.test(ref)) addUnique(entry.sources.folders, ref.replace(/^folder:\s*/i, ""));
      else if (ref && entry.sources.files.length < 8) addUnique(entry.sources.files, ref.slice(0, 120));
    }
  }

  const entries: WorkReportEntry[] = [
    ...Array.from(productEntries.values()),
    ...Array.from(workEntries.values()).filter((e) => e.workItems.length > 0),
  ];

  // Totals from the employee's reported OMS work items (authoritative counts).
  const typeMap = new Map<WorkItemType, WorkTypeSummary>();
  for (const item of reportedItems) {
    const current = typeMap.get(item.workType) ?? {
      workType: item.workType,
      label: item.workTypeLabel,
      items: 0,
      quantity: 0,
      quantityKnownItems: 0,
    };
    current.items += 1;
    if (item.count != null) {
      current.quantity += item.count;
      current.quantityKnownItems += 1;
    }
    typeMap.set(item.workType, current);
  }

  const uniqueSkus = new Set<string>();
  for (const e of productEntries.values()) for (const s of e.skus) uniqueSkus.add(s);

  report.entries = entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "product" ? -1 : 1;
    return b.activeSeconds - a.activeSeconds || b.reportedSeconds - a.reportedSeconds || a.title.localeCompare(b.title);
  });
  report.totals = {
    productEntries: productEntries.size,
    workEntries: entries.filter((e) => e.kind === "work").length,
    activeSeconds: entries.reduce((sum, e) => sum + e.activeSeconds, 0),
    reportedSeconds: reportedItems.reduce((sum, i) => sum + i.reportedSeconds, 0),
    uniqueSkus: uniqueSkus.size,
    workItemCount: reportedItems.length,
    byWorkType: Array.from(typeMap.values()).sort((a, b) => b.quantity - a.quantity || b.items - a.items || a.label.localeCompare(b.label)),
  };
  return report;
}

function addUnique(list: string[], value: string) {
  if (value && !list.includes(value)) list.push(value);
}

export type AdminWorkDoneEmployee = {
  employeeId: string;
  employeeName: string;
  items: number;
  quantity: number;
  uniqueSkus: number;
  reportedSeconds: number;
  topWorkType: string | null;
};

export type AdminWorkDoneSummary = {
  date: string;
  totalItems: number;
  totalQuantity: number;
  uniqueSkus: number;
  reportedSeconds: number;
  byWorkType: WorkTypeSummary[];
  employees: AdminWorkDoneEmployee[];
};

export function buildAdminWorkDoneSummary(params: {
  date: string;
  logs: (DailyLogRow & { employee_id: string })[];
  employeeNames: Map<string, string>;
}): AdminWorkDoneSummary {
  const typeMap = new Map<WorkItemType, WorkTypeSummary>();
  const employeeMap = new Map<
    string,
    { items: number; quantity: number; skus: Set<string>; reportedSeconds: number; types: Map<WorkItemType, number> }
  >();
  const allSkus = new Set<string>();

  for (const row of collapseDuplicateLogs(params.logs, true)) {
    const text = (row.description ?? "").trim();
    if (isAutoTrackerRow(text)) continue;
    const item = buildWorkItemFromLog(row);
    if (!item) continue;
    const typeEntry = typeMap.get(item.workType) ?? {
      workType: item.workType,
      label: item.workTypeLabel,
      items: 0,
      quantity: 0,
      quantityKnownItems: 0,
    };
    typeEntry.items += 1;
    if (item.count != null) {
      typeEntry.quantity += item.count;
      typeEntry.quantityKnownItems += 1;
    }
    typeMap.set(item.workType, typeEntry);

    const emp = employeeMap.get(row.employee_id) ?? {
      items: 0,
      quantity: 0,
      skus: new Set<string>(),
      reportedSeconds: 0,
      types: new Map<WorkItemType, number>(),
    };
    emp.items += 1;
    if (item.count != null) emp.quantity += item.count;
    emp.reportedSeconds += item.reportedSeconds;
    for (const sku of item.skus) {
      emp.skus.add(sku);
      allSkus.add(sku);
    }
    emp.types.set(item.workType, (emp.types.get(item.workType) ?? 0) + 1);
    employeeMap.set(row.employee_id, emp);
  }

  const employees: AdminWorkDoneEmployee[] = Array.from(employeeMap.entries()).map(([employeeId, data]) => {
    const top = Array.from(data.types.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    return {
      employeeId,
      employeeName: params.employeeNames.get(employeeId) ?? "—",
      items: data.items,
      quantity: data.quantity,
      uniqueSkus: data.skus.size,
      reportedSeconds: data.reportedSeconds,
      topWorkType: top ? WORK_ITEM_LABELS[top[0]] : null,
    };
  });

  return {
    date: params.date,
    totalItems: employees.reduce((sum, e) => sum + e.items, 0),
    totalQuantity: employees.reduce((sum, e) => sum + e.quantity, 0),
    uniqueSkus: allSkus.size,
    reportedSeconds: employees.reduce((sum, e) => sum + e.reportedSeconds, 0),
    byWorkType: Array.from(typeMap.values()).sort((a, b) => b.quantity - a.quantity || b.items - a.items || a.label.localeCompare(b.label)),
    employees: employees.sort((a, b) => b.items - a.items || a.employeeName.localeCompare(b.employeeName)),
  };
}
