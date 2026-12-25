// Server-side Unified Work Tracer service.
// All reads/writes use the unchecked service-role client AFTER the caller is
// authenticated and (for admin actions) capability-checked. Every query is
// scoped to the employee/company resolved server-side.
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { addDaysToDateStr, todayIST } from "@/lib/attendance/ist-date";
import { buildWorkBlocks } from "./engine";
import { DEFAULT_PORTAL_MAPPINGS, parsePortalMappingRow } from "./portals";
import { buildSkuIndex, type SkuMasterEntry } from "./sku";
import { istDayBounds, mergeIntervals, subtractIntervals } from "./time";
import { correctionPatternKey, proposeLearningRules, type CorrectionInput } from "./learning";
import { compareTaskToActual, type AssignedTask } from "./task-actual";
import {
  buildAdminWorkDoneSummary,
  buildWorkReport,
  emptyWorkReport,
  type AdminWorkDoneSummary,
  type DailyLogRow,
  type TaskRow,
  type WorkReport,
} from "./work-report";
import type {
  ActivitySignal,
  PortalMapping,
  ReviewStatus,
  SourceType,
  WorkBlock,
  WorkBlockOutput,
  WorkBlockSku,
} from "./types";
import { WORK_CATEGORIES } from "./types";

export const CALCULATION_VERSION = 1;

type UntypedClient = ReturnType<typeof createServiceRoleClientUnchecked>;

export type StoredWorkBlock = WorkBlock & {
  id: string;
  companyId: string;
  status: ReviewStatus;
  sourceType: SourceType;
};

export async function loadPortalMappings(companyId: string): Promise<PortalMapping[]> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { data, error } = await supabase
      .from("portal_mappings")
      .select("id, company_id, domain_pattern, portal_name, store_name, category, activity_type, priority, is_active")
      .or(`company_id.is.null,company_id.eq.${companyId}`)
      .order("priority", { ascending: false });
    if (error || !data || data.length === 0) return DEFAULT_PORTAL_MAPPINGS;
    const parsed = data.map((row) => parsePortalMappingRow(row as Record<string, unknown>)).filter((m): m is PortalMapping => !!m);
    return parsed.length ? parsed : DEFAULT_PORTAL_MAPPINGS;
  } catch {
    return DEFAULT_PORTAL_MAPPINGS;
  }
}

export async function loadSkuIndex(companyId: string) {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const [{ data: variants }, { data: maps }] = await Promise.all([
      supabase.from("inventory_master_variants").select("id, master_sku").eq("active", true).limit(5000),
      supabase.from("inventory_store_sku_map").select("master_variant_id, store_sku").eq("company_id", companyId).eq("is_active", true).limit(5000),
    ]);
    const byVariant = new Map<string, SkuMasterEntry>();
    for (const v of variants ?? []) {
      byVariant.set(v.id, { masterSku: v.master_sku, channelSkus: [] });
    }
    for (const m of maps ?? []) {
      const entry = byVariant.get(m.master_variant_id);
      if (entry && m.store_sku) entry.channelSkus!.push(m.store_sku);
    }
    return buildSkuIndex(Array.from(byVariant.values()));
  } catch {
    return buildSkuIndex([]);
  }
}

export type RebuildResult = {
  ok: boolean;
  blocks: StoredWorkBlock[];
  error?: string;
};

// 2026-12-25 (load) — the desktop agent syncs every 60s and used to rebuild
// the whole day's work blocks on EVERY sync (up to 5000 events + 5000
// intervals + SKU catalogue reads + a write per block). That was the largest
// source of Supabase egress and log ingestion. Automatic callers now pass a
// throttle so one employee+day is rebuilt at most once per interval.
// The map lives in memory, so on serverless it is per server instance: the
// real guarantee is "not more than once per minute per employee+day", and on
// a warm instance it is once per 10 minutes.
const lastRebuildAtMs = new Map<string, number>();
export const WORK_BLOCK_REBUILD_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Rebuilds unified work blocks for one employee and IST date from stored
 * desktop events + intervals. Idempotent: block keys are stable per day, child
 * rows are replaced, employee decisions (confirmed/corrected) are preserved.
 */
