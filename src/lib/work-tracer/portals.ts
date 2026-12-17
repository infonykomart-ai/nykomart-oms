// Portal & store intelligence. Mappings are configuration data, not hardcoded
// branches in the engine. The database table `portal_mappings` can add or
// override rows without a desktop app update; the list below is the seed and
// offline fallback.
import type { ActivitySignal, PortalMapping, WorkCategory } from "./types";

export type AppMapping = {
  executable: string;
  applicationName: string;
  portalName: string;
  category: WorkCategory;
  activityType: string;
  priority: number;
};

export const DEFAULT_PORTAL_MAPPINGS: PortalMapping[] = [
  { domainPattern: "etsy.com", portalName: "Etsy", storeName: null, category: "Listing Update", activityType: "listing", priority: 80, isActive: true },
  { domainPattern: "sellercentral.amazon.com", portalName: "Amazon Seller Central", storeName: "Amazon", category: "Listing Update", activityType: "listing", priority: 85, isActive: true },
  { domainPattern: "advertising.amazon.com", portalName: "Amazon Advertising", storeName: "Amazon", category: "Ads Management", activityType: "ads", priority: 85, isActive: true },
  { domainPattern: "amazon.com", portalName: "Amazon", storeName: "Amazon", category: "Listing Update", activityType: "listing", priority: 70, isActive: true },
  { domainPattern: "amazon.in", portalName: "Amazon", storeName: "Amazon", category: "Listing Update", activityType: "listing", priority: 70, isActive: true },
  { domainPattern: "ebay.com", portalName: "eBay", storeName: "eBay", category: "Listing Update", activityType: "listing", priority: 80, isActive: true },
  { domainPattern: "tradeindia.com", portalName: "TradeIndia", storeName: "TradeIndia", category: "B2B Listing & Quotation", activityType: "b2b", priority: 80, isActive: true },
  { domainPattern: "alibaba.com", portalName: "Alibaba", storeName: "Alibaba", category: "B2B Listing & Quotation", activityType: "b2b", priority: 80, isActive: true },
  { domainPattern: "click4exports.com", portalName: "Click4Exports", storeName: "Click4Exports", category: "B2B Listing & Quotation", activityType: "b2b", priority: 80, isActive: true },
  { domainPattern: "bluedart.com", portalName: "BlueDart", storeName: null, category: "Tracking & Dispatch", activityType: "tracking", priority: 80, isActive: true },
  { domainPattern: "fedex.com", portalName: "FedEx", storeName: null, category: "Tracking & Dispatch", activityType: "tracking", priority: 80, isActive: true },
  { domainPattern: "ups.com", portalName: "UPS", storeName: null, category: "Tracking & Dispatch", activityType: "tracking", priority: 80, isActive: true },
  { domainPattern: "dhl.com", portalName: "DHL", storeName: null, category: "Tracking & Dispatch", activityType: "tracking", priority: 80, isActive: true },
  { domainPattern: "shipglobal.in", portalName: "ShipGlobal", storeName: null, category: "Tracking & Dispatch", activityType: "tracking", priority: 80, isActive: true },
  { domainPattern: "shiprocket.in", portalName: "Shiprocket", storeName: null, category: "Tracking & Dispatch", activityType: "tracking", priority: 80, isActive: true },
  { domainPattern: "cashfree.com", portalName: "Cashfree", storeName: null, category: "Accounts & Billing", activityType: "billing", priority: 80, isActive: true },
  { domainPattern: "tallyprime.com", portalName: "Tally", storeName: null, category: "Accounts & Billing", activityType: "billing", priority: 80, isActive: true },
  { domainPattern: "mail.google.com", portalName: "Gmail", storeName: null, category: "Mail & Inbox", activityType: "mail", priority: 90, isActive: true },
  { domainPattern: "gmail.com", portalName: "Gmail", storeName: null, category: "Mail & Inbox", activityType: "mail", priority: 85, isActive: true },
  { domainPattern: "docs.google.com", portalName: "Google Docs", storeName: null, category: "Mail & Inbox", activityType: "document", priority: 75, isActive: true },
  { domainPattern: "sheets.google.com", portalName: "Google Sheets", storeName: null, category: "Accounts & Billing", activityType: "spreadsheet", priority: 75, isActive: true },
  { domainPattern: "web.whatsapp.com", portalName: "WhatsApp Web", storeName: null, category: "Mail & Inbox", activityType: "communication", priority: 80, isActive: true },
  { domainPattern: "instagram.com", portalName: "Instagram", storeName: null, category: "Social Media", activityType: "social", priority: 80, isActive: true },
  { domainPattern: "facebook.com", portalName: "Facebook", storeName: null, category: "Social Media", activityType: "social", priority: 80, isActive: true },
  { domainPattern: "pinterest.com", portalName: "Pinterest", storeName: null, category: "Social Media", activityType: "social", priority: 80, isActive: true },
  { domainPattern: "linkedin.com", portalName: "LinkedIn", storeName: null, category: "Social Media", activityType: "social", priority: 80, isActive: true },
  { domainPattern: "canva.com", portalName: "Canva", storeName: null, category: "Photo / Video / Design", activityType: "design", priority: 80, isActive: true },
  { domainPattern: "capcut.com", portalName: "CapCut", storeName: null, category: "Photo / Video / Design", activityType: "video", priority: 80, isActive: true },
  { domainPattern: "chatgpt.com", portalName: "ChatGPT", storeName: null, category: "Research", activityType: "research", priority: 75, isActive: true },
  { domainPattern: "google.com", portalName: "Google Search", storeName: null, category: "Research", activityType: "research", priority: 40, isActive: true },
];

