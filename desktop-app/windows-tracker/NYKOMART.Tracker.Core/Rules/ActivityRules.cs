using NYKOMART.Tracker.Core.Models;

namespace NYKOMART.Tracker.Core.Rules;

/// <summary>
/// Shared, offline-safe rules. The server re-checks every event; these rules
/// stop the agent from collecting data that policy does not allow.
/// </summary>
public static class PathPolicy
{
    private static readonly string[] BlockedFragments =
    {
        "\\windows", "\\program files", "\\program files (x86)", "\\programdata",
        "\\appdata", "\\$recycle.bin", "\\system volume information",
        "\\chrome", "\\edge", "\\firefox", "\\browser"
    };

    public static string Normalize(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return string.Empty;
        var normalized = path.Trim().Replace('/', '\\');
        while (normalized.Contains("\\\\")) normalized = normalized.Replace("\\\\", "\\");
        return normalized.TrimEnd('\\');
    }

    public static bool IsSafeApprovedFolder(string? path)
    {
        var p = Normalize(path);
        if (p.Length < 4 || p[1] != ':' || p[2] != '\\') return false;
        // Reject a drive root (C: or C:\).
        if (p.Length <= 3) return false;
        var lower = p.ToLowerInvariant();
        if (BlockedFragments.Any(f => lower == f.TrimStart('\\') || lower.Contains(f))) return false;
        if (lower.Contains("\\users\\default")) return false;
        return true;
    }

    public static bool IsInsideApprovedFolder(string? filePath, string? approvedFolder)
    {
        var file = Normalize(filePath);
        var folder = Normalize(approvedFolder);
        if (file.Length == 0 || folder.Length == 0) return false;
        var comparison = StringComparison.OrdinalIgnoreCase;
        return file.Equals(folder, comparison) ||
               file.StartsWith(folder + "\\", comparison);
    }

    public static bool IsApprovedApplication(string? executableName, IEnumerable<ApprovedApplication> approved)
    {
        if (string.IsNullOrWhiteSpace(executableName)) return false;
        var exe = NormalizeExecutable(executableName);
        return approved.Any(a => string.Equals(NormalizeExecutable(a.Executable), exe, StringComparison.OrdinalIgnoreCase));
    }

    public static string NormalizeExecutable(string? name)
    {
        var n = (name ?? string.Empty).Trim().ToLowerInvariant();
        if (n.Length == 0) return n;
        return n.EndsWith(".exe", StringComparison.Ordinal) ? n : n + ".exe";
    }
}

/// <summary>
/// Website domain rules. Only the host name (for example pinterest.com) is
/// kept: never the path, query, page contents or search terms.
/// </summary>
public static class WebsiteDomainRules
{
    private static readonly System.Text.RegularExpressions.Regex HostPattern =
        new(@"^[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?)+$",
            System.Text.RegularExpressions.RegexOptions.Compiled);

    private static readonly string[] BrowserExecutables =
    {
        "chrome.exe", "msedge.exe", "brave.exe", "opera.exe", "vivaldi.exe", "firefox.exe", "iexplore.exe"
    };

    public static bool IsBrowserExecutable(string? executableName) =>
        !string.IsNullOrWhiteSpace(executableName) &&
        BrowserExecutables.Contains(executableName.Trim().ToLowerInvariant());

    public static string? ExtractHost(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var text = raw.Trim();
        if (text.Contains(' ')) return null;
        var uriText = text.Contains("://") ? text : "https://" + text;
        if (!Uri.TryCreate(uriText, UriKind.Absolute, out var uri)) return null;
        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) return null;
        var host = uri.Host.ToLowerInvariant().TrimEnd('.');
        if (host.StartsWith("www.", StringComparison.Ordinal)) host = host[4..];
        if (host.Length == 0 || host.Length > 100) return null;
        // Reject IP addresses: the last label must not be all digits.
        var lastDot = host.LastIndexOf('.');
        if (lastDot < 0 || host[(lastDot + 1)..].All(char.IsDigit)) return null;
        return HostPattern.IsMatch(host) ? host : null;
    }
}

public static class ActivityRules
{
    public static bool IsIdle(TimeSpan idleFor, int thresholdSeconds) =>
        idleFor.TotalSeconds >= Math.Max(1, thresholdSeconds);

    public static int DurationSeconds(DateTimeOffset start, DateTimeOffset end)
    {
        var seconds = (end - start).TotalSeconds;
        if (double.IsNaN(seconds) || seconds <= 0) return 0;
        // Never report more than 24 hours for one interval.
        return (int)Math.Min(86_400, Math.Floor(seconds));
    }

    public static bool IsHeartbeatStale(DateTimeOffset? lastHeartbeat, DateTimeOffset now, int heartbeatSeconds)
    {
        if (lastHeartbeat is null) return true;
        var allowed = TimeSpan.FromSeconds(Math.Max(15, heartbeatSeconds) * 3);
        return now - lastHeartbeat.Value > allowed;
    }

    public static string DeviceTypeOrDefault(string? value) =>
        string.Equals(value, "personal", StringComparison.OrdinalIgnoreCase) ? "personal" : "office";
}
