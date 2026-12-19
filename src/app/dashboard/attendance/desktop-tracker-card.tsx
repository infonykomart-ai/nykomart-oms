// 2026-12-19 — employee-facing install card. Until now the Windows Work
// Tracker download links were only on the admin page; employees can now get
// the installer and test certificate directly from their Attendance page.
// Hidden once the employee has an active registered computer.
import type { DesktopTrackerDownloadLinks } from "@/lib/desktop-tracker/download-links";

export function DesktopTrackerCard({
  links,
  serverUrl,
}: {
  links: DesktopTrackerDownloadLinks;
  serverUrl: string;
}) {
  return (
    <section className="mb-6 rounded-xl border border-emerald-200 bg-emerald-50/50 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">💻 Install NYKOMART Work Tracker on your Windows PC</h2>
          <p className="mt-1 text-xs text-slate-600">
            Your work report rows will come automatically from this app. Install it once, sign in with your OMS login, and accept the privacy consent.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a
            href={links.certUrl}
            download={links.certFilename}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Download certificate (.cer)
          </a>
          {links.installerUrl ? (
            <a
              href={links.installerUrl}
              className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
            >
              Download Work Tracker ({links.version})
            </a>
          ) : (
            <span className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-700">
              Installer link is not configured
            </span>
          )}
        </div>
      </div>
      <div className="mt-3 grid gap-2 text-xs text-slate-600 md:grid-cols-2">
        <div className="rounded-lg bg-white/80 p-3">
          <div className="font-semibold text-slate-800">1. Install the certificate first (only first time)</div>
          <p className="mt-1">
            Open <span className="font-mono">{links.certFilename}</span> → Install Certificate → Current User → Place all certificates in
            the following store → Trusted Root Certification Authorities → Finish.
          </p>
        </div>
        <div className="rounded-lg bg-white/80 p-3">
          <div className="font-semibold text-slate-800">2. Run the installer and sign in</div>
          <p className="mt-1">
            Run <span className="font-mono">{links.installerFilename}</span>, keep the OMS Server URL as{" "}
            <span className="font-mono">{serverUrl}</span>, sign in with your OMS email and password, choose computer type{" "}
            <span className="font-semibold">office</span>, then accept the privacy consent. If the app shows &ldquo;consent pending&rdquo;,
            open Sync &amp; Settings → Review privacy notice → tick the box → I Consent. Turn on &ldquo;Start with Windows&rdquo;.
          </p>
        </div>
      </div>
      <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50/70 p-2.5 text-[11px] text-amber-900">
        <span className="font-semibold">Antivirus or Windows Defender blocked the installer?</span> This is a false warning because the app uses
        a company test certificate. Do not turn off antivirus. Open Windows Security → Virus &amp; threat protection → Protection history,
        choose the blocked item, and click <span className="font-semibold">Allow on device</span> (or Actions → Restore). If the file was
        removed, download it again. Your admin can also add an exclusion for the installer and for the app folder{" "}
        <span className="font-mono">%LOCALAPPDATA%\\Programs\\NYKOMART Work Tracker</span>. Then run the installer again.
      </div>
      <p className="mt-2 text-[11px] text-slate-500">
        Old versions (1.0.0 / 1.0.1 / 1.0.2) are not supported. If the app shows &ldquo;device revoked or blocked&rdquo;, click Sign out and
        register again with your OMS login.
      </p>
    </section>
  );
}
