import test from "node:test";
import assert from "node:assert/strict";
import { MAX_INSTALLED_APPLICATIONS, normalizeInstalledApplications } from "./installed-apps";

test("installed applications are cleaned, deduplicated and sorted", () => {
  const apps = normalizeInstalledApplications([
    { name: "Microsoft Excel", executable: "EXCEL.EXE" },
    { name: "Excel duplicate", executable: "excel.exe" },
    { name: "  Google   Chrome ", executable: "chrome.exe" },
    { name: "Own tracker", executable: "NYKOMART.Tracker.exe" },
    { name: "Path injection", executable: "C:\\Windows\\system32\\cmd.exe" },
    { name: "No exe", executable: "notepad" },
    { name: "", executable: "tally.exe" },
  ]);
  assert.deepEqual(apps, [
    { name: "Google Chrome", executable: "chrome.exe" },
    { name: "Microsoft Excel", executable: "excel.exe" },
    { name: "tally", executable: "tally.exe" },
  ]);
});

test("installed application list is capped", () => {
  const many = Array.from({ length: MAX_INSTALLED_APPLICATIONS + 25 }, (_, i) => ({
    name: `App ${i}`,
    executable: `app${i}.exe`,
  }));
  assert.equal(normalizeInstalledApplications(many).length, MAX_INSTALLED_APPLICATIONS);
});