export async function rebuildWorkBlocksForDay(
  employeeId: string,
  companyId: string,
  date: string,
  options?: { throttleMs?: number }
): Promise<RebuildResult> {
  const throttleMs = options?.throttleMs ?? 0;
  const throttleKey = `${employeeId}:${date}`;
  if (throttleMs > 0) {
    const last = lastRebuildAtMs.get(throttleKey) ?? 0;
    if (Date.now() - last < throttleMs) return { ok: true, blocks: [] };
  }
  // Mark before the work starts so two overlapping syncs cannot both run it.
  // Manual (unthrottled) rebuilds record it too, so a desktop sync right after
  // a page-open rebuild does not repeat the same work.
  lastRebuildAtMs.set(throttleKey, Date.now());
  if (lastRebuildAtMs.size > 2000) {
    const cutoff = Date.now() - Math.max(throttleMs, WORK_BLOCK_REBUILD_INTERVAL_MS);
    for (const [k, at] of lastRebuildAtMs) {
      if (at < cutoff) lastRebuildAtMs.delete(k);
    }
  }
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { startMs, endMs } = istDayBounds(date);
    const startIso = new Date(startMs).toISOString();
    const endIso = new Date(endMs).toISOString();

    const [{ data: events, error: eventsError }, { data: intervals }, { data: devices }, { data: folders }, mappings, skuIndex] = await Promise.all([
      supabase
        .from("desktop_activity_events")
        .select("id, event_type, event_at, folder_mapping_id, file_name, file_extension, application_name, executable_name, metadata, device_id")
        .eq("employee_id", employeeId)
        .gte("event_at", startIso)
        .lt("event_at", endIso)
        .order("event_at", { ascending: true })
        .limit(5000),
      supabase
        .from("desktop_work_intervals")
        .select("device_id, interval_type, start_at, end_at")
        .eq("employee_id", employeeId)
        .lt("start_at", endIso)
        .or(`end_at.is.null,end_at.gte.${startIso}`)
        .limit(5000),
      supabase.from("desktop_devices").select("id, last_heartbeat_at").eq("employee_id", employeeId),
      supabase
        .from("desktop_folder_mappings")
        .select("id, folder_display_name")
        .eq("employee_id", employeeId)
        .then((r) => (r.error ? { data: [] as { id: string; folder_display_name: string | null }[] } : r)),
      loadPortalMappings(companyId),
      loadSkuIndex(companyId),
    ]);
    if (eventsError) return { ok: false, blocks: [], error: eventsError.message };

    const heartbeatByDevice = new Map<string, number | null>(
      (devices ?? []).map((d) => {
        const ms = d.last_heartbeat_at ? new Date(d.last_heartbeat_at).getTime() : NaN;
        return [d.id, Number.isFinite(ms) ? ms : null];
      })
    );
    const active: { start: number; end: number }[] = [];
    const idle: { start: number; end: number }[] = [];
    const paused: { start: number; end: number }[] = [];
    for (const iv of intervals ?? []) {
      const start = new Date(iv.start_at).getTime();
      if (!Number.isFinite(start)) continue;
      let end = iv.end_at ? new Date(iv.end_at).getTime() : NaN;
      if (!iv.end_at) {
        const hb = heartbeatByDevice.get(iv.device_id) ?? null;
        if (hb == null) continue;
        end = hb;
      }
      if (!Number.isFinite(end) || end <= start) continue;
      const clippedStart = Math.max(start, startMs);
      const clippedEnd = Math.min(end, endMs);
      if (clippedEnd <= clippedStart) continue;
      const range = { start: clippedStart, end: clippedEnd };
      if (iv.interval_type === "active") active.push(range);
      else if (iv.interval_type === "idle") idle.push(range);
      else if (iv.interval_type === "paused") paused.push(range);
    }
    // Remove idle/paused spans from active before attributing work, so no
    // minute can be counted as both active and idle/break.
    const cleanedActive = subtractIntervals(mergeIntervals(active), mergeIntervals([...idle, ...paused]));

    const folderNameById = new Map((folders ?? []).map((f) => [f.id, f.folder_display_name]));
    const signals: ActivitySignal[] = (events ?? []).map((e) => {
      const meta = (e.metadata ?? {}) as Record<string, string | number | boolean>;
      return {
        id: e.id,
        eventType: e.event_type,
        eventAt: e.event_at,
        applicationName: e.application_name,
        executableName: e.executable_name,
        domain: typeof meta.website_domain === "string" ? meta.website_domain : null,
        fileName: e.file_name,
        fileExtension: e.file_extension,
        folderMappingId: e.folder_mapping_id,
        folderDisplayName: e.folder_mapping_id ? folderNameById.get(e.folder_mapping_id) ?? null : null,
        metadata: meta,
      };
    });

    if (signals.length === 0) {
      await supabase
        .from("work_blocks")
        .update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("employee_id", employeeId)
        .eq("work_date", date)
        .is("deleted_at", null)
        .not("block_key", "like", "manual:%")
        .in("confirmation_status", ["draft", "pending_confirmation", "unassigned"]);
      return { ok: true, blocks: [] };
    }

    const built = buildWorkBlocks({
      employeeId,
      workDate: date,
      signals,
      activeIntervals: cleanedActive,
      idleIntervals: idle,
      pausedIntervals: paused,
      mappings,
      skuIndex,
      dayStartMs: startMs,
      dayEndMs: endMs,
    });

    const { data: existingRows } = await supabase
      .from("work_blocks")
      .select("id, block_key, confirmation_status, source_type, category, portal, store, task_id")
      .eq("employee_id", employeeId)
      .eq("work_date", date)
      .is("deleted_at", null);
    const existingByKey = new Map((existingRows ?? []).map((r) => [r.block_key, r]));
    const keepIds = new Set<string>();
    const now = new Date().toISOString();
    const keptStatuses = new Set(["confirmed", "corrected", "manager_reviewed", "rejected"]);

    for (const block of built.blocks) {
      const existing = existingByKey.get(block.blockKey);
      const preserve = existing && (keptStatuses.has(existing.confirmation_status) || existing.source_type !== "auto_detected" && existing.source_type !== "assigned_task");
      const row = {
        company_id: companyId,
        employee_id: employeeId,
        work_date: date,
        block_key: block.blockKey,
        category: preserve ? existing!.category : block.category,
        portal: preserve ? existing!.portal : block.portal,
        store: preserve ? existing!.store : block.store,
        action: block.action,
        task_id: preserve ? existing!.task_id : block.taskId,
        started_at: block.startedAt,
        ended_at: block.endedAt,
        active_duration_seconds: block.activeDurationSeconds,
        idle_duration_seconds: block.idleDurationSeconds,
        unassigned_seconds: block.unassignedSeconds,
        confidence_score: block.confidenceScore,
        confirmation_status: preserve ? existing!.confirmation_status : block.reviewStatus,
        source_type: preserve ? existing!.source_type : block.sourceType,
        generated_summary: block.generatedSummary,
        calculation_version: CALCULATION_VERSION,
        updated_at: now,
        deleted_at: null,
      };
      let blockId: string | null = null;
      if (existing) {
        const { error } = await supabase.from("work_blocks").update(row).eq("id", existing.id);
        if (error) continue;
        blockId = existing.id;
      } else {
        const { data: inserted, error } = await supabase.from("work_blocks").insert(row).select("id").single();
        if (error || !inserted) continue;
        blockId = inserted.id;
      }
      keepIds.add(blockId!);

      await supabase.from("work_block_skus").delete().eq("work_block_id", blockId);
      await supabase.from("work_block_outputs").delete().eq("work_block_id", blockId);
      await supabase.from("work_block_evidence").delete().eq("work_block_id", blockId);

      if (block.skus.length) {
        await supabase.from("work_block_skus").insert(
          block.skus.map((s) => ({
            work_block_id: blockId,
            master_sku: s.masterSku,
            parent_sku: s.parentSku,
            channel_sku: s.channelSku,
            raw_sku: s.rawSku,
            action_type: s.actionType,
            completion_status: s.completionStatus,
            detection_source: s.detectionSource,
          }))
        );
      }
      if (block.outputs.length) {
        await supabase.from("work_block_outputs").insert(
          block.outputs.map((o) => ({
            work_block_id: blockId,
            output_type: o.outputType,
            output_identifier: o.outputIdentifier,
            output_identity_key: o.outputIdentityKey,
            output_count: o.outputCount,
            verified_status: o.verifiedStatus,
            duplicate_of_key: o.duplicateOfKey ?? null,
          }))
        );
      }
      if (block.evidence.length) {
        await supabase.from("work_block_evidence").insert(
          block.evidence.map((e) => ({
            work_block_id: blockId,
            source_event_id: e.sourceEventId.slice(0, 200),
            evidence_type: e.evidenceType,
            evidence_reference: e.evidenceReference.slice(0, 500),
            confidence_score: e.confidenceScore,
          }))
        );
      }
    }

    // Soft-delete auto blocks that no longer have evidence (manual and
    // employee-decided blocks are kept).
    for (const row of existingRows ?? []) {
      if (keepIds.has(row.id)) continue;
      if (String(row.block_key).startsWith("manual:")) continue;
      if (keptStatuses.has(row.confirmation_status)) continue;
      await supabase.from("work_blocks").update({ deleted_at: now, updated_at: now }).eq("id", row.id);
    }

    await supabase.from("time_calculation_records").upsert(
      {
        company_id: companyId,
        employee_id: employeeId,
        work_date: date,
        elapsed_seconds: built.timeline.elapsedSeconds,
        active_seconds: built.timeline.activeSeconds,
        idle_seconds: built.timeline.idleSeconds,
        break_seconds: built.timeline.breakSeconds,
        unassigned_seconds: built.timeline.unassignedSeconds,
        calculation_version: CALCULATION_VERSION,
      },
      { onConflict: "employee_id,work_date,calculation_version" }
    );

    const blocks = await getWorkBlocksForEmployee(employeeId, date);
    return { ok: true, blocks };
  } catch (error) {
    return { ok: false, blocks: [], error: error instanceof Error ? error.message : "Could not rebuild work blocks." };
  }
}

