using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using NYKOMART.Tracker.Core.Interfaces;
using NYKOMART.Tracker.Core.Rules;

namespace NYKOMART.Tracker.Windows.ForegroundApp;

/// <summary>
/// Detects the foreground application name + executable only.
/// Window titles, browser page contents, keystrokes and clipboard are never read.
/// For browsers, only the website host name (for example pinterest.com) is read
/// from the address bar control. The path, query and page text are discarded.
/// </summary>
public sealed class ForegroundAppDetector : IForegroundAppDetector
{
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    private static readonly string[] AddressBarIds =
    {
        "addressEditBox",      // Chrome / Edge / Brave
        "addressbar-input",    // Edge
        "urlbar-input",        // Firefox
        "omnibox-input",       // Chromium
        "address-bar",
    };

    private static readonly string[] AddressBarNames =
    {
        "address and search bar",
        "address bar",
        "search or enter address",
        "search with google or enter address",
        "search using google or enter address",
        "search or type url",
        "enter search term or url",
    };

    public ForegroundAppInfo? GetForegroundApp()
    {
        try
        {
            var hwnd = GetForegroundWindow();
            if (hwnd == IntPtr.Zero) return null;
            GetWindowThreadProcessId(hwnd, out var pid);
            if (pid == 0) return null;

            using var process = Process.GetProcessById((int)pid);
            var exe = process.ProcessName + ".exe";
            var display = exe;
            try
            {
                var module = process.MainModule;
                if (module?.FileName is { Length: > 0 })
                {
                    exe = Path.GetFileName(module.FileName).ToLowerInvariant();
                    var description = FileVersionInfo.GetVersionInfo(module.FileName).FileDescription;
                    if (!string.IsNullOrWhiteSpace(description)) display = description.Trim();
                }
            }
            catch
            {
                // Protected/system processes may deny MainModule access; process name still works.
            }
            if (display.Length > 120) display = display[..120];
            if (exe.Length > 160) exe = exe[..160];

            var domain = WebsiteDomainRules.IsBrowserExecutable(exe) ? TryReadAddressBarDomain(hwnd) : null;
            return new ForegroundAppInfo(display, exe, domain);
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// Reads only the browser address bar edit control and returns its host name.
    /// Any failure (elevated browser, closed window, unsupported browser) returns null.
    /// </summary>
    private static string? TryReadAddressBarDomain(IntPtr hwnd)
    {
        try
        {
            var root = AutomationElement.FromHandle(hwnd);
            if (root is null) return null;
            var edits = root.FindAll(
                TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
            var checkedCount = 0;
            foreach (AutomationElement element in edits)
            {
                if (++checkedCount > 40) break;
                string id, name;
                try
                {
                    id = element.Current.AutomationId ?? string.Empty;
                    name = element.Current.Name ?? string.Empty;
                }
                catch
                {
                    continue;
                }
                if (!IsAddressBar(id, name)) continue;
                if (!element.TryGetCurrentPattern(ValuePattern.Pattern, out var pattern)) continue;
                var raw = ((ValuePattern)pattern).Current.Value;
                var host = WebsiteDomainRules.ExtractHost(raw);
                if (host is not null) return host;
            }
        }
        catch
        {
            // UI Automation can fail on protected or closed windows — ignore.
        }
        return null;
    }

    private static bool IsAddressBar(string id, string name)
    {
        foreach (var known in AddressBarIds)
            if (string.Equals(id, known, StringComparison.OrdinalIgnoreCase)) return true;
        var lowerName = name.Trim().ToLowerInvariant();
        foreach (var known in AddressBarNames)
            if (lowerName == known || lowerName.Contains(known)) return true;
        return false;
    }
}
