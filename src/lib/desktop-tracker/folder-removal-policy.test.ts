import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const service = readFileSync(join(process.cwd(), "src/lib/desktop-tracker/service.ts"), "utf8");

function body(startNeedle: string, endNeedle?: string): string {
  const start = service.indexOf(startNeedle);
  assert.ok(start >= 0, `missing ${startNeedle}`);
  const end = endNeedle ? service.indexOf(endNeedle, start) : service.length;
  assert.ok(end > start, `missing end after ${startNeedle}`);
  return service.slice(start, end);
}

test("admin-removed folder is never re-approved by auto-approve paths", () => {
  const ensure = body("async function ensureApprovedFolderMapping", "export type FolderRequestSubmitResult");
  assert.match(ensure, /existing\.approval_status !== "approved"/);
  assert.match(ensure, /blockedAsRemoved: true/);

  const pending = body("export async function autoApprovePendingFolderRequests", "/**\n * Auto-approves NEW applications");
  assert.match(pending, /approval_status === "removed"/);
  assert.match(pending, /if \(!check\.ok\) continue;[\s\S]*existing\?\.approval_status === "removed"\) continue;/);
});

test("employee re-adding a removed folder creates a pending admin review request", () => {
  const submit = body("export async function submitFolderRequest", "/** Backward-compatible name");
  assert.match(submit, /approval_status === "removed"/);
  assert.match(submit, /status: "pending"/);
  assert.match(submit, /Waiting for admin review/);
  assert.doesNotMatch(submit, /approval_status: "approved"[\s\S]*removed/);
});

test("folder-requests API returns status and desktop app shows pending correctly", () => {
  const route = readFileSync(join(process.cwd(), "src/app/api/desktop/folder-requests/route.ts"), "utf8");
  assert.match(route, /status: result\.status/);

  const models = readFileSync(
    join(process.cwd(), "desktop-app/windows-tracker/NYKOMART.Tracker.Core/Models/Models.cs"),
    "utf8"
  );
  assert.match(models, /FolderRequestResult\(bool Ok, string Path, string DisplayName, string Status/);

  const coordinator = readFileSync(
    join(process.cwd(), "desktop-app/windows-tracker/NYKOMART.Tracker.App/Services/TrackingCoordinator.cs"),
    "utf8"
  );
  assert.match(coordinator, /result\.Status == "pending"/);
  assert.match(coordinator, /admin review/);
});