type WorkBlockRow = {
  id: string;
  company_id: string;
  employee_id: string;
  work_date: string;
  block_key: string;
  category: string;
  portal: string | null;
  store: string | null;
  action: string | null;
  task_id: string | null;
  started_at: string;
  ended_at: string;
  active_duration_seconds: number;
  idle_duration_seconds: number;
  unassigned_seconds: number;
  confidence_score: number | string;
  confirmation_status: string;
  source_type: string;
  generated_summary: string;
};

export async function getWorkBlocksForEmployee(employeeId: string, date: string): Promise<StoredWorkBlock[]> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { data: rows, error } = await supabase
      .from("work_blocks")
      .select("id, company_id, employee_id, work_date, block_key, category, portal, store, action, task_id, started_at, ended_at, active_duration_seconds, idle_duration_seconds, unassigned_seconds, confidence_score, confirmation_status, source_type, generated_summary")
      .eq("employee_id", employeeId)
      .eq("work_date", date)
      .is("deleted_at", null)
      .order("started_at", { ascending: true });
    if (error || !rows?.length) return [];
    const ids = rows.map((r) => r.id);
    const [{ data: skus }, { data: outputs }, { data: evidence }] = await Promise.all([
      supabase.from("work_block_skus").select("work_block_id, master_sku, parent_sku, channel_sku, raw_sku, action_type, completion_status, detection_source").in("work_block_id", ids),
      supabase.from("work_block_outputs").select("work_block_id, output_type, output_identifier, output_identity_key, output_count, verified_status, duplicate_of_key").in("work_block_id", ids),
      supabase.from("work_block_evidence").select("work_block_id, source_event_id, evidence_type, evidence_reference, confidence_score").in("work_block_id", ids),
    ]);
    return (rows as WorkBlockRow[]).map((r) => ({
      id: r.id,
      companyId: r.company_id,
      blockKey: r.block_key,
      employeeId: r.employee_id,
      workDate: r.work_date,
      category: r.category as WorkBlock["category"],
      portal: r.portal,
      store: r.store,
      action: r.action,
      taskId: r.task_id,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      activeDurationSeconds: r.active_duration_seconds,
      idleDurationSeconds: r.idle_duration_seconds,
      unassignedSeconds: r.unassigned_seconds,
      confidenceScore: Number(r.confidence_score ?? 0),
      reviewStatus: r.confirmation_status as ReviewStatus,
      status: r.confirmation_status as ReviewStatus,
      sourceType: r.source_type as SourceType,
      skus: (skus ?? [])
        .filter((s) => s.work_block_id === r.id)
        .map((s) => ({
          masterSku: s.master_sku,
          parentSku: s.parent_sku,
          channelSku: s.channel_sku,
          rawSku: s.raw_sku,
          actionType: s.action_type,
          completionStatus: s.completion_status as WorkBlockSku["completionStatus"],
          detectionSource: s.detection_source as WorkBlockSku["detectionSource"],
        })),
      outputs: (outputs ?? [])
        .filter((o) => o.work_block_id === r.id)
        .map((o) => ({
          outputType: o.output_type,
          outputIdentifier: o.output_identifier,
          outputIdentityKey: o.output_identity_key,
          outputCount: o.output_count,
          verifiedStatus: o.verified_status as WorkBlockOutput["verifiedStatus"],
          duplicateOfKey: o.duplicate_of_key,
        })),
      evidence: (evidence ?? [])
        .filter((e) => e.work_block_id === r.id)
        .map((e) => ({
          sourceEventId: e.source_event_id,
          evidenceType: e.evidence_type as WorkBlock["evidence"][number]["evidenceType"],
          evidenceReference: e.evidence_reference,
          confidenceScore: Number(e.confidence_score ?? 0),
        })),
      noiseEventIds: [],
      generatedSummary: r.generated_summary,
      intervals: [],
    }));
  } catch {
    return [];
  }
}

