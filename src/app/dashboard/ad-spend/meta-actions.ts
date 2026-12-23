"use server";

// 2026-12-11 — Meta Ads tabs inside Store Ad Spend: the write side.
//
// Manual entry only for this phase (owner decision: "app se manual data dalna
// hai"). Everything here is server-checked:
//   • capability (entry / review / approve) — the client button is only a hint;
//   • company scope (the campaign must belong to the acting company);
//   • money is recomputed here, never trusted from the form;
//   • an APPROVED row is frozen — its status cannot move again;
//   • every create / edit / status change is written to the existing
//     audit_log through logAudit(), so there is one audit trail, not two.
import { requireCapability, getAuthedEmployee } from "@/lib/auth/require-capability";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { logAudit } from "@/lib/audit/log-audit";
import { computeAmounts, nextStatus, type EntryAction, type SpendStatus } from "@/lib/meta-ads/spend-rules";
import { canAccessMetaStore, visibleMetaStoreId, type AdSpendStoreScope } from "./store-scope";

export type MetaActionState = { error: string | null; success: boolean; message: string };
const OK = (message: string): MetaActionState => ({ error: null, success: true, message });
const FAIL = (error: string): MetaActionState => ({ error, success: false, message: "" });

function str(fd: FormData, key: string): string {
  return String(fd.get(key) ?? "").trim();
}
function num(fd: FormData, key: string): number | null {
  const raw = str(fd, key);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}
function intOrNull(fd: FormData, key: string): number | null {
  const n = num(fd, key);
  return n == null ? null : Math.trunc(n);
}

const PATH = "/dashboard/ad-spend";

/** 2026-12-12 — Meta writes follow the same Store Access as the reads: the
 *  acting login's scope (ad_spend_report_all = every store incl. company-wide
 *  campaigns; otherwise only its assigned stores). employee.storeIds already
 *  unions Store Access + leave coverage. */
function storeScopeOf(employee: { companyIds: string[]; storeIds: string[]; capabilities: string[] }): AdSpendStoreScope {
  return {
    companyIds: employee.companyIds,
    assignedStoreIds: employee.storeIds,
    canSeeAllStores: employee.capabilities.includes("ad_spend_report_all"),
  };
}

/** New ad account (name + currency). Kept here so a campaign can be created
 *  without leaving the module. */
export async function createAdAccount(_prev: MetaActionState, fd: FormData): Promise<MetaActionState> {
  const employee = await requireCapability("meta_ads_approve");
  const name = str(fd, "name");
  const currency = str(fd, "currency").toUpperCase() || "USD";
  if (!name) return FAIL("Ad account name is required.");

  const supabase = createServiceRoleClient();
  const { data, error } = await supabase
    .from("ad_accounts")
    .insert({
      company_id: employee.currentCompanyId,
      platform_code: "meta",
      name,
      currency,
      external_account_id: str(fd, "external_account_id") || null,
    })
    .select("id")
    .single();
  if (error) return FAIL(error.message);

  await logAudit(supabase, {
    companyId: employee.currentCompanyId,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "meta_ad_account.created",
    entityType: "ad_account",
    entityId: data.id,
    entityLabel: name,
  });
  revalidatePath(PATH);
  return OK(`Ad account "${name}" added.`);
}

