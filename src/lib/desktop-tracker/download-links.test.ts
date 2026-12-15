import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDesktopTrackerDownloadLinks,
  DESKTOP_TRACKER_CERT_FILENAME,
  DESKTOP_TRACKER_INSTALLER_FILENAME,
  DESKTOP_TRACKER_OFFICE_SERVER_URL,
} from "./download-links";

test("download links build from Supabase public storage URL", () => {
  const links = buildDesktopTrackerDownloadLinks("https://example.supabase.co/");
  assert.equal(
    links.installerUrl,
    `https://example.supabase.co/storage/v1/object/public/desktop-tracker/${DESKTOP_TRACKER_INSTALLER_FILENAME}?download=`
  );
  assert.equal(links.certUrl, `/downloads/${DESKTOP_TRACKER_CERT_FILENAME}`);
});

test("office server URL is the live custom domain", () => {
  assert.equal(DESKTOP_TRACKER_OFFICE_SERVER_URL, "https://www.nykoinfotech.com");
});

test("installer link is hidden when Supabase URL is missing", () => {
  const links = buildDesktopTrackerDownloadLinks(undefined);
  assert.equal(links.installerUrl, null);
  assert.equal(links.certUrl, `/downloads/${DESKTOP_TRACKER_CERT_FILENAME}`);
});
