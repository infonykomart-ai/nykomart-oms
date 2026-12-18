import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDesktopSummaryLines,
  buildDraftGroups,
  computeActiveMinutesForDay,
  normalizeWebsiteDomain,
  resolveSupersededBrowserDraft,
  summarizeDailyWork,
  trackerRowBody,
  normalizeWindowsPath,
  validateApprovedFolderPath,
  validateDesktopEvent,
  type DraftSourceEvent,
} from "./validation";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const UUID_C = "33333333-3333-4333-8333-333333333333";
const FOLDER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_FOLDER_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const EMP = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const DEVICE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const folders = new Map([
  [
    FOLDER_ID,
    {
      mappingId: FOLDER_ID,
      employeeId: EMP,
      deviceId: null,
      folderDisplayName: "Orders",
      projectId: null,
      approvalStatus: "approved",
    },
  ],
  [
    OTHER_FOLDER_ID,
    {
      mappingId: OTHER_FOLDER_ID,
      employeeId: EMP,
      deviceId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      folderDisplayName: "Other PC folder",
      projectId: null,
      approvalStatus: "approved",
    },
  ],
]);

function ctx(now: Date) {
  return { folders, employeeId: EMP, deviceId: DEVICE, now };
}

function baseEvent(over: Record<string, unknown> = {}) {
  return {
    eventUuid: UUID_A,
    eventType: "file_modified",
    eventAt: "2026-12-15T05:00:00.000Z",
    folderMappingId: FOLDER_ID,
    fileName: "orders.xlsx",
    fileExtension: ".xlsx",
    metadata: { size_bytes: 100 },
    ...over,
  };
}

test("accepts approved folder file metadata and strips path from file name", () => {
  const now = new Date("2026-12-15T06:00:00.000Z");
  const ok = validateDesktopEvent(baseEvent(), ctx(now));
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.value.eventType, "file_modified");
    assert.equal(ok.value.folderMappingId, FOLDER_ID);
    assert.equal(ok.value.fileName, "orders.xlsx");
    assert.equal(ok.value.metadata.size_bytes, 100);
  }
  const pathName = validateDesktopEvent(baseEvent({ fileName: "C:\\Users\\me\\secret.docx" }), ctx(now));
  assert.equal(pathName.ok, false);
});

test("rejects unapproved/missing folder, other-device folder and file event without mapping", () => {
  const now = new Date("2026-12-15T06:00:00.000Z");
  assert.equal(validateDesktopEvent(baseEvent({ folderMappingId: null }), ctx(now)).ok, false);
  assert.equal(validateDesktopEvent(baseEvent({ folderMappingId: "99999999-9999-4999-8999-999999999999" }), ctx(now)).ok, false);
  assert.equal(validateDesktopEvent(baseEvent({ folderMappingId: OTHER_FOLDER_ID }), ctx(now)).ok, false);
});

test("event validation rejects bad uuid, unknown type, future/old timestamps and oversized metadata keys", () => {
  const now = new Date("2026-12-15T06:00:00.000Z");
  assert.equal(validateDesktopEvent(baseEvent({ eventUuid: "not-a-uuid" }), ctx(now)).ok, false);
  assert.equal(validateDesktopEvent(baseEvent({ eventType: "keystroke" }), ctx(now)).ok, false);
  assert.equal(validateDesktopEvent(baseEvent({ eventAt: "2026-12-15T06:06:00.000Z" }), ctx(now)).ok, false);
  assert.equal(validateDesktopEvent(baseEvent({ eventAt: "2026-01-01T00:00:00.000Z" }), ctx(now)).ok, false);

  const sanitized = validateDesktopEvent(
    baseEvent({ metadata: { duration_seconds: 45, clipboard: "secret", keystrokes: "abc", windowTitle: "private" } }),
    ctx(now)
  );
  assert.equal(sanitized.ok, true);
  if (sanitized.ok) {
    assert.deepEqual(sanitized.value.metadata, { duration_seconds: 45 });
  }
});

test("sku metadata keeps only SKU codes and drops anything else", () => {
  const now = new Date("2026-12-15T06:00:00.000Z");
  const ok = validateDesktopEvent(
    baseEvent({ metadata: { size_bytes: 100, sku: "cj-24, ST-39B, RTH-WH-11A, secret words, 12-34" } }),
    ctx(now)
  );
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.value.metadata.sku, "CJ-24,ST-39B,RTH-WH-11A");

  const bad = validateDesktopEvent(baseEvent({ metadata: { sku: "password secret" } }), ctx(now));
  assert.equal(bad.ok, true);
  if (bad.ok) assert.equal(bad.value.metadata.sku, undefined);
});

