// Download links shown on the OMS Work Tracker admin page.
// The installer and public test certificate are uploaded to the public
// Supabase Storage bucket "desktop-tracker" by
// desktop-app/windows-tracker/scripts/upload-to-supabase.mjs.
export const DESKTOP_TRACKER_VERSION = "1.0.2";
export const DESKTOP_TRACKER_INSTALLER_FILENAME = "NYKOMART-Work-Tracker-Setup-1.0.2.exe";
export const DESKTOP_TRACKER_CERT_FILENAME = "NYKOMART-Work-Tracker-Test-Signing.cer";
export const DESKTOP_TRACKER_CERT_THUMBPRINT = "2CC165AB7014C692E2554BDCE7A785C3B38D8B6E";
export const DESKTOP_TRACKER_BUCKET = "desktop-tracker";
export const DESKTOP_TRACKER_OFFICE_SERVER_URL = "https://www.nykoinfotech.com";
export const DESKTOP_TRACKER_UPDATE_MANIFEST_FILENAME = "latest.json";

export type DesktopTrackerDownloadLinks = {
  installerUrl: string | null;
  certUrl: string;
  installerFilename: string;
  certFilename: string;
  version: string;
  certThumbprint: string;
};

export function buildDesktopTrackerDownloadLinks(supabaseUrl?: string | null): DesktopTrackerDownloadLinks {
  const base = (supabaseUrl ?? "").trim().replace(/\/+$/, "");
  return {
    installerUrl: base
      ? `${base}/storage/v1/object/public/${DESKTOP_TRACKER_BUCKET}/${DESKTOP_TRACKER_INSTALLER_FILENAME}?download=`
      : null,
    // Small public .cer file committed under public/downloads.
    certUrl: `/downloads/${DESKTOP_TRACKER_CERT_FILENAME}`,
    installerFilename: DESKTOP_TRACKER_INSTALLER_FILENAME,
    certFilename: DESKTOP_TRACKER_CERT_FILENAME,
    version: DESKTOP_TRACKER_VERSION,
    certThumbprint: DESKTOP_TRACKER_CERT_THUMBPRINT,
  };
}
