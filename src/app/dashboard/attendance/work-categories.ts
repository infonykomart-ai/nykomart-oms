// 2026-12-04d — the Daily Work Report's Work Type and Work Status lists,
// moved out of daily-report-form.tsx so the 48-hour correction panel
// (submitted-report-manage.tsx) offers exactly the same options instead of a
// second copy that could drift from the entry form.

// 2026-08-17 — "TEAM WORK REPORT ME YE WORK OR UPDATE KARNE HAI" added a
// batch of Etsy/marketplace-specific Work Type options. Appended after the
// original list rather than merged into look-alike existing entries (e.g.
// "Tracking Check" vs. the pre-existing "Tracking Update & Check", "Update
// Social Media" vs. "Social Media") — deliberately not guessing which ones
// are meant to replace/merge with an existing option, since that's a real
// business decision, not a wording cleanup; both stay selectable until
// confirmed otherwise.
export const DAILY_WORK_CATEGORIES = [
  "Technical Work", "Tracking Update & Check", "Inventory Management", "Product Photography",
  "Product Uploading", "Listing Update", "Photo Edit", "Video Edit", "SEO", "Content / Blog",
  "Social Media", "Order Management", "Mail & Inbox", "Accounts & Billing", "Shipping & Customs",
  "Vendor & Stock", "Admin / Communication",
  "Tracking Update", "Shipment Dispatch Process (Invoicing, Booking, Data Manage)", "Etsy Report",
  "Mail to Inquiry", "Follow Etsy User", "Link Submission", "Ads Work", "Other Work", "Tracking Check",
  "Order Update & Sheet Update (All Etsy Three Portals)", "Vendor Date", "Update Social Media",
  "Other Work Language Update", "New Listing", "Update Listing New",
  "Other",
];

export const DAILY_WORK_STATUSES = ["Pending", "In Progress", "Completed", "Next Day Carry On"];

// "Carried Forward" is deliberately NOT in DAILY_WORK_STATUSES — it's a
// terminal, system-set status (only ever written by carryForwardDailyLog, see
// the Incomplete Work section), never a manually-selectable option.
export const CARRIED_FORWARD_STATUS = "Carried Forward";
