using System.Diagnostics;
using System.Runtime.InteropServices;
using NYKOMART.Tracker.Core.Interfaces;

namespace NYKOMART.Tracker.Windows.ForegroundApp;

/// <summary>
/// Detects the foreground application name + executable only.
/// Window titles, browser page contents, keystrokes and clipboard are never read.
/// </summary>
public sealed class ForegroundAppDetector : IForegroundAppDetector
{
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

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
            return new ForegroundAppInfo(display, exe);
        }
        catch
        {
            return null;
        }
    }
}