test("website_domain metadata keeps only a safe host name and drops full URLs", () => {
  const now = new Date("2026-12-15T06:00:00.000Z");
  const ok = validateDesktopEvent(
    {
      eventUuid: UUID_B,
      eventType: "app_active",
      eventAt: "2026-12-15T05:10:00.000Z",
      applicationName: "Google Chrome",
      executableName: "chrome.exe",
      metadata: { duration_seconds: 60, website_domain: "https://www.Pinterest.com/pin/123?x=secret" },
    },
    ctx(now)
  );
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.value.metadata, { duration_seconds: 60 });

  assert.equal(normalizeWebsiteDomain("WWW.Instagram.com"), "instagram.com");
  assert.equal(normalizeWebsiteDomain("pinterest.com"), "pinterest.com");
  assert.equal(normalizeWebsiteDomain("pinterest.com/secret page"), null);
  assert.equal(normalizeWebsiteDomain("localhost"), null);
  assert.equal(normalizeWebsiteDomain(123), null);

  const withHost = validateDesktopEvent(
    {
      eventUuid: UUID_B,
      eventType: "app_active",
      eventAt: "2026-12-15T05:10:00.000Z",
      applicationName: "Google Chrome",
      executableName: "chrome.exe",
      metadata: { duration_seconds: 60, website_domain: "www.pinterest.com" },
    },
    ctx(now)
  );
  assert.equal(withHost.ok, true);
  if (withHost.ok) assert.equal(withHost.value.metadata.website_domain, "pinterest.com");
});

test("tracker row body uses latest generated text for accepted drafts and keeps edited text", () => {
  const accepted = trackerRowBody({
    status: "accepted",
    employee_description: "Used Google Chrome. Time consumed: 30 minutes (7 sessions), 10:15 am-11:00 am.",
    generated_description: "Used Google Chrome. Time consumed: 48 minutes (16 sessions), 10:15 am-11:27 am. Websites: pinterest.com.",
    title: "Application work — Google Chrome",
  });
  assert.match(accepted, /48 minutes/);
  assert.match(accepted, /Websites: pinterest\.com/);

  const edited = trackerRowBody({
    status: "edited",
    employee_description: "Manual note by employee",
    generated_description: "Used Google Chrome. Time consumed: 48 minutes (16 sessions).",
    title: "Application work — Google Chrome",
  });
  assert.equal(edited, "Manual note by employee");

  // Old auto text saved under status "edited" must still show fresh time.
  const staleAutoEdited = trackerRowBody({
    status: "edited",
    employee_description: "Used Google Chrome. Time consumed: 30 minutes (7 sessions), 10:15 am–11:00 am.",
    generated_description: "Used Google Chrome. Time consumed: 48 minutes (16 sessions), 10:15 am–11:27 am. Websites: pinterest.com.",
    title: "Application work — Google Chrome",
  });
  assert.match(staleAutoEdited, /48 minutes/);
  assert.match(staleAutoEdited, /Websites: pinterest\.com/);

  const draft = trackerRowBody({
    status: "draft",
    employee_description: null,
    generated_description: "Used  Excel.   Time consumed: 2 minutes.",
    title: "Application work — Excel",
  });
  assert.equal(draft, "Used Excel. Time consumed: 2 minutes.");
});