export async function createCampaign(_prev: MetaActionState, fd: FormData): Promise<MetaActionState> {
  const employee = await requireCapability("meta_ads_entry");
  const supabase = createServiceRoleClient();

  const adAccountId = str(fd, "ad_account_id");
  const name = str(fd, "name");
  if (!adAccountId) return FAIL("Choose an ad account first.");
  if (!name) return FAIL("Campaign name is required.");

  const { data: account } = await supabase
    .from("ad_accounts")
    .select("id, currency")
    .eq("id", adAccountId)
    .eq("company_id", employee.currentCompanyId)
    .is("deleted_at", null)
    .maybeSingle();
  if (!account) return FAIL("That ad account does not belong to this company.");

  const storeId = str(fd, "store_id") || null;
  // 2026-12-12 — a store-tied campaign may only be created for a store this
  // login has access to; a company-wide campaign (no store) stays with
  // ad_spend_report_all logins, who also see it in their calculations.
  if (!canAccessMetaStore(storeId, storeScopeOf(employee))) {
    return FAIL(
      storeId
        ? "That store is not in your Store Access. Ask an admin to assign it, or choose a store you can work on."
        : "Company-wide campaigns can only be created by a login with the complete-report access (ad_spend_report_all). Choose one of your stores instead.",
    );
  }
  const dailyBudget = num(fd, "daily_budget");
  const lifetimeBudget = num(fd, "lifetime_budget");
  const budgetType = str(fd, "budget_type") === "LIFETIME" ? "LIFETIME" : "DAILY";

  const { data, error } = await supabase
    .from("ad_campaigns")
    .insert({
      company_id: employee.currentCompanyId,
      ad_account_id: adAccountId,
      store_id: storeId,
      name,
      objective: str(fd, "objective") || null,
      status: "ACTIVE",
      budget_type: budgetType,
      daily_budget: dailyBudget,
      lifetime_budget: lifetimeBudget,
      currency: account.currency,
      start_date: str(fd, "start_date") || null,
      end_date: str(fd, "end_date") || null,
      created_by_employee_id: employee.id,
    })
    .select("id")
    .single();
  if (error) return FAIL(error.message);

  await logAudit(supabase, {
    companyId: employee.currentCompanyId,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "meta_campaign.created",
    entityType: "ad_campaign",
    entityId: data.id,
    entityLabel: name,
    changes: { daily_budget: dailyBudget, lifetime_budget: lifetimeBudget, budget_type: budgetType },
  });
  revalidatePath(PATH);
  return OK(`Campaign "${name}" created.`);
}

/**
 * 2026-12-12 — "FACEBOOK INSTAGRAM KA ACCOUNT ADD KARNE KA OPTION HO ...
 * ACCORDING TO COMPANY": one account per company, added by name (no API
 * integration). Saving again renames it; a second account is never created.
 */
export async function saveMetaAccount(_prev: MetaActionState, fd: FormData): Promise<MetaActionState> {
  const employee = await requireCapability("meta_ads_approve");
  const supabase = createServiceRoleClient();
  const companyId = str(fd, "company_id") || employee.currentCompanyId;
  if (!employee.companyIds.includes(companyId)) return FAIL("That company is not yours.");

  const name = str(fd, "account_name");
  const currency = (str(fd, "currency") || "INR").toUpperCase();
  const externalId = str(fd, "external_account_id") || null;
  if (!name) return FAIL("Account name is required.");

  const { data: existing } = await supabase
    .from("ad_accounts")
    .select("id")
    .eq("company_id", companyId)
    .eq("platform_code", "meta")
    .is("deleted_at", null)
    .order("created_at")
    .limit(1)
    .maybeSingle();

  let accountId = existing?.id ?? null;
  if (accountId) {
    const { error } = await supabase
      .from("ad_accounts")
      .update({ name, currency, external_account_id: externalId, updated_at: new Date().toISOString() })
      .eq("id", accountId);
    if (error) return FAIL(error.message);
  } else {
    const { data, error } = await supabase
      .from("ad_accounts")
      .insert({ company_id: companyId, platform_code: "meta", name, currency, external_account_id: externalId })
      .select("id")
      .single();
    if (error) return FAIL(error.message);
    accountId = data.id;
  }

  await logAudit(supabase, {
    companyId,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "meta_ad_account.saved",
    entityType: "ad_account",
    entityId: accountId,
    entityLabel: name,
    changes: { currency },
  });
  revalidatePath(PATH);
  return OK(`Facebook / Instagram account "${name}" saved.`);
}

/**
 * 2026-12-12 — "STORE NAME ALLREADY SYSTEM ME HAI TO VAHA SE SELECT HO JAYE":
 * the store comes from the existing store master (validated against the
 * login's companies), only the campaign name is typed. Saving the same store
 * again renames that store's campaign instead of adding a second one.
 */
