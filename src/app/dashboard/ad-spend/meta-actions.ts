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
 * 2026-12-12 — the one-time setup, done from the Daily Entry section:
 * ONE Meta account for the company (Facebook + Instagram share it) and one
 * campaign per store (ETSY — 1, AMAZON — 1, …). Re-saving renames; it never
 * creates a second account, so the dashboard cannot split into two accounts.
 * Fields arrive as `campaign_<storeId>`; a blank box leaves that store alone.
 */
export async function saveMetaSetup(_prev: MetaActionState, fd: FormData): Promise<MetaActionState> {
  const employee = await requireCapability("meta_ads_approve");
  const supabase = createServiceRoleClient();
  const companyId = employee.currentCompanyId;

  const accountName = str(fd, "account_name") || "Meta — Facebook & Instagram";
  const currency = (str(fd, "currency") || "INR").toUpperCase();
  const externalId = str(fd, "external_account_id") || null;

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
      .update({ name: accountName, currency, external_account_id: externalId, updated_at: new Date().toISOString() })
      .eq("id", accountId);
    if (error) return FAIL(error.message);
  } else {
    const { data, error } = await supabase
      .from("ad_accounts")
      .insert({ company_id: companyId, platform_code: "meta", name: accountName, currency, external_account_id: externalId })
      .select("id")
      .single();
    if (error) return FAIL(error.message);
    accountId = data.id;
  }

  // Only stores of this login's companies may be mapped.
  const { data: companyStores } = await supabase
    .from("stores")
    .select("id, name, company_id")
    .in("company_id", employee.companyIds);
  const allowedStores = new Map((companyStores ?? []).map((s) => [s.id, s]));

  let saved = 0;
  const skipped: string[] = [];
  for (const [key, value] of fd.entries()) {
    if (!key.startsWith("campaign_")) continue;
    const storeId = key.slice("campaign_".length);
    const name = String(value ?? "").trim();
    if (!name) continue;
    if (!allowedStores.has(storeId)) {
      skipped.push(storeId);
      continue;
    }

    const { data: existingCampaign } = await supabase
      .from("ad_campaigns")
      .select("id")
      .eq("company_id", companyId)
      .eq("store_id", storeId)
      .is("deleted_at", null)
      .order("created_at")
      .limit(1)
      .maybeSingle();

    if (existingCampaign) {
      const { error } = await supabase
        .from("ad_campaigns")
        .update({ name, ad_account_id: accountId, currency, updated_at: new Date().toISOString() })
        .eq("id", existingCampaign.id);
      if (error) return FAIL(error.message);
    } else {
      const { error } = await supabase.from("ad_campaigns").insert({
        company_id: companyId,
        ad_account_id: accountId,
        store_id: storeId,
        name,
        currency,
        status: "ACTIVE",
        budget_type: "DAILY",
        created_by_employee_id: employee.id,
      });
      if (error) return FAIL(error.message);
    }
    saved += 1;
  }

  await logAudit(supabase, {
    companyId,
    employeeId: employee.id,
    employeeName: employee.name,
    action: "meta_setup.saved",
    entityType: "ad_account",
    entityId: accountId,
    entityLabel: accountName,
    changes: { currency, store_campaigns: saved },
  });

  revalidatePath(PATH);
  return OK(
    `Meta setup saved — ${saved} store campaign${saved === 1 ? "" : "s"}${currency ? `, account currency ${currency}` : ""}.` +
      (skipped.length > 0 ? ` ${skipped.length} store was outside your companies and was skipped.` : ""),
  );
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
      .select("id, status, created_by_employee_id, amount_spent, amount_inr, total_expense_inr, spend_date")
      .eq("id", entryId)
      .eq("company_id", employee.currentCompanyId)
      .is("deleted_at", null)
      .maybeSingle();
    if (!existing) return FAIL("That entry was not found.");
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
  const { data: entry } = await supabase
    .from("ad_spend_entries")
    .select("id, status, created_by_employee_id, spend_date, campaign_id, total_expense_inr")
    .eq("id", entryId)
    .eq("company_id", employee.currentCompanyId)
    .is("deleted_at", null)
    .maybeSingle();
  if (!entry) return FAIL("Entry not found.");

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