test("browser work is one line per website with the full-day total time", () => {
  const events: DraftSourceEvent[] = [
    { id: UUID_A, eventUuid: UUID_A, eventType: "app_active", eventAt: "2026-12-15T04:45:00.000Z", folderMappingId: null, fileName: null, fileExtension: null, applicationName: "Google Chrome", executableName: "chrome.exe", metadata: { duration_seconds: 120, website_domain: "pinterest.com" } },
    { id: UUID_B, eventUuid: UUID_B, eventType: "app_active", eventAt: "2026-12-15T04:50:00.000Z", folderMappingId: null, fileName: null, fileExtension: null, applicationName: "Google Chrome", executableName: "chrome.exe", metadata: { duration_seconds: 60, website_domain: "instagram.com" } },
    // Same website again after a gap in the day: must add to the same line.
    { id: UUID_C, eventUuid: UUID_C, eventType: "app_active", eventAt: "2026-12-15T07:30:00.000Z", folderMappingId: null, fileName: null, fileExtension: null, applicationName: "Google Chrome", executableName: "chrome.exe", metadata: { duration_seconds: 180, website_domain: "www.pinterest.com" } },
  ];
  const groups = buildDraftGroups({ events, activeMinutes: 6 });
  assert.equal(groups.length, 2);
  const pinterest = groups.find((g) => g.title === "Website work — pinterest.com");
  assert.ok(pinterest);
  assert.equal(pinterest!.sourceEventIds.length, 2);
  assert.match(pinterest!.generatedDescription, /Worked on pinterest\.com in Google Chrome\./);
  assert.match(pinterest!.generatedDescription, /Time consumed: 5 minutes \(2 sessions\)/);
  const instagram = groups.find((g) => g.title === "Website work — instagram.com");
  assert.ok(instagram);
  assert.match(instagram!.generatedDescription, /Time consumed: 1 minute \(1 session\)/);
  assert.doesNotMatch(pinterest!.generatedDescription, /https?:\/\//);
});

test("old browser app draft is removed when website rows replace it, hand-written note keeps 0 time", () => {
  const names = new Set(["Google Chrome", "chrome.exe"]);
  assert.equal(
    resolveSupersededBrowserDraft(
      { title: "Application work — Google Chrome", status: "accepted", employee_description: null },
      names
    ),
    "delete"
  );
  assert.equal(
    resolveSupersededBrowserDraft(
      {
        title: "Application work — Google Chrome",
        status: "edited",
        employee_description: "Used Google Chrome. Time consumed: 48 minutes (16 sessions).",
      },
      names
    ),
    "delete"
  );
  assert.equal(
    resolveSupersededBrowserDraft(
      { title: "Application work — Google Chrome", status: "edited", employee_description: "Checked orders manually" },
      names
    ),
    "zero-time"
  );
  assert.equal(
    resolveSupersededBrowserDraft(
      { title: "Work in Orders", status: "accepted", employee_description: null },
      names
    ),
    "keep"
  );
  assert.equal(
    resolveSupersededBrowserDraft(
      { title: "Application work — Microsoft Excel", status: "accepted", employee_description: null },
      names
    ),
    "keep"
  );
  assert.equal(
    resolveSupersededBrowserDraft(
      { title: "Application work — Google Chrome", status: "excluded", employee_description: null },
      names
    ),
    "keep"
  );
});

test("daily summary shows one total per website and one per folder", () => {
  const summary = summarizeDailyWork({
    events: [
      { metadata: { duration_seconds: 120, website_domain: "amazon.in" } },
      { metadata: { duration_seconds: 600, website_domain: "www.amazon.in" } },
      { metadata: { duration_seconds: 60, website_domain: "pinterest.com" } },
      { metadata: { duration_seconds: 60 } },
    ],
    drafts: [
      { title: "Work in Orders", status: "accepted", suggested_duration_minutes: 45 },
      { title: "Work in Orders", status: "draft", suggested_duration_minutes: 30 },
      { title: "Work in Designs", status: "excluded", suggested_duration_minutes: 20 },
    ],
  });
  assert.deepEqual(summary.websites, [
    { domain: "amazon.in", minutes: 12 },
    { domain: "pinterest.com", minutes: 1 },
  ]);
  assert.deepEqual(summary.folders, [
    { name: "Orders", minutes: 75 },
  ]);
});

test("app events are accepted without a folder mapping", () => {
  const now = new Date("2026-12-15T06:00:00.000Z");
  const ok = validateDesktopEvent(
    {
      eventUuid: UUID_B,
      eventType: "app_active",
      eventAt: "2026-12-15T05:10:00.000Z",
      applicationName: "Microsoft Excel",
      executableName: "EXCEL.EXE",
      metadata: { duration_seconds: 120 },
    },
    ctx(now)
  );
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.value.executableName, "excel.exe");
    assert.equal(ok.value.folderMappingId, null);
  }
});