export async function confirmOrCorrectWorkBlock(params: {
  blockId: string;
  employeeId: string;
  actorEmployeeId?: string;
  action: "confirm" | "correct" | "reject" | "unassign";
  correction?: {
    category?: string | null;
    portal?: string | null;
    store?: string | null;
    skus?: string[] | null;
    note?: string | null;
  };
}): Promise<{ ok: true; block: StoredWorkBlock | null } | { ok: false; error: string }> {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { data: block } = await supabase
      .from("work_blocks")
      .select("id, company_id, employee_id, work_date, block_key, category, portal, store, task_id, confidence_score, confirmation_status, source_type")
      .eq("id", params.blockId)
      .is("deleted_at", null)
      .maybeSingle();
    if (!block) return { ok: false, error: "Work block not found." };
    if (block.employee_id !== params.employeeId) return { ok: false, error: "Not your work block." };

    const now = new Date().toISOString();
    const status: ReviewStatus =
      params.action === "confirm"
        ? "confirmed"
        : params.action === "correct"
          ? "corrected"
          : params.action === "reject"
            ? "rejected"
            : "unassigned";

    const correction = params.correction ?? {};
    const patch: Record<string, unknown> = {
      confirmation_status: status,
      source_type:
        params.action === "correct"
          ? "employee_corrected"
          : params.action === "confirm" && block.source_type === "auto_detected"
            ? "auto_confirmed"
            : block.source_type,
      updated_at: now,
    };
    if (params.action === "correct") {
      if (correction.category && (WORK_CATEGORIES as readonly string[]).includes(correction.category)) {
        patch.category = correction.category;
      }
      if (correction.portal !== undefined) patch.portal = correction.portal?.slice(0, 120) || null;
      if (correction.store !== undefined) patch.store = correction.store?.slice(0, 120) || null;
    }
    const { error: updateError } = await supabase.from("work_blocks").update(patch).eq("id", block.id);
    if (updateError) return { ok: false, error: updateError.message };

    await supabase.from("work_confirmations").insert({
      work_block_id: block.id,
      employee_id: params.employeeId,
      confirmation_status: params.action === "confirm" ? "confirmed" : status,
      correction_data: correction as Record<string, unknown>,
      note: correction.note?.slice(0, 500) ?? null,
    });

    await supabase.from("work_block_audit_logs").insert({
      company_id: block.company_id,
      work_block_id: block.id,
      employee_id: params.employeeId,
      actor_employee_id: params.actorEmployeeId ?? params.employeeId,
      action: `work_block.${params.action}`,
      details: { from: block.confirmation_status, to: status, correction },
    });

    if (params.action === "correct") {
      const original = {
        portal: block.portal,
        category: block.category,
        store: block.store,
        skus: [] as string[],
      };
      const corrected = {
        portal: correction.portal !== undefined ? correction.portal : block.portal,
        category: correction.category ?? block.category,
        store: correction.store !== undefined ? correction.store : block.store,
        skus: correction.skus ?? [],
      };
      await supabase.from("employee_correction_feedback").insert({
        company_id: block.company_id,
        employee_id: params.employeeId,
        work_block_id: block.id,
        original_detection: original,
        corrected_data: corrected,
        confidence_before: Number(block.confidence_score ?? 0),
        confidence_after: Math.min(1, Number(block.confidence_score ?? 0) + 0.1),
        correction_pattern: correctionPatternKey(original),
      });
      if (correction.skus && correction.skus.length > 0) {
        await supabase.from("work_block_skus").delete().eq("work_block_id", block.id);
        await supabase.from("work_block_skus").insert(
          correction.skus.slice(0, 100).map((sku) => ({
            work_block_id: block.id,
            raw_sku: sku.trim().toUpperCase().slice(0, 60),
            action_type: "employee_corrected",
            completion_status: "awaiting_confirmation",
            detection_source: "employee",
          }))
        );
      }
    }

    const list = await getWorkBlocksForEmployee(params.employeeId, block.work_date);
    return { ok: true, block: list.find((b) => b.id === block.id) ?? null };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Could not update work block." };
  }
}

