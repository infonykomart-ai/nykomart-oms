// 2026-12-15 — Windows Work Tracker administration screen.
// Access: attendance_admin capability + company scope (existing OMS roles).
import Link from "next/link";
import { requireCapability } from "@/lib/auth/require-capability";
import { createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { todayIST } from "@/lib/attendance/ist-date";
import {
  buildDesktopTrackerDownloadLinks,
  DESKTOP_TRACKER_OFFICE_SERVER_URL,
} from "@/lib/desktop-tracker/download-links";
import { getAdminWorkBlockSummary, getAdminWorkDoneSummary } from "@/lib/work-tracer/service";
import {
  assignApprovedFolder,
  removeFolderMapping,
  reviewFolderRequest,
  addApprovedApplication,
  removeApprovedApplication,
  revokeDesktopDevice,
  saveTrackerSettings,
} from "./actions";

export const dynamic = "force-dynamic";

function heartbeatLabel(value: string | null): { text: string; online: boolean } {
  if (!value) return { text: "Never", online: false };
  const diffMin = Math.round((Date.now() - new Date(value).getTime()) / 60_000);
  if (diffMin <= 3) return { text: `${diffMin <= 0 ? "Just now" : `${diffMin} min ago`}`, online: true };
  if (diffMin < 60) return { text: `${diffMin} min ago`, online: false };
  if (diffMin < 1440) return { text: `${Math.round(diffMin / 60)} h ago`, online: false };
  return { text: new Date(value).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }), online: false };
}

