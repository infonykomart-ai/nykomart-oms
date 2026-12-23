// 2026-12-11 — shared shapes for the Meta Ads tabs. Plain types only, so both
// the server page and its client components can import them.
import type { SpendStatus } from "@/lib/meta-ads/spend-rules";

export type MetaAccountOption = { id: string; companyId: string; name: string; currency: string };

export type MetaCampaignOption = {
  id: string;
  name: string;
  currency: string;
  accountName: string;
  storeId: string | null;
  storeName: string;
  status: string;
  /** Date the campaign was closed (status ARCHIVED + end_date), or null. */
  closedOn: string | null;
};

export type MetaEntryRow = {
  id: string;
  campaignId: string;
  spendDate: string;
  campaignName: string;
  accountName: string;
  currency: string;
  amountSpent: number;
  exchangeRate: number;
  taxRate: number | null;
  paymentMethod: string | null;
  billingReference: string | null;
  amountInr: number;
  taxAmountInr: number;
  totalExpenseInr: number;
  impressions: number | null;
  clicks: number | null;
  linkClicks: number | null;
  reach: number | null;
  metaPurchases: number | null;
  metaPurchaseValue: number | null;
  status: SpendStatus;
  note: string | null;
  creatorName: string;
  createdAt: string;
};

export type MetaApprovalRow = {
  id: string;
  spendDate: string;
  campaignName: string;
  creatorName: string;
  currency: string;
  amountSpent: number;
  amountInr: number;
  taxAmountInr: number;
  totalExpenseInr: number;
  status: SpendStatus;
  note: string | null;
  createdAt: string;
};