export const DEFAULT_APP_MAPPINGS: AppMapping[] = [
  { executable: "excel.exe", applicationName: "Microsoft Excel", portalName: "Excel", category: "Accounts & Billing", activityType: "spreadsheet", priority: 50 },
  { executable: "winword.exe", applicationName: "Microsoft Word", portalName: "Word", category: "Mail & Inbox", activityType: "document", priority: 50 },
  { executable: "acrobat.exe", applicationName: "Adobe Acrobat", portalName: "PDF", category: "Accounts & Billing", activityType: "document", priority: 50 },
  { executable: "acrord32.exe", applicationName: "Adobe Acrobat", portalName: "PDF", category: "Accounts & Billing", activityType: "document", priority: 50 },
  { executable: "photoshop.exe", applicationName: "Adobe Photoshop", portalName: "Photoshop", category: "Photo / Video / Design", activityType: "design", priority: 60 },
  { executable: "illustrator.exe", applicationName: "Adobe Illustrator", portalName: "Illustrator", category: "Photo / Video / Design", activityType: "design", priority: 60 },
  { executable: "mstsc.exe", applicationName: "Remote Desktop", portalName: "Remote Desktop", category: "Tech & Web", activityType: "support", priority: 60 },
  { executable: "filezilla.exe", applicationName: "FileZilla", portalName: "FileZilla", category: "Tech & Web", activityType: "support", priority: 60 },
];

const ETSY_STORES = ["Therugara", "Thedecorhouseindia", "Handloom Decor", "Jpur Arts"];

export type PortalMatch = {
  portal: string;
  store: string | null;
  category: WorkCategory;
  activityType: string;
  priority: number;
  matchedBy: "domain" | "application" | "executable" | "none";
};

function domainMatches(pattern: string, host: string): boolean {
  return host === pattern || host.endsWith(`.${pattern}`);
}

/** Keep only a host name; full URLs, paths and query strings are rejected. */
export function normalizeDomain(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  if (value.includes("://")) {
    try {
      value = new URL(value).hostname;
    } catch {
      return null;
    }
  }
  value = value.replace(/^www\./, "").replace(/\/.*$/, "");
  if (!value || /\s/.test(value) || value.length > 100) return null;
  return value;
}

function storeHint(signal: Pick<ActivitySignal, "label" | "fileName" | "folderDisplayName">): string | null {
  const text = `${signal.label ?? ""} ${signal.fileName ?? ""} ${signal.folderDisplayName ?? ""}`.toLowerCase();
  for (const store of ETSY_STORES) {
    if (text.includes(store.toLowerCase())) return store;
  }
  return null;
}

export function matchPortal(
  signal: Pick<ActivitySignal, "domain" | "applicationName" | "executableName" | "label" | "fileName" | "folderDisplayName">,
  mappings: PortalMapping[] = DEFAULT_PORTAL_MAPPINGS,
  appMappings: AppMapping[] = DEFAULT_APP_MAPPINGS
): PortalMatch {
  const candidates: PortalMatch[] = [];
  const host = normalizeDomain(signal.domain);
  if (host) {
    for (const m of mappings) {
      if (!m.isActive) continue;
      const pattern = normalizeDomain(m.domainPattern);
      if (!pattern) continue;
      if (domainMatches(pattern, host)) {
        candidates.push({
          portal: m.portalName,
          store: m.storeName ?? (m.portalName.toLowerCase() === "etsy" ? storeHint(signal) : null),
          category: m.category,
          activityType: m.activityType,
          priority: m.priority + (pattern === host ? 5 : 0),
          matchedBy: "domain",
        });
      }
    }
  }
  const exe = (signal.executableName ?? "").trim().toLowerCase();
  const app = (signal.applicationName ?? "").trim().toLowerCase();
  for (const m of appMappings) {
    const executable = m.executable.toLowerCase();
    const matched =
      (exe && exe === executable) ||
      (!exe && app && app === m.applicationName.toLowerCase());
    if (matched) {
      candidates.push({
        portal: m.portalName,
        store: null,
        category: m.category,
        activityType: m.activityType,
        priority: m.priority,
        matchedBy: exe ? "executable" : "application",
      });
    }
  }
  if (candidates.length === 0) {
    return {
      portal: signal.applicationName || signal.executableName || "Unassigned",
      store: null,
      category: "Other Work",
      activityType: "unknown",
      priority: 0,
      matchedBy: "none",
    };
  }
  candidates.sort((a, b) => b.priority - a.priority || a.portal.localeCompare(b.portal));
  return candidates[0];
}

/** Normalize a stored portal_mappings row from the database. */
export function parsePortalMappingRow(row: Record<string, unknown>): PortalMapping | null {
  const domainPattern = typeof row.domain_pattern === "string" ? row.domain_pattern : "";
  const portalName = typeof row.portal_name === "string" ? row.portal_name : "";
  const category = typeof row.category === "string" ? row.category : "";
  if (!domainPattern || !portalName) return null;
  return {
    id: typeof row.id === "string" ? row.id : undefined,
    domainPattern,
    portalName,
    storeName: typeof row.store_name === "string" && row.store_name.trim() ? row.store_name : null,
    category: (category || "Other Work") as WorkCategory,
    activityType: typeof row.activity_type === "string" ? row.activity_type : "general",
    priority: typeof row.priority === "number" ? row.priority : 50,
    isActive: row.is_active !== false,
  };
}