/** Employee-added offline work (meeting, manual task). No fabricated evidence. */
export async function addManualWorkBlock(params: {
  employeeId: string;
  companyId: string;
  date: string;
  category: string;
  portal?: string | null;
  store?: string | null;
  description: string;
  durationMinutes: number;
}): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  try {
    const category = (WORK_CATEGORIES as readonly string[]).includes(params.category) ? params.category : "Other Work";
    const minutes = Math.max(1, Math.min(1440, Math.round(params.durationMinutes)));
    const description = params.description.trim().slice(0, 1000);
    if (!description) return { ok: false, error: "Description is required." };
    const supabase = createServiceRoleClientUnchecked();
    const start = new Date(`${params.date}T12:00:00+05:30`).getTime();
    const blockKey = `manual:${crypto.randomUUID()}`;
    const { data, error } = await supabase
      .from("work_blocks")
      .insert({
        company_id: params.companyId,
        employee_id: params.employeeId,
        work_date: params.date,
        block_key: blockKey,
        category,
        portal: params.portal?.trim().slice(0, 120) || null,
        store: params.store?.trim().slice(0, 120) || null,
        action: "Manual work",
        started_at: new Date(start).toISOString(),
        ended_at: new Date(start).toISOString(),
        active_duration_seconds: minutes * 60,
        confidence_score: 1,
        confirmation_status: "confirmed",
        source_type: "manual",
        generated_summary: description,
        calculation_version: CALCULATION_VERSION,
      })
      .select("id")
      .single();
    if (error || !data) return { ok: false, error: error?.message ?? "Could not save manual work." };
    await supabase.from("work_confirmations").insert({
      work_block_id: data.id,
      employee_id: params.employeeId,
      confirmation_status: "confirmed",
      note: "Manual offline work",
    });
    await supabase.from("work_block_audit_logs").insert({
      company_id: params.companyId,
      work_block_id: data.id,
      employee_id: params.employeeId,
      actor_employee_id: params.employeeId,
      action: "work_block.manual_added",
      details: { category, minutes },
    });
    return { ok: true, id: data.id };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Could not save manual work." };
  }
}

