"use server";

// Employee review actions for Windows Work Tracker drafts. Uses the existing
// attendance_punch capability and only touches the caller's own draft rows.
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/auth/require-capability";
import { updateDraftForEmployee } from "@/lib/desktop-tracker/service";

export async function updateMyDesktopDraft(formData: FormData): Promise<void> {
  const employee = await requireCapability("attendance_punch");
  const draftId = String(formData.get("draftId") ?? "").trim();
  const action = String(formData.get("action") ?? "save");
  const description = String(formData.get("description") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(draftId)) return;
  if (!["save", "accept", "exclude", "restore"].includes(action)) return;

  await updateDraftForEmployee({
    draftId,
    employeeId: employee.id,
    action: action as "save" | "accept" | "exclude" | "restore",
    description,
  });
  revalidatePath("/dashboard/attendance");
}
