// Pure validation for the list of installed applications sent by the
// desktop agent. The server auto-approves these for the company so admins do
// not need to add every installed program manually.
export type InstalledApplicationInput = {
  name: string;
  executable: string;
};

export const MAX_INSTALLED_APPLICATIONS = 400;
const EXE_RE = /^[a-z0-9][a-z0-9._ -]{0,150}\.exe$/i;
const OWN_TRACKER_EXE = "nykomart.tracker.exe";

function cleanName(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.trim().replace(/\s+/g, " ").slice(0, 120);
  return cleaned || fallback;
}

export function normalizeInstalledApplications(input: unknown): InstalledApplicationInput[] {
  if (!Array.isArray(input)) return [];
  const byExe = new Map<string, InstalledApplicationInput>();
  for (const raw of input) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const rawExe = typeof item.executable === "string" ? item.executable.trim().toLowerCase() : "";
    // Accept only a bare executable name, never a full path.
    if (!rawExe || rawExe.includes("/") || rawExe.includes("\\")) continue;
    if (!EXE_RE.test(rawExe) || rawExe === OWN_TRACKER_EXE) continue;
    if (byExe.has(rawExe)) continue;
    byExe.set(rawExe, {
      executable: rawExe,
      name: cleanName(item.name, rawExe.replace(/\.exe$/i, "")),
    });
    if (byExe.size >= MAX_INSTALLED_APPLICATIONS) break;
  }
  return Array.from(byExe.values()).sort((a, b) => a.name.localeCompare(b.name));
}