export type AdminWorkBlockSummary = {
  totalBlocks: number;
  confirmedBlocks: number;
  pendingBlocks: number;
  activeSeconds: number;
  uniqueSkus: number;
  outputReferences: number;
  duplicateOutputs: number;
  employees: {
    employeeId: string;
    employeeName: string;
    blocks: number;
    confirmed: number;
    activeSeconds: number;
    uniqueSkus: number;
  }[];
};

export async function getAdminWorkBlockSummary(companyId: string, date: string): Promise<AdminWorkBlockSummary> {
  const empty: AdminWorkBlockSummary = {
    totalBlocks: 0,
    confirmedBlocks: 0,
    pendingBlocks: 0,
    activeSeconds: 0,
    uniqueSkus: 0,
    outputReferences: 0,
    duplicateOutputs: 0,
    employees: [],
  };
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { data: blocks, error } = await supabase
      .from("work_blocks")
      .select("id, employee_id, active_duration_seconds, confirmation_status")
      .eq("company_id", companyId)
      .eq("work_date", date)
      .is("deleted_at", null);
    if (error || !blocks?.length) return empty;
    const ids = blocks.map((b) => b.id);
    const employeeIds = Array.from(new Set(blocks.map((b) => b.employee_id)));
    const [{ data: skus }, { data: outputs }, { data: employees }] = await Promise.all([
      supabase.from("work_block_skus").select("work_block_id, raw_sku, master_sku").in("work_block_id", ids),
      supabase.from("work_block_outputs").select("work_block_id, output_identity_key, verified_status").in("work_block_id", ids),
      supabase.from("employees").select("id, name").in("id", employeeIds),
    ]);
    const nameById = new Map((employees ?? []).map((e) => [e.id, e.name]));
    const confirmedSet = new Set(["confirmed", "corrected", "manager_reviewed"]);
    const perEmp = new Map<string, AdminWorkBlockSummary["employees"][number]>();
    const skuSet = new Set<string>();
    const outputSet = new Set<string>();
    let duplicateOutputs = 0;
    for (const b of blocks) {
      const emp = perEmp.get(b.employee_id) ?? {
        employeeId: b.employee_id,
        employeeName: nameById.get(b.employee_id) ?? "—",
        blocks: 0,
        confirmed: 0,
        activeSeconds: 0,
        uniqueSkus: 0,
      };
      emp.blocks += 1;
      emp.activeSeconds += b.active_duration_seconds;
      if (confirmedSet.has(b.confirmation_status)) emp.confirmed += 1;
      perEmp.set(b.employee_id, emp);
    }
    for (const s of skus ?? []) {
      const key = (s.master_sku || s.raw_sku || "").toUpperCase();
      if (!key) continue;
      skuSet.add(key);
    }
    for (const o of outputs ?? []) {
      if (o.verified_status === "duplicate") duplicateOutputs += 1;
      else outputSet.add(o.output_identity_key);
    }
    for (const b of blocks) {
      const emp = perEmp.get(b.employee_id);
      if (!emp) continue;
      if (confirmedSet.has(b.confirmation_status)) emp.confirmed += 0;
    }
    const blockToEmp = new Map(blocks.map((b) => [b.id, b.employee_id]));
    const empSkus = new Map<string, Set<string>>();
    for (const s of skus ?? []) {
      const empId = blockToEmp.get(s.work_block_id);
      if (!empId) continue;
      const key = (s.master_sku || s.raw_sku || "").toUpperCase();
      const set = empSkus.get(empId) ?? new Set<string>();
      set.add(key);
      empSkus.set(empId, set);
    }
    for (const [empId, set] of empSkus) {
      const emp = perEmp.get(empId);
      if (emp) emp.uniqueSkus = set.size;
    }
    return {
      totalBlocks: blocks.length,
      confirmedBlocks: blocks.filter((b) => confirmedSet.has(b.confirmation_status)).length,
      pendingBlocks: blocks.filter((b) => !confirmedSet.has(b.confirmation_status) && b.confirmation_status !== "rejected").length,
      activeSeconds: blocks.reduce((sum, b) => sum + b.active_duration_seconds, 0),
      uniqueSkus: skuSet.size,
      outputReferences: outputSet.size,
      duplicateOutputs,
      employees: Array.from(perEmp.values()).sort((a, b) => b.activeSeconds - a.activeSeconds),
    };
  } catch {
    return empty;
  }
}