export async function saveStoreCampaign(_prev: MetaActionState, fd: FormData): Promise<MetaActionState> {
  const employee = await requireCapability("meta_ads_approve");
  const supabase = createServiceRoleClient();

  const storeId = str(fd, "store_id");
  const name = str(fd, "campaign_name");
  if (!storeId) return FAIL("Choose a store.");
  if (!name) return FAIL("Campaign name is required.");

  const { data: store } = await supabase
    .from("stores")
    .select("id, name, company_id")
    .eq("id", storeId)
    .in("company_id", employee.companyIds)
    .maybeSingle();
  if (!store) return FAIL("That store is not in your company.");
  if (!canAccessMetaStore(store.id, storeScopeOf(employee))) {
    return FAIL("That store is not in your Store Access. Ask an admin to assign it before setting up its Meta campaign.");
  }

  const { data: account } = await supabase
    .from("ad_accounts")
    .select("id, currency")
    .eq("company_id", store.company_id)
    .eq("platform_code", "meta")
    .is("deleted_at", null)
    .order("created_at")
    .limit(1)
    .maybeSingle();
  if (!account) return FAIL("Add the Facebook / Instagram account for this company first.");

  const { data: existing } = await supabase
    .from("ad_campaigns")
    .select("id")
    .eq("company_id", store.company_id)
    .eq("store_id", storeId)
    .is("deleted_at", null)
    .order("created_at")
    .limit(1)
    .maybeSingle();

  if (existing) {
    const { error } = await supabase
      .from("ad_campaigns")
      .update({ name, ad_account_id: account.id, currency: account.currency, updated_at: new Date().toISOString() })
      .eq("id", existing.id);
    if (error) return FAIL(error.message);
  } else {
    const { error } = await supabase.from("ad_campaigns").insert({
      company_id: store.company_id,
      ad_account_id: account.id,
      store_id: storeId,
      name,
      currency: account.currency,
      status: "ACTIVE",
      budget_type: "DAILY",
      created_by_employee_id: employee.id,
    });
    if (error) return FAIL(error.message);
  }

  await logAudit(supabase, {
    companyId: store.company_id,
    employeeId: employee.id,
    employeeName: employee.name,
    action: existing ? "meta_campaign.renamed" : "meta_campaign.created",
    entityType: "ad_campaign",
    entityId: existing?.id ?? null,
    entityLabel: `${store.name} — ${name}`,
  });
  revalidatePath(PATH);
  return OK(`Campaign "${name}" saved for ${store.name}.`);
}

/**
 * 2026-12-23 — "campaign band kab kiya": close a store's campaign with the
 * date it was stopped. Stored on the existing campaign row (status ARCHIVED +
 * end_date = closed date), so no migration is needed. The Daily Ad Report
 * sheet then names the close date for that store.
 */