test("approved folder path policy blocks system, AppData and browser folders", () => {
  assert.equal(normalizeWindowsPath("D:/Work/Orders/"), "D:\\Work\\Orders");
  assert.equal(validateApprovedFolderPath("D:\\Work\\Orders").ok, true);
  for (const bad of [
    "C:\\Windows\\System32",
    "C:\\Program Files\\App",
    "C:\\Users\\me\\AppData\\Roaming",
    "C:\\Users\\me\\Chrome\\Default",
    "D:\\",
    "relative\\path",
  ]) {
    assert.equal(validateApprovedFolderPath(bad).ok, false, bad);
  }
});

test("draft grouping makes one work item per folder (not one per save), with unmapped fallback", () => {
  const events: DraftSourceEvent[] = [
    {
      id: UUID_A,
      eventUuid: UUID_A,
      eventType: "file_created",
      eventAt: "2026-12-15T05:00:00.000Z",
      folderMappingId: FOLDER_ID,
      fileName: "orders.xlsx",
      fileExtension: "xlsx",
      applicationName: null,
      executableName: null,
      metadata: {},
      folderDisplayName: "Orders",
      projectId: "pppppppp-pppp-4ppp-8ppp-pppppppppppp",
    },
    {
      id: UUID_B,
      eventUuid: UUID_B,
      eventType: "file_modified",
      eventAt: "2026-12-15T05:01:00.000Z",
      folderMappingId: FOLDER_ID,
      fileName: "orders.xlsx",
      fileExtension: "xlsx",
      applicationName: null,
      executableName: null,
      metadata: {},
      folderDisplayName: "Orders",
      projectId: "pppppppp-pppp-4ppp-8ppp-pppppppppppp",
    },
    {
      id: UUID_C,
      eventUuid: UUID_C,
      eventType: "file_modified",
      eventAt: "2026-12-15T05:02:00.000Z",
      folderMappingId: null,
      fileName: "loose.txt",
      fileExtension: "txt",
      applicationName: null,
      executableName: null,
      metadata: {},
      folderDisplayName: null,
      projectId: null,
    },
  ];
  const groups = buildDraftGroups({ events, activeMinutes: 30 });
  const orders = groups.find((g) => g.title === "Work in Orders");
  assert.ok(orders);
  assert.equal(orders!.sourceEventIds.length, 2);
  assert.match(orders!.generatedDescription, /orders\.xlsx/);
  assert.equal(orders!.projectId, "pppppppp-pppp-4ppp-8ppp-pppppppppppp");
  const general = groups.find((g) => g.title === "General Desktop Activity");
  assert.ok(general);
  assert.equal(general!.unmapped, true);
  // Suggested minutes are distributed, integer and never negative.
  const total = groups.reduce((s, g) => s + g.suggestedDurationMinutes, 0);
  assert.equal(total, 30);
});

test("application usage produces one item with reported duration", () => {
  const events: DraftSourceEvent[] = [
    {
      id: UUID_A,
      eventUuid: UUID_A,
      eventType: "app_active",
      eventAt: "2026-12-15T05:00:00.000Z",
      folderMappingId: null,
      fileName: null,
      fileExtension: null,
      applicationName: "Microsoft Excel",
      executableName: "excel.exe",
      metadata: { duration_seconds: 120 },
    },
    {
      id: UUID_B,
      eventUuid: UUID_B,
      eventType: "app_active",
      eventAt: "2026-12-15T05:05:00.000Z",
      folderMappingId: null,
      fileName: null,
      fileExtension: null,
      applicationName: "Microsoft Excel",
      executableName: "excel.exe",
      metadata: { duration_seconds: 180 },
    },
  ];
  const groups = buildDraftGroups({ events, activeMinutes: 5 });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, "Application work — Microsoft Excel");
  assert.match(groups[0].generatedDescription, /5 minute/);
});

