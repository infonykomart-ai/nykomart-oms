import { requireCapability } from "@/lib/auth/require-capability";
import { createClient } from "@/lib/supabase/server";
import { AutomationRulesClient, type AutomationRuleRow, type AutomationLogRow } from "./automation-rules-client";

// Automation rules engine — v1 admin screen, 2026-08-24. Built after
// comparing against OpenOMS (an open-source OMS with a trigger/condition/
// action engine) — see claude/openoms-comparison-and-speed-2026-08-24.md.
// Deliberately small v1: one trigger type (order.status_changed, fired
// from Hold/Cancel), one condition + one action per rule, internal-only
// actions (no customer messaging — see db/2026-08-24-automation-rules.sql's
// header for why). See src/lib/automation/engine.ts for execution.
export default async function AutomationRulesPage() {
  const employee = await requireCapability("automation_admin");
  const supabase = await createClient();

  const [{ data: companies }, { data: rules }] = await Promise.all([
    supabase.from("companies").select("id, name").in("id", employee.companyIds).order("name"),
    supabase
      .from("automation_rules")
      .select("id, company_id, name, trigger_type, enabled, conditions, actions, fire_count, last_fired_at, created_at")
      .order("created_at", { ascending: false }),
  ]);

  const ruleRows = (rules ?? []) as AutomationRuleRow[];

  // A rule that failed to apply used to leave no trace here: fire_count and
  // last_fired_at say a rule ran, never whether it worked. Show each rule's
  // last few automation_rule_logs rows, so a failed rule stays visible
  // instead of failing silently.
  const logEntries = await Promise.all(
    ruleRows.map(async (rule) => {
      const { data: logs } = await supabase
        .from("automation_rule_logs")
        .select("result, detail, fired_at")
        .eq("rule_id", rule.id)
        .order("fired_at", { ascending: false })
        .limit(3);
      return [rule.id, (logs ?? []) as AutomationLogRow[]] as const;
    })
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-slate-900">🤖 Automation Rules</h1>
      </div>

      <AutomationRulesClient
        companies={companies ?? []}
        rules={ruleRows}
        logs={Object.fromEntries(logEntries)}
      />
    </div>
  );
}
