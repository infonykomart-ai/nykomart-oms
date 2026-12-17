// Smart noise filtering. Micro-switches are never discarded silently: they are
// classified, buffered with their evidence, and merged into a neighbouring
// task only when the context (portal / SKU / folder) proves it is the same task.
import type { NoiseConfig, NoiseDecision } from "./types";

export const DEFAULT_NOISE_CONFIG: NoiseConfig = {
  noiseBelowSeconds: 120,
  evaluateBelowSeconds: 180,
};

export function classifyNoise(
  durationSeconds: number,
  config: NoiseConfig = DEFAULT_NOISE_CONFIG
): { kind: NoiseDecision["kind"]; reason: string } {
  const seconds = Math.max(0, Math.round(durationSeconds));
  if (seconds < config.noiseBelowSeconds) {
    return { kind: "noise", reason: `Under ${config.noiseBelowSeconds}s: potential micro-switch noise.` };
  }
  if (seconds < config.evaluateBelowSeconds) {
    return { kind: "evaluate", reason: `Between ${config.noiseBelowSeconds}s and ${config.evaluateBelowSeconds}s: evaluate context.` };
  }
  return { kind: "eligible", reason: `At least ${config.evaluateBelowSeconds}s: eligible for classification.` };
}

export function shouldCreateWorkBlock(decision: NoiseDecision["kind"]): boolean {
  return decision !== "noise";
}

export function isUtilityApplication(name: string | null | undefined): boolean {
  const n = (name ?? "").toLowerCase();
  return (
    n.includes("snippingtool") ||
    n.includes("snipping tool") ||
    n.includes("calculator") ||
    n.includes("powershell") ||
    n.includes("cmd.exe") ||
    n.includes("notepad") && n.trim() === "notepad"
  );
}