export async function closeStoreCampaign(_prev: MetaActionState, fd: FormData): Promise<MetaActionState> {
  const employee = await requireCapability("meta_ads_approve");
  const supabase = createServiceRoleClient();

  const storeId = str(fd, "store_id");
  const closedDate = str(fd, "closed_date");
  if (!storeId) return FAIL("Choose a store.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(closedDate)) return FAIL("Choose the date the campaign was closed.");

  const { data: store } = await supabase
    .from("stores")
    .select("id, name, company_id")
    .eq("id", storeId)
    .in("company_id", employee.companyIds)
    .maybeSingle();
  if (!store) return FAIL("That store is not in your company.");
  if (!canAccessMetaStore(store.id, storeScopeOf(employee))) {
    return FAIL("That store is not in your Store Access. Ask an admin to assign it before closing its Meta campaign.");
  }

  const { data: existing } = await supabase
    .from("ad_campaigns")
    .select("id, name, status")
    .eq("company_id", store.company_id)
    .eq("store_id", storeId)
    .is("deleted_at", null)
    .order("created_at")
    .limit(1)
    .maybeSingle();
  if (!existing) return FAIL("This store has no Meta campaign yet. Save a campaign first.");

  const { error } = await supabase
    .from("ad_campaigns")
    .update({ status: "ARCHIVED", end_date: closedDate, updated_at: new Date().toISOString() })
    .eq("id", existing.id);
  if (error) return FAIL(error.message);

  await logAudit(supabase, {
    companyId: store.company_id,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "meta_campaign.closed",
    entityType: "ad_campaign",
    entityId: existing.id,
    entityLabel: `${store.name} — ${existing.name}`,
    changes: { status: { from: existing.status, to: "ARCHIVED" }, closed_on: closedDate },
  });
  revalidatePath(PATH);
  return OK(`Campaign "${existing.name}" for ${store.name} closed on ${closedDate}.`);
}

/**
 * Create or update one day of spend. `entry_id` present = edit.
 * Recomputes INR + tax; refuses an exact duplicate day instead of silently
 * overwriting it (the list shows the existing row and its Edit button).
 */
export async function saveSpendEntry(_prev: MetaActionState, fd: FormData): Promise<MetaActionState> {
  const employee = await requireCapability("meta_ads_entry");
  const supabase = createServiceRoleClient();

  const entryId = str(fd, "entry_id");
  const campaignId = str(fd, "campaign_id");
  const spendDate = str(fd, "spend_date");
  const currency = str(fd, "currency").toUpperCase() || "USD";
  const amount = num(fd, "amount_spent") ?? 0;
  const rate = num(fd, "exchange_rate") ?? 0;
  const taxRate = num(fd, "tax_rate");
  const submitNow = str(fd, "submit_now") === "1";

  if (!campaignId) return FAIL("Choose a campaign.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(spendDate)) return FAIL("Choose the advertising date.");
  if (amount < 0) return FAIL("Spend cannot be negative.");
  if (rate <= 0) return FAIL("Exchange rate must be greater than 0.");

  const { data: campaign } = await supabase
    .from("ad_campaigns")
    .select("id, name, ad_account_id, store_id, currency")
    .eq("id", campaignId)
    .eq("company_id", employee.currentCompanyId)
    .is("deleted_at", null)
    .maybeSingle();
  if (!campaign) return FAIL("That campaign does not belong to this company.");
  // 2026-12-12 — the money entry follows Store Access too: only a campaign of
  // one of the login's stores (or a company-wide campaign, for
  // ad_spend_report_all) can be entered on, exactly what the form lists.
  if (!canAccessMetaStore(campaign.store_id, storeScopeOf(employee))) {
    return FAIL("That campaign is not for a store you have access to. Choose a campaign of one of your stores.");
  }

  const amounts = computeAmounts(amount, rate, taxRate);
  const adSetId = str(fd, "ad_set_id") || null;
  const adId = str(fd, "ad_id") || null;

  const base = {
    company_id: employee.currentCompanyId,
    store_id: campaign.store_id,
    ad_account_id: campaign.ad_account_id,
    campaign_id: campaign.id,
    ad_set_id: adSetId,
    ad_id: adId,
    spend_date: spendDate,
    currency,
    amount_spent: amount,
    exchange_rate: rate,
    amount_inr: amounts.amountInr,
    tax_rate: taxRate,
    tax_amount_inr: amounts.taxAmountInr,
    total_expense_inr: amounts.totalExpenseInr,
    impressions: intOrNull(fd, "impressions"),
    reach: intOrNull(fd, "reach"),
    clicks: intOrNull(fd, "clicks"),
    link_clicks: intOrNull(fd, "link_clicks"),
    meta_purchases: intOrNull(fd, "meta_purchases"),
    meta_purchase_value: num(fd, "meta_purchase_value"),
    payment_method: str(fd, "payment_method") || null,
    billing_reference: str(fd, "billing_reference") || null,
    notes: str(fd, "notes") || null,
    updated_at: new Date().toISOString(),
  };

  if (entryId) {
    const { data: existing } = await supabase
      .from("ad_spend_entries")
      .select("id, status, store_id, campaign_id, created_by_employee_id, amount_spent, amount_inr, total_expense_inr, spend_date")
      .eq("id", entryId)
      .eq("company_id", employee.currentCompanyId)
      .is("deleted_at", null)
      .maybeSingle();
    if (!existing) return FAIL("That entry was not found.");
    // Editing may not move an entry onto a campaign outside the login's scope
    // (checked above) and must not touch an entry whose own store is outside
    // it either — the same rule the read list applies.
    if (!canAccessMetaStore(visibleMetaStoreId(existing.store_id, campaign.store_id), storeScopeOf(employee))) {
      return FAIL("That entry is not for a store you have access to.");
    }
    if (existing.status === "APPROVED") return FAIL("An approved entry cannot be changed.");
    // A submitted / verified entry is in someone's queue. Changing the money
    // under them would be a silent edit, so the reviewer sends it back first
    // (Correction required), and only then is it editable again.
    if (!["DRAFT", "REJECTED", "CORRECTION_REQUIRED"].includes(existing.status)) {
      return FAIL("This entry is already submitted. Ask the reviewer to send it back for correction.");
    }
    if (existing.created_by_employee_id !== employee.id && !employee.capabilities.includes("meta_ads_review")) {
      return FAIL("You can only edit your own entries.");
    }

    const { error } = await supabase
      .from("ad_spend_entries")
      .update({
        ...base,
        status: submitNow ? "SUBMITTED" : existing.status,
        ...(submitNow ? { submitted_at: new Date().toISOString() } : {}),
      })
      .eq("id", entryId);
    if (error) return FAIL(error.message);

    await logAudit(supabase, {
      companyId: employee.currentCompanyId,
      employeeId: employee.id,
      employeeName: employee.name,
      action: "meta_ad_spend.updated",
      entityType: "ad_spend_entry",
      entityId: entryId,
      entityLabel: `${campaign.name} ${spendDate}`,
      changes: {
        amount_inr: { from: existing.amount_inr, to: amounts.amountInr },
        total_expense_inr: { from: existing.total_expense_inr, to: amounts.totalExpenseInr },
      },
    });
    revalidatePath(PATH);
    return OK(`Entry updated — ${campaign.name}, ${spendDate}.`);
  }

  // Duplicate guard, same grain as the unique index in the migration.
  let dupQuery = supabase
    .from("ad_spend_entries")
    .select("id")
    .eq("campaign_id", campaign.id)
    .eq("spend_date", spendDate)
    .is("deleted_at", null);
  dupQuery = adSetId ? dupQuery.eq("ad_set_id", adSetId) : dupQuery.is("ad_set_id", null);
  dupQuery = adId ? dupQuery.eq("ad_id", adId) : dupQuery.is("ad_id", null);
  const { data: duplicate } = await dupQuery.maybeSingle();
  if (duplicate) {
    return FAIL(`This campaign already has an entry for ${spendDate}. Open that row and use Edit.`);
  }

  const { data, error } = await supabase
    .from("ad_spend_entries")
    .insert({
      ...base,
      status: submitNow ? "SUBMITTED" : "DRAFT",
      created_by_employee_id: employee.id,
      submitted_at: submitNow ? new Date().toISOString() : null,
    })
    .select("id")
    .single();
  if (error) return FAIL(error.message);

  await logAudit(supabase, {
    companyId: employee.currentCompanyId,
    employeeId: employee.id,
    employeeName: employee.name,
    action: submitNow ? "meta_ad_spend.submitted" : "meta_ad_spend.drafted",
    entityType: "ad_spend_entry",
    entityId: data.id,
    entityLabel: `${campaign.name} ${spendDate}`,
    changes: {
      amount_spent: amount,
      currency,
      exchange_rate: rate,
      amount_inr: amounts.amountInr,
      tax_amount_inr: amounts.taxAmountInr,
      total_expense_inr: amounts.totalExpenseInr,
    },
  });
  revalidatePath(PATH);
  return OK(
    `Saved ${currency} ${amount.toFixed(2)} = ${amounts.totalExpenseInr.toFixed(2)} INR${
      submitNow ? " and sent for approval." : " as a draft."
    }`,
  );
}

/**
 * Approval workflow. One action, explicit transitions:
 *   submit (owner) → review/verify (reviewer) → approve (approver)
 *   reject / correction (reviewer)
 * The old status is re-read here; an unexpected value is refused rather than
 * forced, and the change is appended to ad_spend_approvals (history).
 */
export async function setEntryStatus(_prev: MetaActionState, fd: FormData): Promise<MetaActionState> {
  const entryId = str(fd, "entry_id");
  const action = str(fd, "entry_action") as EntryAction;
  const note = str(fd, "note") || null;
  if (!entryId) return FAIL("Entry is missing.");
  if (!["submit", "review", "verify", "approve", "reject", "correction"].includes(action)) {
    return FAIL("Unknown action.");
  }

  const reviewActions: EntryAction[] = ["review", "verify", "reject", "correction"];
  const employee =
    action === "submit"
      ? await requireCapability("meta_ads_entry")
      : action === "approve"
        ? await requireCapability("meta_ads_approve")
        : reviewActions.includes(action)
          ? await requireCapability("meta_ads_review")
          : await getAuthedEmployee();

  const supabase = createServiceRoleClient();

  // Status moves only need the entry's store; its campaign's store is the
  // fallback for legacy rows whose entry store was never copied.
  async function campaignOf(campaignId: string) {
    const { data } = await supabase
      .from("ad_campaigns")
      .select("store_id")
      .eq("id", campaignId)
      .maybeSingle();
    return data;
  }

  const { data: entry } = await supabase
    .from("ad_spend_entries")
    .select("id, status, store_id, created_by_employee_id, spend_date, campaign_id, total_expense_inr")
    .eq("id", entryId)
    .eq("company_id", employee.currentCompanyId)
    .is("deleted_at", null)
    .maybeSingle();
  if (!entry) return FAIL("Entry not found.");

  // 2026-12-12 — a status move follows the same Store Access scope: an entry
  // of a store outside this login's access cannot be submitted, reviewed or
  // approved here, and never appears in this login's approval queue.
  const entryCampaign = await campaignOf(entry.campaign_id);
  if (!canAccessMetaStore(entry.store_id ?? entryCampaign?.store_id ?? null, storeScopeOf(employee))) {
    return FAIL("That entry is not for a store you have access to.");
  }

  const from = entry.status as SpendStatus;
  const to = nextStatus(from, action);
  if (!to) return FAIL(`Cannot ${action} an entry that is ${from.toLowerCase().replace(/_/g, " ")}.`);
  if (action === "submit" && entry.created_by_employee_id !== employee.id && !employee.capabilities.includes("meta_ads_review")) {
    return FAIL("You can only submit your own entries.");
  }
  if ((action === "reject" || action === "correction") && !note) {
    return FAIL("Add a note so the employee knows what to fix.");
  }

  const nowIso = new Date().toISOString();
  const patch: {
    status: SpendStatus;
    status_note: string | null;
    updated_at: string;
    submitted_at?: string;
    verified_by_employee_id?: string;
    verified_at?: string;
    approved_by_employee_id?: string;
    approved_at?: string;
  } = { status: to, status_note: note, updated_at: nowIso };
  if (action === "submit") patch.submitted_at = nowIso;
  if (action === "verify") {
    patch.verified_by_employee_id = employee.id;
    patch.verified_at = nowIso;
  }
  if (action === "approve") {
    patch.approved_by_employee_id = employee.id;
    patch.approved_at = nowIso;
  }

  const { error } = await supabase.from("ad_spend_entries").update(patch).eq("id", entryId);
  if (error) return FAIL(error.message);

  await supabase.from("ad_spend_approvals").insert({
    company_id: employee.currentCompanyId,
    entry_id: entryId,
    action: action === "correction" ? "request_correction" : action === "review" ? "start_review" : action === "submit" ? "resubmit" : action,
    from_status: from,
    to_status: to,
    note,
    actor_employee_id: employee.id,
  });

  await logAudit(supabase, {
    companyId: employee.currentCompanyId,
    employeeId: employee.id,
    employeeName: employee.name,
    action: `meta_ad_spend.${action}`,
    entityType: "ad_spend_entry",
    entityId: entryId,
    entityLabel: entry.spend_date,
    changes: { status: { from, to }, note },
  });

  revalidatePath(PATH);
  return OK(`Entry moved to ${to.replace(/_/g, " ").toLowerCase()}.`);
}
