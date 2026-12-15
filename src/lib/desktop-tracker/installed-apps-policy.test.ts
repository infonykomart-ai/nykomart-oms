import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("installed-app auto-approve never reactivates admin-removed applications", () => {
  const service = readFileSync(join(process.cwd(), "src/lib/desktop-tracker/service.ts"), "utf8");
  const start = service.indexOf("export async function autoApproveInstalledApplications");
  assert.ok(start >= 0, "autoApproveInstalledApplications missing");
  const body = service.slice(start, service.indexOf("export async function recordConsent", start));

  assert.match(body, /Existing row \(active or admin-removed\) is left untouched/);
  assert.match(body, /if \(row\.active\) approvedCount\+\+/);
  assert.doesNotMatch(body, /reactivateIds/);
  assert.doesNotMatch(body, /\.update\(\{ active: true/);
  assert.match(body, /reactivatedCount: 0/);
});
