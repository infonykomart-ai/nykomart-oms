using Microsoft.Win32;
using NYKOMART.Tracker.Core.Interfaces;

namespace NYKOMART.Tracker.Windows.Startup;

/// <summary>
/// Per-user Windows startup registration (HKCU Run). It starts the visible
/// tracker after Windows login; no hidden service is installed.
/// </summary>
public sealed class StartupManager : IStartupManager
{
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string ValueName = "NYKOMART Work Tracker";

    public bool IsEnabled()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunKey, false);
            return key?.GetValue(ValueName) is string value && value.Length > 0;
        }
        catch
        {
            return false;
        }
    }

    public void Enable(string executablePath)
    {
        using var key = Registry.CurrentUser.CreateSubKey(RunKey, true);
        key.SetValue(ValueName, $"\"{executablePath}\" --startup");
    }

    public void Disable()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunKey, true);
            key?.DeleteValue(ValueName, false);
        }
        catch
        {
            // Ignore missing value / permissions.
        }
    }
}
