"use server";

// Employee actions for unified Work Blocks. Uses the existing attendance_punch
// capability and only touches the caller's own blocks (checked in service).
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/auth/require-capability";
import {
  addManualWorkBlock,
  confirmOrCorrectWorkBlock,
} from "@/lib/work-tracer/service";

export async function confirmWorkBlockAction(formData: FormData): Promise<void> {
  const employee = await requireCapability("attendance_punch");
  const blockId = String(formData.get("blockId") ?? "").trim();
  const action = String(formData.get("action") ?? "confirm");
  if (!/^[0-9a-f-]{36}$/i.test(blockId)) return;
  if (!["confirm", "reject", "unassign"].includes(action)) return;
  await confirmOrCorrectWorkBlock({
    blockId,
    employeeId: employee.id,
    action: action as "confirm" | "reject" | "unassign",
  });
  revalidatePath("/dashboard/attendance");
}

export async function correctWorkBlockAction(formData: FormData): Promise<void> {
  const employee = await requireCapability("attendance_punch");
  const blockId = String(formData.get("blockId") ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(blockId)) return;
  const category = String(formData.get("category") ?? "").trim();
  const portal = String(formData.get("portal") ?? "").trim();
  const store = String(formData.get("store") ?? "").trim();
  const note = String(formData.get("note") ?? "").trim();
  const skuRaw = String(formData.get("skus") ?? "").trim();
  const skus = skuRaw
    ? skuRaw.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean).slice(0, 100)
    : null;
  if (!category) return;
  await confirmOrCorrectWorkBlock({
    blockId,
    employeeId: employee.id,
    action: "correct",
    correction: {
      category,
      portal,
      store,
      skus,
      note: note || null,
    },
  });
  revalidatePath("/dashboard/attendance");
}

export async function addManualWorkAction(formData: FormData): Promise<void> {
  const employee = await requireCapability("attendance_punch");
  const date = String(formData.get("date") ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const description = String(formData.get("description") ?? "").trim();
  const category = String(formData.get("category") ?? "Other Work");
  const durationMinutes = Number(formData.get("durationMinutes") ?? 0);
  if (!description || !Number.isFinite(durationMinutes) || durationMinutes <= 0) return;
  await addManualWorkBlock({
    employeeId: employee.id,
    companyId: employee.currentCompanyId,
    date,
    category,
    description,
    durationMinutes,
  });
  revalidatePath("/dashboard/attendance");
}