test("active time unions overlapping devices and never counts after last heartbeat", () => {
  const dayStart = new Date("2026-12-15T00:00:00+05:30").getTime();
  const dayEnd = dayStart + 86_400_000;
  const intervals = [
    // Device 1: 10:00–10:20 IST (overlaps device 2 10:10–10:30)
    {
      deviceId: "dev1",
      intervalType: "active" as const,
      startAt: "2026-12-15T04:30:00.000Z",
      endAt: "2026-12-15T04:50:00.000Z",
    },
    {
      deviceId: "dev2",
      intervalType: "active" as const,
      startAt: "2026-12-15T04:40:00.000Z",
      endAt: "2026-12-15T05:00:00.000Z",
    },
    // Device 2 idle time is excluded.
    {
      deviceId: "dev2",
      intervalType: "idle" as const,
      startAt: "2026-12-15T05:00:00.000Z",
      endAt: "2026-12-15T05:30:00.000Z",
    },
    // Device 3 open interval after crash: heartbeat 11:00 IST, so only 10 min.
    {
      deviceId: "dev3",
      intervalType: "active" as const,
      startAt: "2026-12-15T05:20:00.000Z",
      endAt: null,
    },
  ];
  const hb = new Map<string, string | null>([
    ["dev1", "2026-12-15T05:00:00.000Z"],
    ["dev2", "2026-12-15T05:30:00.000Z"],
    ["dev3", "2026-12-15T05:30:00.000Z"], // 11:00 IST
  ]);
  const minutes = computeActiveMinutesForDay({ intervals, dayStartMs: dayStart, dayEndMs: dayEnd, heartbeatByDevice: hb });
  // Union: 10:00–10:30 = 30 min, open dev3 10:50–11:00 = 10 min (gap), total 40.
  assert.equal(minutes, 40);

  // Open interval with no heartbeat is never counted.
  const noHb = computeActiveMinutesForDay({
    intervals: [intervals[3]],
    dayStartMs: dayStart,
    dayEndMs: dayEnd,
    heartbeatByDevice: new Map([["dev3", null]]),
  });
  assert.equal(noHb, 0);
});

test("daily report summary lines include drafts, accepted and edited (never excluded)", () => {
  const lines = buildDesktopSummaryLines([
    { title: "Work in Orders", employee_description: "Updated dispatch sheet", generated_description: "gen", suggested_duration_minutes: 25, status: "edited" },
    { title: "Work in Designs", employee_description: "ignored", generated_description: "gen", suggested_duration_minutes: 10, status: "excluded" },
    { title: "Draft only", employee_description: "not accepted yet", generated_description: "gen", suggested_duration_minutes: 5, status: "draft" },
    { title: "Application work — Excel", employee_description: null, generated_description: "Used Excel for 12 minute(s).", suggested_duration_minutes: 12, status: "accepted" },
  ]);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\- Work in Orders: Updated dispatch sheet \(about 25 min desktop time\)$/);
  assert.match(lines[1], /Draft only: not accepted yet/);
  assert.match(lines[2], /Application work — Excel: Used Excel/);
});

test("readable app and folder lines include time consumed, file names and per-PC time", () => {
  const events: DraftSourceEvent[] = [
    { id: UUID_A, eventUuid: UUID_A, eventType: "app_active", eventAt: "2026-12-15T04:45:00.000Z", folderMappingId: null, fileName: null, fileExtension: null, applicationName: "Google Chrome", executableName: "chrome.exe", metadata: { duration_seconds: 120 }, deviceId: "dev-A", deviceName: "Office PC" },
    { id: UUID_B, eventUuid: UUID_B, eventType: "app_active", eventAt: "2026-12-15T05:45:00.000Z", folderMappingId: null, fileName: null, fileExtension: null, applicationName: "Google Chrome", executableName: "chrome.exe", metadata: { duration_seconds: 180 }, deviceId: "dev-B", deviceName: "Home Laptop" },
    { id: UUID_C, eventUuid: UUID_C, eventType: "file_modified", eventAt: "2026-12-15T04:30:00.000Z", folderMappingId: FOLDER_ID, fileName: "SKU-123-orders.xlsx", fileExtension: "xlsx", applicationName: null, executableName: null, metadata: {}, folderDisplayName: "Orders", projectId: null, deviceId: "dev-A", deviceName: "Office PC" },
  ];
  const groups = buildDraftGroups({ events, activeMinutes: 10 });
  const chrome = groups.find((g) => g.title.includes("Google Chrome"));
  assert.ok(chrome);
  assert.match(chrome!.generatedDescription, /Used Google Chrome\. Time consumed: 5 minutes \(2 sessions\)/);
  assert.match(chrome!.generatedDescription, /Devices: Office PC: 1 activity — 2 minutes; Home Laptop: 1 activity — 3 minutes\./);

  const orders = groups.find((g) => g.title === "Work in Orders");
  assert.ok(orders);
  assert.match(orders!.generatedDescription, /Worked in folder "Orders"/);
  assert.match(orders!.generatedDescription, /Files worked on: SKU-123-orders\.xlsx\./);
});