export default async function WorkTrackerAdminPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const authed = await requireCapability("attendance_admin");
  const sp = await searchParams;
  const supabase = createServiceRoleClientUnchecked();
  const { data: companies } = await supabase
    .from("companies")
    .select("id, name")
    .in("id", authed.companyIds)
    .order("name");
  const companyList = companies ?? [];
  const selectedCompanyId =
    typeof sp.company === "string" && authed.companyIds.includes(sp.company)
      ? sp.company
      : companyList.find((c) => c.id === authed.currentCompanyId)?.id ?? companyList[0]?.id ?? null;

  if (!selectedCompanyId) {
    return (
      <div className="p-4 md:p-6">
        <h1 className="text-lg font-semibold text-slate-900">💻 Work Tracker</h1>
        <p className="mt-2 text-sm text-slate-500">No company is available for your account.</p>
      </div>
    );
  }

  const today = todayIST();
  const downloadLinks = buildDesktopTrackerDownloadLinks(process.env.NEXT_PUBLIC_SUPABASE_URL);
  const [employeesRes, devicesRes, foldersRes, requestsRes, appsRes, settingsRes, draftsRes, submissionsRes, eventsRes, consentsRes] =
    await Promise.all([
      supabase
        .from("employees")
        .select("id, name, employee_code, active")
        .eq("company_id", selectedCompanyId)
        .order("name"),
      supabase
        .from("desktop_devices")
        .select("id, employee_id, device_name, device_type, os_version, app_version, status, tracking_state, consent_at, last_heartbeat_at, created_at")
        .eq("company_id", selectedCompanyId)
        .order("created_at", { ascending: false }),
      supabase
        .from("desktop_folder_mappings")
        .select("id, employee_id, device_id, folder_display_name, approved_path, project_id, approval_status, created_at")
        .eq("company_id", selectedCompanyId)
        .order("created_at", { ascending: false }),
      supabase
        .from("desktop_folder_requests")
        .select("id, employee_id, device_id, requested_path, reason, status, review_note, created_at, reviewed_at")
        .eq("company_id", selectedCompanyId)
        .order("created_at", { ascending: false })
        .limit(50),
      supabase
        .from("desktop_approved_applications")
        .select("id, application_name, executable_name, active")
        .eq("company_id", selectedCompanyId)
        .order("application_name"),
      supabase
        .from("desktop_tracker_settings")
        .select("idle_threshold_seconds, heartbeat_seconds, foreground_check_seconds, sync_interval_seconds, pause_allowed")
        .eq("company_id", selectedCompanyId)
        .maybeSingle(),
      supabase
        .from("employee_desktop_work_drafts")
        .select("id, employee_id, report_date, title, employee_description, generated_description, suggested_duration_minutes, status, updated_at")
        .eq("company_id", selectedCompanyId)
        .gte("report_date", today)
        .order("updated_at", { ascending: false })
        .limit(80)
        .then((r) => (r.error ? { data: [] as NonNullable<typeof r.data>, error: r.error } : r)),
      supabase
        .from("employee_daily_report_submissions")
        .select("employee_id, report_date, status, employee_remarks, submitted_at")
        .eq("company_id", selectedCompanyId)
        .eq("report_date", today),
      supabase
        .from("desktop_activity_events")
        .select("id, employee_id, device_id, event_type, application_name, file_name, event_at")
        .eq("company_id", selectedCompanyId)
        .order("event_at", { ascending: false })
        .limit(30)
        .then((r) => (r.error ? { data: [] as NonNullable<typeof r.data>, error: r.error } : r)),
      supabase
        .from("desktop_tracking_consents")
        .select("id, employee_id, device_id, consent_version, consent_status, consented_at, revoked_at, created_at")
        .order("created_at", { ascending: false })
        .limit(40)
        .then((r) => (r.error ? { data: [] as NonNullable<typeof r.data>, error: r.error } : r)),
    ]);

  const employees = employeesRes.data ?? [];
  const empName = new Map(employees.map((e) => [e.id, e.name]));
  const devices = devicesRes.data ?? [];
  const deviceName = new Map(devices.map((d) => [d.id, `${d.device_name} (${d.device_type})`]));
  const activeDevices = devices.filter((d) => d.status !== "revoked");
  const folders = (foldersRes.data ?? []).filter((f) => f.approval_status === "approved");
  const removedFolders = (foldersRes.data ?? []).filter((f) => f.approval_status === "removed").slice(0, 10);
  const requests = requestsRes.data ?? [];
  const pendingRequests = requests.filter((r) => r.status === "pending");
  const apps = appsRes.data ?? [];
  const settings = settingsRes.data ?? {
    idle_threshold_seconds: 300,
    heartbeat_seconds: 60,
    foreground_check_seconds: 15,
    sync_interval_seconds: 60,
    pause_allowed: true,
  };
  const drafts = draftsRes.data ?? [];
  const submissions = submissionsRes.data ?? [];
  const submissionByEmp = new Map(submissions.map((s) => [s.employee_id, s]));
  const events = eventsRes.data ?? [];
  const consents = (consentsRes.data ?? []).filter((c) => {
    const dev = devices.find((d) => d.id === c.device_id);
    return !!dev;
  });
  const draftsByEmp = new Map<string, typeof drafts>();
  for (const d of drafts) {
    const list = draftsByEmp.get(d.employee_id) ?? [];
    list.push(d);
    draftsByEmp.set(d.employee_id, list);
  }
  const [workBlockSummary, workDoneSummary] = await Promise.all([
    getAdminWorkBlockSummary(selectedCompanyId, today).catch(() => null),
    getAdminWorkDoneSummary(selectedCompanyId, today).catch(() => null),
  ]);

  return (
    <div className="space-y-5 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-900">💻 Windows Work Tracker</h1>
          <p className="text-xs text-slate-500">
            Registered computers, approved folders/applications, consent, activity and daily report drafts.
          </p>
        </div>
        <Link
          href="/dashboard/attendance/admin"
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
        >
          ← Attendance Admin
        </Link>
      </div>

      <form method="get" className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-500">Company</label>
          <select name="company" defaultValue={selectedCompanyId} className="rounded-lg border border-slate-300 px-3 py-2 text-sm">
            {companyList.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-600">
          Show
        </button>
      </form>

      {/* Installer downloads */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-800">Windows tracker installer &amp; test certificate</h2>
            <p className="mt-1 text-xs text-slate-500">
              Share these two files with employees. Install the certificate first, then run the installer on each Windows PC.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <a
              href={downloadLinks.certUrl}
              download={downloadLinks.certFilename}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Download test certificate (.cer)
            </a>
            {downloadLinks.installerUrl ? (
              <a
                href={downloadLinks.installerUrl}
                className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                Download installer ({downloadLinks.version})
              </a>
            ) : (
              <span className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-700">
                Installer link is not configured
              </span>
            )}
          </div>
        </div>
        <div className="mt-3 grid gap-2 text-xs text-slate-600 md:grid-cols-2">
          <div className="rounded-lg bg-slate-50 p-3">
            <div className="font-semibold text-slate-800">1. Trust the test certificate (first time on each PC)</div>
            <p className="mt-1">
              Open the downloaded <span className="font-mono">{downloadLinks.certFilename}</span> → Install Certificate → Current User or
              Local Machine → Place all certificates in the following store → Trusted Root Certification Authorities → Finish.
            </p>
            <code className="mt-2 block overflow-x-auto rounded bg-slate-900/5 px-2 py-1 font-mono text-[11px]">
              certutil -user -addstore Root {downloadLinks.certFilename}
            </code>
          </div>
          <div className="rounded-lg bg-slate-50 p-3">
            <div className="font-semibold text-slate-800">2. Install the tracker</div>
            <p className="mt-1">
              Run <span className="font-mono">{downloadLinks.installerFilename}</span>, open NYKOMART Work Tracker, keep the OMS Server URL as{" "}
              <span className="font-mono">{DESKTOP_TRACKER_OFFICE_SERVER_URL}</span>, sign in with the OMS email and password, choose computer type{" "}
              <span className="font-semibold">office</span> for a single office PC, accept the privacy consent, then turn on “Start with Windows” in Sync &amp; Settings.
              If the app shows “device revoked or blocked”, click <span className="font-semibold">Sign out</span> and register again with the OMS login. Old installers (1.0.0 / 1.0.1 / 1.0.2) should be replaced with this one.
            </p>
          </div>
        </div>
        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-900">
          <div className="font-semibold">Antivirus or Windows Defender blocks the tracker (false warning)</div>
          <p className="mt-1">
            The installer and app are signed with the company test certificate, so Windows Defender, SmartScreen or third-party antivirus can
            flag or remove them. Do not turn off antivirus. On the affected PC: Windows Security → Virus &amp; threat protection → Protection
            history → select the blocked item → Allow on device (or Actions → Restore), then download the installer again if the file was
            removed. If the block repeats, add an exclusion for the installer file and for the app folder{" "}
            <span className="font-mono">%LOCALAPPDATA%\\Programs\\NYKOMART Work Tracker</span> (Windows Security → Virus &amp; threat
            protection → Manage settings → Exclusions → Add an exclusion → Folder), then install again. For SmartScreen on the installer, choose
            More info → Run anyway. A CA-issued code-signing certificate removes these warnings for all PCs.
          </p>
        </div>
        <p className="mt-3 text-[11px] text-slate-400">
          Installer signer: NYKO MART Work Tracker (Test Signing) · Certificate thumbprint:{" "}
          <span className="font-mono">{downloadLinks.certThumbprint}</span>. This test certificate is trusted only on PCs where step 1 is done.
          A CA-issued code-signing certificate removes step 1.
        </p>
      </section>

      {/* Devices */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="mb-1 text-sm font-semibold text-slate-800">Registered computers ({devices.length})</h2>
        <p className="mb-3 text-xs text-slate-500">
          Active devices: {activeDevices.length} · Online now:{" "}
          {activeDevices.filter((d) => heartbeatLabel(d.last_heartbeat_at).online && d.status === "active").length} · Revoked:{" "}
          {devices.filter((d) => d.status === "revoked").length}
        </p>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-slate-600">
              <tr>
                <th className="px-3 py-2">Employee</th>
                <th className="px-3 py-2">Device</th>
                <th className="px-3 py-2">Type</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Tracking</th>
                <th className="px-3 py-2">Last heartbeat</th>
                <th className="px-3 py-2">Consent</th>
                <th className="px-3 py-2">Version</th>
                <th className="px-3 py-2">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {devices.map((d) => {
                const hb = heartbeatLabel(d.last_heartbeat_at);
                const online = hb.online && d.status === "active";
                return (
                  <tr key={d.id}>
                    <td className="px-3 py-1.5 font-medium text-slate-800">{empName.get(d.employee_id) ?? "—"}</td>
                    <td className="px-3 py-1.5">
                      {d.device_name}
                      {d.os_version && <div className="text-[10px] text-slate-400">{d.os_version}</div>}
                    </td>
                    <td className="px-3 py-1.5 capitalize">{d.device_type}</td>
                    <td className="px-3 py-1.5">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          d.status === "active"
                            ? "bg-emerald-100 text-emerald-700"
                            : d.status === "pending"
                              ? "bg-amber-100 text-amber-700"
                              : "bg-red-100 text-red-700"
                        }`}
                      >
                        {d.status}
                      </span>
                    </td>
                    <td className="px-3 py-1.5">
                      {d.status === "revoked" ? "—" : online ? `${d.tracking_state} · online` : `${d.tracking_state} · offline`}
                    </td>
                    <td className="px-3 py-1.5">{hb.text}</td>
                    <td className="px-3 py-1.5">{d.consent_at ? "Granted" : "Not yet"}</td>
                    <td className="px-3 py-1.5">{d.app_version ?? "—"}</td>
                    <td className="px-3 py-1.5">
                      {d.status !== "revoked" && (
                        <form action={revokeDesktopDevice}>
                          <input type="hidden" name="deviceId" value={d.id} />
                          <button
                            type="submit"
                            className="rounded-md border border-red-200 px-2 py-1 text-[11px] font-medium text-red-600 hover:bg-red-50"
                          >
                            Revoke
                          </button>
                        </form>
                      )}
                    </td>
                  </tr>
                );
              })}
              {devices.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-3 py-6 text-center text-slate-400">
                    No desktop devices registered yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Tracker settings */}
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="mb-3 text-sm font-semibold text-slate-800">Tracking policy</h2>
          <form action={saveTrackerSettings} className="grid grid-cols-2 gap-3 text-xs">
            <input type="hidden" name="companyId" value={selectedCompanyId} />
            <label>
              Idle threshold (seconds)
              <input
                type="number"
                name="idleThresholdSeconds"
                min={30}
                max={3600}
                defaultValue={settings.idle_threshold_seconds}
                className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5"
              />
            </label>
            <label>
              Heartbeat (seconds)
              <input
                type="number"
                name="heartbeatSeconds"
                min={15}
                max={600}
                defaultValue={settings.heartbeat_seconds}
                className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5"
              />
            </label>
            <label>
              Foreground app check (seconds)
              <input
                type="number"
                name="foregroundCheckSeconds"
                min={5}
                max={120}
                defaultValue={settings.foreground_check_seconds}
                className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5"
              />
            </label>
            <label>
              Sync interval (seconds)
              <input
                type="number"
                name="syncIntervalSeconds"
                min={15}
                max={900}
                defaultValue={settings.sync_interval_seconds}
                className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5"
              />
            </label>
            <label className="col-span-2 flex items-center gap-2">
              <input type="checkbox" name="pauseAllowed" defaultChecked={settings.pause_allowed} />
              Allow employees to pause tracking
            </label>
            <div className="col-span-2">
              <button type="submit" className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800">
                Save policy
              </button>
            </div>
          </form>
        </section>

        {/* Approve application */}
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="mb-1 text-sm font-semibold text-slate-800">Approved applications ({apps.filter((a) => a.active).length})</h2>
          <p className="mb-3 text-xs text-slate-500">
            Applications installed on a registered PC are auto-approved automatically. You can still add or remove entries here.
          </p>
          <form action={addApprovedApplication} className="flex flex-wrap items-end gap-2 text-xs">
            <input type="hidden" name="companyId" value={selectedCompanyId} />
            <label className="flex-1">
              Application name
              <input
                name="applicationName"
                required
                placeholder="Microsoft Excel"
                className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5"
              />
            </label>
            <label className="flex-1">
              Executable
              <input
                name="executableName"
                required
                placeholder="excel.exe"
                className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5"
              />
            </label>
            <button type="submit" className="rounded-lg bg-slate-900 px-3 py-1.5 font-semibold text-white hover:bg-slate-800">
              Add
            </button>
          </form>
          <ul className="mt-3 divide-y divide-slate-100 text-xs">
            {apps.map((a) => (
              <li key={a.id} className="flex items-center justify-between gap-2 py-1.5">
                <span className={a.active ? "text-slate-800" : "text-slate-400 line-through"}>
                  {a.application_name} <span className="text-slate-400">({a.executable_name})</span>
                </span>
                {a.active && (
                  <form action={removeApprovedApplication}>
                    <input type="hidden" name="applicationId" value={a.id} />
                    <button type="submit" className="rounded-md border border-slate-300 px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-50">
                      Remove
                    </button>
                  </form>
                )}
              </li>
            ))}
            {apps.length === 0 && <li className="py-2 text-slate-400">No approved applications yet.</li>}
          </ul>
        </section>
      </div>

      {/* Assign folder */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="mb-1 text-sm font-semibold text-slate-800">Assign approved folder</h2>
        <p className="mb-3 text-xs text-slate-500">
          Folders assigned here are approved immediately. Safe work folders added from an employee&apos;s PC are also auto-approved.
        </p>
        <form action={assignApprovedFolder} className="grid gap-3 text-xs md:grid-cols-5">
          <label>
            Employee
            <select name="employeeId" required className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5">
              <option value="">Select…</option>
              {employees.filter((e) => e.active !== false).map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                  {e.employee_code ? ` (${e.employee_code})` : ""}
                </option>
              ))}
            </select>
          </label>
          <label>
            Display name
            <input name="folderDisplayName" required placeholder="Orders (Excel)" className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5" />
          </label>
          <label className="md:col-span-2">
            Approved Windows path (no system/AppData/browser folders)
            <input name="approvedPath" required placeholder="D:\Work\Orders" className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5" />
          </label>
          <label>
            Device (optional)
            <select name="deviceId" className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5">
              <option value="">Any device</option>
              {activeDevices.map((d) => (
                <option key={d.id} value={d.id}>
                  {empName.get(d.employee_id) ?? "—"} — {d.device_name}
                </option>
              ))}
            </select>
          </label>
          <input type="hidden" name="projectId" value="" />
          <div className="md:col-span-5">
            <button type="submit" className="rounded-lg bg-slate-900 px-3 py-1.5 font-semibold text-white hover:bg-slate-800">
              Assign folder
            </button>
          </div>
        </form>
      </section>

      {/* Folder mappings */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="mb-3 text-sm font-semibold text-slate-800">Approved folders ({folders.length})</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-slate-600">
              <tr>
                <th className="px-3 py-2">Employee</th>
                <th className="px-3 py-2">Folder</th>
                <th className="px-3 py-2">Path</th>
                <th className="px-3 py-2">Device</th>
                <th className="px-3 py-2">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {folders.map((f) => (
                <tr key={f.id}>
                  <td className="px-3 py-1.5">{empName.get(f.employee_id) ?? "—"}</td>
                  <td className="px-3 py-1.5 font-medium">{f.folder_display_name}</td>
                  <td className="px-3 py-1.5 font-mono text-[11px]">{f.approved_path}</td>
                  <td className="px-3 py-1.5">{f.device_id ? deviceName.get(f.device_id) ?? "—" : "Any device"}</td>
                  <td className="px-3 py-1.5">
                    <form action={removeFolderMapping}>
                      <input type="hidden" name="mappingId" value={f.id} />
                      <button type="submit" className="rounded-md border border-red-200 px-2 py-0.5 text-[11px] text-red-600 hover:bg-red-50">
                        Remove
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
              {folders.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-slate-400">
                    No approved folders yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {removedFolders.length > 0 && (
          <p className="mt-2 text-[11px] text-slate-400">
            Recently removed: {removedFolders.map((f) => `${f.folder_display_name} (${empName.get(f.employee_id) ?? "—"})`).join(", ")}
          </p>
        )}
      </section>

      {/* Folder requests */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="mb-1 text-sm font-semibold text-slate-800">Folder requests ({pendingRequests.length} pending)</h2>
        <p className="mb-3 text-xs text-slate-500">
          Safe folder requests from registered PCs are auto-approved. Only blocked or unsafe paths stay pending for review.
        </p>
        <div className="space-y-2">
          {pendingRequests.map((r) => (
            <div key={r.id} className="rounded-lg border border-amber-200 bg-amber-50/50 p-3 text-xs">
              <div className="font-medium text-slate-800">
                {empName.get(r.employee_id) ?? "—"} requested <span className="font-mono">{r.requested_path}</span>
              </div>
              {r.reason && <div className="mt-1 text-slate-600">Reason: {r.reason}</div>}
              <form action={reviewFolderRequest} className="mt-2 flex flex-wrap items-center gap-2">
                <input type="hidden" name="requestId" value={r.id} />
                <input
                  name="reviewNote"
                  placeholder="Note (optional)"
                  className="flex-1 rounded-lg border border-slate-300 px-2 py-1 text-xs"
                />
                <button
                  type="submit"
                  name="decision"
                  value="approved"
                  className="rounded-md bg-emerald-600 px-2.5 py-1 font-medium text-white hover:bg-emerald-500"
                >
                  Approve
                </button>
                <button
                  type="submit"
                  name="decision"
                  value="rejected"
                  className="rounded-md border border-red-200 px-2.5 py-1 font-medium text-red-600 hover:bg-red-50"
                >
                  Reject
                </button>
              </form>
            </div>
          ))}
          {pendingRequests.length === 0 && <p className="text-xs text-slate-400">No pending folder requests.</p>}
          {requests.filter((r) => r.status !== "pending").length > 0 && (
            <details className="text-xs">
              <summary className="cursor-pointer text-slate-500">
                Reviewed requests ({requests.filter((r) => r.status !== "pending").length})
              </summary>
              <ul className="mt-2 space-y-1">
                {requests.filter((r) => r.status !== "pending").map((r) => (
                  <li key={r.id} className="text-slate-600">
                    <span className={r.status === "approved" ? "text-emerald-700" : "text-red-600"}>{r.status}</span> ·{" "}
                    {empName.get(r.employee_id) ?? "—"} · <span className="font-mono">{r.requested_path}</span>
                    {r.review_note ? ` · ${r.review_note}` : ""}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      </section>

      {/* 2026-12-17 — Unified Work Blocks (employee work intelligence) */}
      {workBlockSummary && (
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="mb-1 text-sm font-semibold text-slate-800">Unified Work Blocks ({today})</h2>
          <p className="mb-3 text-xs text-slate-500">
            Related activity merged into business work blocks. Active time is from non-overlapping intervals; unique SKUs and output references are counted once.
          </p>
          <div className="mb-3 flex flex-wrap gap-2 text-xs">
            <span className="rounded-full bg-slate-100 px-2.5 py-1 text-slate-700">Blocks: {workBlockSummary.totalBlocks}</span>
            <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-emerald-700">Confirmed: {workBlockSummary.confirmedBlocks}</span>
            <span className="rounded-full bg-amber-50 px-2.5 py-1 text-amber-700">Pending: {workBlockSummary.pendingBlocks}</span>
            <span className="rounded-full bg-slate-100 px-2.5 py-1 text-slate-700">Active: {Math.round(workBlockSummary.activeSeconds / 60)} min</span>
            <span className="rounded-full bg-slate-100 px-2.5 py-1 text-slate-700">Unique SKUs: {workBlockSummary.uniqueSkus}</span>
            <span className="rounded-full bg-slate-100 px-2.5 py-1 text-slate-700">Unique output refs: {workBlockSummary.outputReferences}</span>
            {workBlockSummary.duplicateOutputs > 0 && (
              <span className="rounded-full bg-red-50 px-2.5 py-1 text-red-700">Duplicate refs blocked: {workBlockSummary.duplicateOutputs}</span>
            )}
          </div>
          {workBlockSummary.employees.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-3 py-2">Employee</th>
                    <th className="px-3 py-2">Blocks</th>
                    <th className="px-3 py-2">Confirmed</th>
                    <th className="px-3 py-2">Active time</th>
                    <th className="px-3 py-2">Unique SKUs</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {workBlockSummary.employees.map((e) => (
                    <tr key={e.employeeId}>
                      <td className="px-3 py-1.5 font-medium text-slate-800">{e.employeeName}</td>
                      <td className="px-3 py-1.5">{e.blocks}</td>
                      <td className="px-3 py-1.5">{e.confirmed}</td>
                      <td className="px-3 py-1.5">{Math.round(e.activeSeconds / 60)} min</td>
                      <td className="px-3 py-1.5">{e.uniqueSkus}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-xs text-slate-400">No unified work blocks for today yet.</p>
          )}
        </section>
      )}

      {/* 2026-12-17c — Work Done Report summary from OMS Daily Work Report core fields */}
      {workDoneSummary && workDoneSummary.totalItems > 0 && (
        <section className="rounded-xl border border-indigo-200 bg-indigo-50/30 p-4 shadow-sm">
          <h2 className="mb-1 text-sm font-semibold text-slate-800">Work Done Report ({today})</h2>
          <p className="mb-3 text-xs text-slate-500">
            Counts come from the OMS Daily Work Report fields: qty done, an explicit number in the description, or an explicit SKU list.
            Auto-generated tracker rows are excluded so observed app time is not counted as reported output.
          </p>
          <div className="mb-3 flex flex-wrap gap-2 text-xs">
            <span className="rounded-full bg-white px-2.5 py-1 text-slate-700">Work entries: {workDoneSummary.totalItems}</span>
            <span className="rounded-full bg-white px-2.5 py-1 text-indigo-700">Counted qty total: {workDoneSummary.totalQuantity}</span>
            <span className="rounded-full bg-white px-2.5 py-1 text-slate-700">Unique SKUs: {workDoneSummary.uniqueSkus}</span>
            <span className="rounded-full bg-white px-2.5 py-1 text-slate-700">Reported time: {Math.round(workDoneSummary.reportedSeconds / 60)} min</span>
          </div>
          {workDoneSummary.byWorkType.length > 0 && (
            <div className="mb-3 flex flex-wrap gap-1.5">
              {workDoneSummary.byWorkType.map((t) => (
                <span key={t.workType} className="rounded-full bg-white px-2 py-0.5 text-[11px] text-slate-700">
                  {t.label}: {t.items} log{t.items === 1 ? "" : "s"}
                  {t.quantityKnownItems > 0 && ` · ${t.quantity} counted`}
                </span>
              ))}
            </div>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-white text-slate-600">
                <tr>
                  <th className="px-3 py-2">Employee</th>
                  <th className="px-3 py-2">Work entries</th>
                  <th className="px-3 py-2">Counted qty</th>
                  <th className="px-3 py-2">Unique SKUs</th>
                  <th className="px-3 py-2">Reported time</th>
                  <th className="px-3 py-2">Top work type</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {workDoneSummary.employees.map((e) => (
                  <tr key={e.employeeId}>
                    <td className="px-3 py-1.5 font-medium text-slate-800">{e.employeeName}</td>
                    <td className="px-3 py-1.5">{e.items}</td>
                    <td className="px-3 py-1.5">{e.quantity}</td>
                    <td className="px-3 py-1.5">{e.uniqueSkus}</td>
                    <td className="px-3 py-1.5">{Math.round(e.reportedSeconds / 60)} min</td>
                    <td className="px-3 py-1.5">{e.topWorkType ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Drafts vs submitted reports */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="mb-1 text-sm font-semibold text-slate-800">Today&apos;s drafts vs submitted reports ({today})</h2>
        <p className="mb-3 text-xs text-slate-500">
          Desktop drafts are suggestions. The submitted report uses the existing daily report workflow; the two stay separate
          so nobody can confuse an observation with a confirmed report.
        </p>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-slate-600">
              <tr>
                <th className="px-3 py-2">Employee</th>
                <th className="px-3 py-2">Desktop drafts</th>
                <th className="px-3 py-2">Report status</th>
                <th className="px-3 py-2">Submitted report remarks</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {employees
                .filter((e) => draftsByEmp.has(e.id) || submissionByEmp.has(e.id))
                .map((e) => {
                  const list = draftsByEmp.get(e.id) ?? [];
                  const sub = submissionByEmp.get(e.id);
                  return (
                    <tr key={e.id}>
                      <td className="px-3 py-2 font-medium">{e.name}</td>
                      <td className="px-3 py-2">
                        {list.length === 0
                          ? "—"
                          : list.map((d) => (
                              <div key={d.id} className="mb-1">
                                <span className="font-medium">{d.title}</span>{" "}
                                <span className="text-slate-400">[{d.status}]</span>
                                {d.suggested_duration_minutes > 0 ? ` ~${d.suggested_duration_minutes} min` : ""}
                                <div className="text-[11px] text-slate-500">
                                  {(d.employee_description || d.generated_description || "").slice(0, 180)}
                                </div>
                              </div>
                            ))}
                      </td>
                      <td className="px-3 py-2">{sub ? sub.status : "Not submitted"}</td>
                      <td className="max-w-md whitespace-pre-wrap px-3 py-2 text-slate-600">{sub?.employee_remarks ?? "—"}</td>
                    </tr>
                  );
                })}
              {drafts.length === 0 && submissions.length === 0 && (
                <tr>
                  <td colSpan={4} className="px-3 py-6 text-center text-slate-400">
                    No desktop drafts or report submissions for today.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Recent activity */}
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="mb-3 text-sm font-semibold text-slate-800">Recent desktop activity (metadata only)</h2>
          <ul className="space-y-1 text-xs">
            {events.map((ev) => (
              <li key={ev.id} className="flex flex-wrap items-center justify-between gap-2 text-slate-600">
                <span>
                  <span className="font-medium text-slate-800">{empName.get(ev.employee_id) ?? "—"}</span> · {ev.event_type}
                  {ev.application_name ? ` · ${ev.application_name}` : ""}
                  {ev.file_name ? ` · ${ev.file_name}` : ""}
                </span>
                <span className="text-[11px] text-slate-400">
                  {new Date(ev.event_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })}
                </span>
              </li>
            ))}
            {events.length === 0 && <li className="text-slate-400">No desktop events yet.</li>}
          </ul>
        </section>

        {/* Consent + audit history */}
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="mb-3 text-sm font-semibold text-slate-800">Consent history</h2>
          <ul className="space-y-1 text-xs">
            {consents.slice(0, 20).map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 text-slate-600">
                <span>
                  <span className="font-medium text-slate-800">{empName.get(c.employee_id) ?? "—"}</span> · {c.consent_status}{" "}
                  (v{c.consent_version})
                </span>
                <span className="text-[11px] text-slate-400">
                  {new Date(c.created_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}
                </span>
              </li>
            ))}
            {consents.length === 0 && <li className="text-slate-400">No consent records yet.</li>}
          </ul>
          <p className="mt-3 text-[11px] text-slate-400">
            Admin changes (folder assign/remove, request review, app policy, device revoke, settings) are written to the existing
            OMS Audit Log.
          </p>
        </section>
      </div>
    </div>
  );
}
