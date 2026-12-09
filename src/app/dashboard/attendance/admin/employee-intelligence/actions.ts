"use server";

// 2026-12-09a — admin writes for Employee Intelligence.
// Every action re-checks the capability, the company scope and the input. The
// automatic counts are never written here; only review state, confirmed
// quality events and the KPI policy.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { isValidWeights, type ScoreWeights } from "@/lib/intelligence/scorecard";

const BASE = "/dashboard/attendance/admin/employee-intelligence";
const KIND = new Set(["confirmed_error", "correction", "duplicate", "reopened", "dispatch_error"]);

function safeReturn(value: FormDataEntryValue | null): string {
  const raw = String(value ?? "");
  if (!raw.startsWith(BASE)) return BASE;
  return raw;
}

function withMessage(returnTo: string, key: "notice" | "error", message: string): never {
  const [path, query = ""] = returnTo.split("?");
  const params = new URLSearchParams(query);
  params.set(key, message);
  redirect(`${path}?${params.toString()}`);
}

export async function reviewReportAction(formData: FormData): Promise<void> {
  const admin = await requireCapability("attendance_admin");
  const returnTo = safeReturn(formData.get("return_to"));
  const submissionId = String(formData.get("submission_id") ?? "");
  const action = String(formData.get("action") ?? "");
  const note = String(formData.get("note") ?? "").trim().slice(0, 1000);

  if (!/^[0-9a-f-]{36}$/i.test(submissionId) || (action !== "approve" && action !== "return")) {
    withMessage(returnTo, "error", "Choose a report and an action.");
  }

  const db = createServiceRoleClientUnchecked();
  const { data: submission } = await db
    .from("employee_daily_report_submissions")
    .select("id, company_id, status")
    .eq("id", submissionId)
    .maybeSingle();

  if (!submission || !admin.companyIds.includes(submission.company_id)) {
    withMessage(returnTo, "error", "That report is outside your company scope.");
  }
  if (submission.status !== "submitted") {
    withMessage(returnTo, "error", "Only a submitted report can be reviewed.");
  }

  const { error } = await db.rpc("review_employee_daily_report", {
    p_submission_id: submissionId,
    p_actor_id: admin.id,
    p_action: action,
    p_note: note || null,
  });
  if (error) withMessage(returnTo, "error", error.message);

  revalidatePath(BASE);
  withMessage(returnTo, "notice", action === "approve" ? "Report approved." : "Report returned to the employee.");
}

export async function addQualityEventAction(formData: FormData): Promise<void> {
  const admin = await requireCapability("attendance_admin");
  const returnTo = safeReturn(formData.get("return_to"));
  const employeeId = String(formData.get("employee_id") ?? "");
  const date = String(formData.get("event_date") ?? "");
  const kind = String(formData.get("kind") ?? "");
  const sourceTable = String(formData.get("source_table") ?? "").trim().slice(0, 80) || null;
  const sourceId = String(formData.get("source_id") ?? "").trim().slice(0, 120) || null;
  const note = String(formData.get("note") ?? "").trim().slice(0, 1000) || null;

  if (!/^[0-9a-f-]{36}$/i.test(employeeId) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !KIND.has(kind)) {
    withMessage(returnTo, "error", "Choose an employee, a date and a confirmed mistake type.");
  }

  const db = createServiceRoleClientUnchecked();
  const { data: employee } = await db
    .from("employees")
    .select("id, company_id")
    .eq("id", employeeId)
    .maybeSingle();
  if (!employee || !admin.companyIds.includes(employee.company_id)) {
    withMessage(returnTo, "error", "That employee is outside your company scope.");
  }

  const { error } = await db.from("employee_quality_events").insert({
    company_id: employee.company_id,
    employee_id: employee.id,
    event_date: date,
    kind,
    source_table: sourceTable,
    source_id: sourceId,
    note,
    verified_by_employee_id: admin.id,
  });

  if (error) {
    if (error.code === "23505") withMessage(returnTo, "error", "That mistake is already confirmed for this record.");
    withMessage(returnTo, "error", error.message);
  }

  revalidatePath(BASE);
  withMessage(returnTo, "notice", "Confirmed quality event recorded. It now counts as verified.");
}

export async function saveKpiPolicyAction(formData: FormData): Promise<void> {
  const admin = await requireCapability("attendance_admin");
  const returnTo = safeReturn(formData.get("return_to"));
  const companyId = String(formData.get("company_id") ?? "");
  if (!admin.companyIds.includes(companyId)) withMessage(returnTo, "error", "That company is outside your scope.");

  const read = (name: string) => Number(formData.get(name));
  const weights: ScoreWeights = {
    output: read("w_output"),
    quality: read("w_quality"),
    timeliness: read("w_timeliness"),
    attendance: read("w_attendance"),
    compliance: read("w_compliance"),
  };
  if (!isValidWeights(weights)) {
    withMessage(returnTo, "error", "Weights must be whole numbers and must sum to 100.");
  }

  const db = createServiceRoleClientUnchecked();
  const { data: existing } = await db
    .from("employee_kpi_policies")
    .select("id")
    .eq("company_id", companyId)
    .is("department_id", null)
    .maybeSingle();

  const payload = { company_id: companyId, department_id: null, weights, active: true, updated_at: new Date().toISOString() };
  const { error } = existing
    ? await db.from("employee_kpi_policies").update(payload).eq("id", existing.id)
    : await db.from("employee_kpi_policies").insert(payload);

  if (error) withMessage(returnTo, "error", error.message);
  revalidatePath(BASE);
  withMessage(returnTo, "notice", "KPI weights saved.");
}
