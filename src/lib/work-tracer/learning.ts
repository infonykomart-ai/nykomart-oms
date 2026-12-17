// Employee Correction Learning — controlled, versioned, reversible.
// One correction is stored as feedback, never applied as a global rule. A rule
// is proposed only after repeated matching corrections hit a threshold, then an
// admin/manager approves it. Original evidence is never modified.
export type CorrectionInput = {
  id: string;
  employeeId: string;
  workBlockKey: string;
  original: {
    portal: string | null;
    category: string;
    store: string | null;
    skus: string[];
  };
  corrected: {
    portal?: string | null;
    category?: string | null;
    store?: string | null;
    skus?: string[];
  };
  confidenceBefore: number;
  createdAt: string;
  sourceEventId?: string | null;
};

export type LearningProposal = {
  patternKey: string;
  portal: string | null;
  originalCategory: string;
  correctedCategory: string;
  correctedStore: string | null;
  supportingCorrectionIds: string[];
  distinctEmployees: number;
  count: number;
  scope: "employee" | "global";
  employeeId?: string;
  confidenceAfter: number;
  status: "proposed" | "approved" | "rejected" | "rolled_back";
  version: number;
};

export type LearningRule = {
  id: string;
  patternKey: string;
  scope: "employee" | "team" | "global";
  employeeId?: string | null;
  teamId?: string | null;
  portal: string | null;
  originalCategory: string;
  correctedCategory: string;
  correctedStore: string | null;
  status: "approved" | "rolled_back";
  version: number;
  approvedBy?: string | null;
  approvedAt?: string | null;
  createdAt: string;
  rolledBackAt?: string | null;
  rollbackReason?: string | null;
};

export function correctionPatternKey(original: Pick<CorrectionInput["original"], "portal" | "category">): string {
  return `${(original.portal ?? "unknown").toLowerCase()}::${original.category.toLowerCase()}`;
}

/**
 * Builds rule proposals from repeated corrections. Global proposals need at
 * least `minDistinctEmployees` different employees (default 2) so one person's
 * mistake cannot corrupt global categorization.
 */
export function proposeLearningRules(
  corrections: CorrectionInput[],
  options: { threshold?: number; minDistinctEmployees?: number; confidenceBoost?: number } = {}
): LearningProposal[] {
  const threshold = Math.max(2, options.threshold ?? 3);
  const minDistinct = Math.max(2, options.minDistinctEmployees ?? 2);
  const boost = options.confidenceBoost ?? 0.15;
  const groups = new Map<string, CorrectionInput[]>();
  for (const c of corrections) {
    if (!c.corrected.category || c.corrected.category === c.original.category) continue;
    const key = correctionPatternKey(c.original);
    const list = groups.get(key) ?? [];
    list.push(c);
    groups.set(key, list);
  }
  const proposals: LearningProposal[] = [];
  for (const [patternKey, list] of groups) {
    const byCategory = new Map<string, CorrectionInput[]>();
    for (const c of list) {
      const cat = c.corrected.category!.toLowerCase();
      const bucket = byCategory.get(cat) ?? [];
      bucket.push(c);
      byCategory.set(cat, bucket);
    }
    for (const [catLower, bucket] of byCategory) {
      const distinctEmployees = new Set(bucket.map((c) => c.employeeId)).size;
      const correctedCategory = bucket[0].corrected.category!;
      const correctedStore = bucket.find((c) => c.corrected.store)?.corrected.store ?? null;
      const avgBefore = bucket.reduce((sum, c) => sum + c.confidenceBefore, 0) / bucket.length;
      const confidenceAfter = Math.min(1, Math.round((avgBefore + boost) * 100) / 100);
      if (distinctEmployees >= minDistinct && bucket.length >= threshold) {
        proposals.push({
          patternKey,
          portal: bucket[0].original.portal,
          originalCategory: bucket[0].original.category,
          correctedCategory,
          correctedStore,
          supportingCorrectionIds: bucket.map((c) => c.id),
          distinctEmployees,
          count: bucket.length,
          scope: "global",
          confidenceAfter,
          status: "proposed",
          version: 0,
        });
      } else if (bucket.length >= threshold) {
        // Same employee repeatedly corrects the same way: propose a personal
        // rule only, never a global one.
        const emp = bucket[0].employeeId;
        if (bucket.every((c) => c.employeeId === emp)) {
          proposals.push({
            patternKey,
            portal: bucket[0].original.portal,
            originalCategory: bucket[0].original.category,
            correctedCategory,
            correctedStore,
            supportingCorrectionIds: bucket.map((c) => c.id),
            distinctEmployees: 1,
            count: bucket.length,
            scope: "employee",
            employeeId: emp,
            confidenceAfter,
            status: "proposed",
            version: 0,
          });
        }
      }
      void catLower;
    }
  }
  return proposals.sort((a, b) => b.count - a.count || a.patternKey.localeCompare(b.patternKey));
}

export function approveLearningRule(
  proposal: LearningProposal,
  existing: LearningRule[],
  approvedBy: string,
  nowIso: string,
  ruleId?: string
): LearningRule {
  const previousVersions = existing.filter(
    (r) => r.patternKey === proposal.patternKey && r.scope === proposal.scope && (r.employeeId ?? null) === (proposal.employeeId ?? null)
  );
  const nextVersion = previousVersions.reduce((m, r) => Math.max(m, r.version), 0) + 1;
  return {
    id: ruleId ?? `rule:${proposal.patternKey}:${proposal.scope}:${proposal.employeeId ?? "all"}:v${nextVersion}`,
    patternKey: proposal.patternKey,
    scope: proposal.scope,
    employeeId: proposal.employeeId ?? null,
    teamId: null,
    portal: proposal.portal,
    originalCategory: proposal.originalCategory,
    correctedCategory: proposal.correctedCategory,
    correctedStore: proposal.correctedStore,
    status: "approved",
    version: nextVersion,
    approvedBy,
    approvedAt: nowIso,
    createdAt: nowIso,
  };
}

export function rollbackLearningRule(rule: LearningRule, reason: string, nowIso: string): LearningRule {
  return {
    ...rule,
    status: "rolled_back",
    rolledBackAt: nowIso,
    rollbackReason: reason.slice(0, 500),
  };
}

export type RuleApplication = {
  category: string;
  store: string | null;
  ruleId: string;
  confidence: number;
};

/** Applies approved employee-specific rules first, then global rules. */
export function applyLearningRules(
  input: { employeeId: string; portal: string | null; detectedCategory: string; detectedStore?: string | null },
  rules: LearningRule[]
): RuleApplication | null {
  const active = rules.filter((r) => r.status === "approved");
  const key = `${(input.portal ?? "unknown").toLowerCase()}::${input.detectedCategory.toLowerCase()}`;
  const matches = active.filter((r) => r.patternKey === key && r.scope !== "team");
  matches.sort((a, b) => {
    const aEmp = a.scope === "employee" && a.employeeId === input.employeeId ? 1 : 0;
    const bEmp = b.scope === "employee" && b.employeeId === input.employeeId ? 1 : 0;
    if (aEmp !== bEmp) return bEmp - aEmp;
    return b.version - a.version;
  });
  const chosen = matches.find((r) => r.scope === "global" || r.employeeId === input.employeeId);
  if (!chosen) return null;
  return {
    category: chosen.correctedCategory,
    store: chosen.correctedStore ?? input.detectedStore ?? null,
    ruleId: chosen.id,
    confidence: 0.85,
  };
}