/** Compare one assigned task with today's blocks (for manager/employee view). */
export async function getTaskVsActualForEmployee(employeeId: string, date: string) {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const [{ data: tasks }, blocks] = await Promise.all([
      supabase
        .from("tasks")
        .select("id, description, category, status, deadline, status")
        .eq("assigned_to_employee_id", employeeId)
        .neq("status", "Done")
        .limit(50),
      getWorkBlocksForEmployee(employeeId, date),
    ]);
    const assigned: AssignedTask[] = (tasks ?? []).map((t) => ({
      id: t.id,
      employeeId,
      title: t.description ?? "Task",
      category: t.category ?? null,
      expectedSkus: [],
      expectedOutputCount: null,
      estimatedMinutes: null,
    }));
    return assigned.map((task) => compareTaskToActual(task, blocks));
  } catch {
    return [];
  }
}

/** Runs correction-learning proposal analysis (does not auto-approve). */
export async function getLearningProposals(companyId: string) {
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { data } = await supabase
      .from("employee_correction_feedback")
      .select("id, employee_id, work_block_id, original_detection, corrected_data, confidence_before, created_at")
      .eq("company_id", companyId)
      .order("created_at", { ascending: false })
      .limit(500);
    const corrections: CorrectionInput[] = (data ?? []).map((row) => {
      const original = (row.original_detection ?? {}) as CorrectionInput["original"];
      const corrected = (row.corrected_data ?? {}) as CorrectionInput["corrected"];
      return {
        id: row.id,
        employeeId: row.employee_id,
        workBlockKey: row.work_block_id ?? "",
        original: {
          portal: original.portal ?? null,
          category: original.category ?? "Other Work",
          store: original.store ?? null,
          skus: Array.isArray(original.skus) ? original.skus : [],
        },
        corrected: {
          portal: corrected.portal ?? null,
          category: corrected.category ?? null,
          store: corrected.store ?? null,
          skus: Array.isArray(corrected.skus) ? corrected.skus : [],
        },
        confidenceBefore: Number(row.confidence_before ?? 0),
        createdAt: row.created_at,
      };
    });
    return proposeLearningRules(corrections);
  } catch {
    return [];
  }
}

