using System.Diagnostics;
using System.IO;
using Microsoft.Win32;
using NYKOMART.Tracker.Core.Interfaces;
using NYKOMART.Tracker.Core.Models;

namespace NYKOMART.Tracker.Windows.InstalledApps;

/// <summary>
/// Collects applications installed on this Windows PC from the registry
/// (App Paths and Uninstall entries). Performs no network access and reads no
/// user documents; the list is sent to OMS so installed applications can be
/// auto-approved for tracking.
/// </summary>
public sealed class InstalledAppsCollector : IInstalledAppsCollector
{
    private const int MaxApplications = 400;

    public IReadOnlyList<InstalledApplication> Collect()
    {
        var byExe = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            CollectAppPaths(byExe);
            CollectUninstallEntries(byExe);
        }
        catch
        {
            // Partial registry access is still useful; return what was collected.
        }

        return byExe
            .Select(kv => new InstalledApplication(kv.Value, kv.Key))
            .OrderBy(a => a.Name, StringComparer.OrdinalIgnoreCase)
            .Take(MaxApplications)
            .ToList();
    }

    private static void CollectAppPaths(Dictionary<string, string> byExe)
    {
        var roots = new[]
        {
            (RegistryHive.LocalMachine, RegistryView.Registry64),
            (RegistryHive.LocalMachine, RegistryView.Registry32),
            (RegistryHive.CurrentUser, RegistryView.Registry64),
            (RegistryHive.CurrentUser, RegistryView.Registry32),
        };
        foreach (var (hive, view) in roots)
        {
            try
            {
                using var baseKey = RegistryKey.OpenBaseKey(hive, view);
                using var appPaths = baseKey.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths");
                if (appPaths is null) continue;
                foreach (var subName in appPaths.GetSubKeyNames())
                {
                    if (!subName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) continue;
                    try
                    {
                        using var sub = appPaths.OpenSubKey(subName);
                        var target = sub?.GetValue(null) as string;
                        AddExecutable(byExe, target, null, subName);
                    }
                    catch
                    {
                        // Skip inaccessible entries.
                    }
                }
            }
            catch
            {
                // Skip inaccessible registry view.
            }
        }
    }

    private static void CollectUninstallEntries(Dictionary<string, string> byExe)
    {
        var roots = new[]
        {
            (RegistryHive.LocalMachine, RegistryView.Registry64),
            (RegistryHive.LocalMachine, RegistryView.Registry32),
            (RegistryHive.CurrentUser, RegistryView.Registry64),
            (RegistryHive.CurrentUser, RegistryView.Registry32),
        };
        foreach (var (hive, view) in roots)
        {
            try
            {
                using var baseKey = RegistryKey.OpenBaseKey(hive, view);
                using var uninstall = baseKey.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall");
                if (uninstall is null) continue;
                foreach (var subName in uninstall.GetSubKeyNames())
                {
                    try
                    {
                        using var sub = uninstall.OpenSubKey(subName);
                        if (sub is null) continue;
                        var displayName = sub.GetValue("DisplayName") as string;
                        if (string.IsNullOrWhiteSpace(displayName)) continue;
                        var icon = sub.GetValue("DisplayIcon") as string;
                        var exePath = ExtractExePath(icon);
                        if (exePath is null) continue;
                        AddExecutable(byExe, exePath, displayName, null);
                    }
                    catch
                    {
                        // Skip inaccessible entries.
                    }
                }
            }
            catch
            {
                // Skip inaccessible registry view.
            }
        }
    }

    private static string? ExtractExePath(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var value = raw.Trim();
        if (value.StartsWith('"'))
        {
            var end = value.IndexOf('"', 1);
            if (end > 1) value = value[1..end];
        }
        else
        {
            var comma = value.IndexOf(',');
            if (comma > 0) value = value[..comma];
        }
        var exeIndex = value.IndexOf(".exe", StringComparison.OrdinalIgnoreCase);
        if (exeIndex < 0) return null;
        value = value[..(exeIndex + 4)].Trim().Trim('"');
        return value;
    }

    private static void AddExecutable(Dictionary<string, string> byExe, string? rawPath, string? preferredName, string? fallbackExeName)
    {
        if (string.IsNullOrWhiteSpace(rawPath) && string.IsNullOrWhiteSpace(fallbackExeName)) return;
        var exeName = fallbackExeName;
        var path = ExtractExePath(rawPath) ?? rawPath?.Trim().Trim('"');
        if (!string.IsNullOrWhiteSpace(path))
        {
            try
            {
                var fileName = Path.GetFileName(path);
                if (!string.IsNullOrWhiteSpace(fileName)) exeName = fileName;
            }
            catch
            {
                // Keep fallback name.
            }
        }
        if (string.IsNullOrWhiteSpace(exeName) || !exeName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return;
        exeName = exeName.ToLowerInvariant();
        if (exeName == "nykomart.tracker.exe" || exeName.Length > 160) return;
        if (byExe.ContainsKey(exeName)) return;

        var display = preferredName?.Trim();
        if (string.IsNullOrWhiteSpace(display) && !string.IsNullOrWhiteSpace(path))
        {
            try
            {
                var description = FileVersionInfo.GetVersionInfo(path).FileDescription;
                if (!string.IsNullOrWhiteSpace(description)) display = description.Trim();
            }
            catch
            {
                // Missing file or no version info.
            }
        }
        display ??= Path.GetFileNameWithoutExtension(exeName);
        display = display.Replace('\r', ' ').Replace('\n', ' ').Trim();
        if (display.Length > 120) display = display[..120];
        byExe[exeName] = string.IsNullOrWhiteSpace(display) ? exeName : display;
    }
}