function istDateOfIso(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * Product-wise Work Done Report for one employee and date. Merges desktop
 * work blocks with the OMS Daily Work Report core fields (work type,
 * description, qty done, remark SKU, time) and assigned tasks.
 */
export async function getWorkReportForEmployee(employeeId: string, companyId: string, date: string): Promise<WorkReport> {
  void companyId;
  try {
    const supabase = createServiceRoleClientUnchecked();
    const [blocks, logsRes, tasksRes] = await Promise.all([
      getWorkBlocksForEmployee(employeeId, date),
      supabase
        .from("daily_work_logs")
        .select("id, category, description, qty_done, remark_sku, work_status, time_spent_seconds, submitted_at")
        .eq("employee_id", employeeId)
        .eq("log_date", date)
        .is("deleted_at", null)
        .order("created_at", { ascending: true })
        .limit(200),
      supabase
        .from("tasks")
        .select("id, description, category, website, status, completed_at, created_at")
        .eq("assigned_to_employee_id", employeeId)
        .is("deleted_at", null)
        .limit(100),
    ]);
    const logs: DailyLogRow[] = (logsRes.data ?? []).map((row) => ({
      id: row.id,
      category: row.category,
      description: row.description,
      qty_done: row.qty_done,
      remark_sku: row.remark_sku,
      work_status: row.work_status,
      time_spent_seconds: row.time_spent_seconds,
      submitted_at: row.submitted_at,
    }));
    const tasks: TaskRow[] = (tasksRes.data ?? [])
      .filter((t) => istDateOfIso(t.created_at) === date || istDateOfIso(t.completed_at) === date)
      .map((t) => ({
        id: t.id,
        description: t.description,
        category: t.category,
        website: t.website,
        status: t.status,
        completed_at: t.completed_at,
      }));
    return buildWorkReport({ date, blocks, logs, tasks });
  } catch {
    return emptyWorkReport(date);
  }
}

/** Company-wide summary of OMS reported work done on one date. */
export async function getAdminWorkDoneSummary(companyId: string, date: string): Promise<AdminWorkDoneSummary> {
  const empty = buildAdminWorkDoneSummary({ date, logs: [], employeeNames: new Map() });
  try {
    const supabase = createServiceRoleClientUnchecked();
    const { data: logs, error } = await supabase
      .from("daily_work_logs")
      .select("id, employee_id, category, description, qty_done, remark_sku, work_status, time_spent_seconds, submitted_at")
      .eq("company_id", companyId)
      .eq("log_date", date)
      .is("deleted_at", null)
      .order("created_at", { ascending: true })
      .limit(3000);
    if (error || !logs?.length) return empty;
    const employeeIds = Array.from(new Set(logs.map((l) => l.employee_id)));
    const { data: employees } = await supabase.from("employees").select("id, name").in("id", employeeIds);
    const names = new Map((employees ?? []).map((e) => [e.id, e.name]));
    return buildAdminWorkDoneSummary({
      date,
      logs: logs.map((row) => ({
        id: row.id,
        employee_id: row.employee_id,
        category: row.category,
        description: row.description,
        qty_done: row.qty_done,
        remark_sku: row.remark_sku,
        work_status: row.work_status,
        time_spent_seconds: row.time_spent_seconds,
        submitted_at: row.submitted_at,
      })),
      employeeNames: names,
    });
  } catch {
    return empty;
  }
}

export function defaultWorkTracerDate(): string {
  return todayIST();
}

export function previousWorkTracerDate(date: string): string {
  return addDaysToDateStr(date, -1);
}
