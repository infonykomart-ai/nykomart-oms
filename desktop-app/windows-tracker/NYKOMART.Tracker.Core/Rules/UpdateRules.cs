using NYKOMART.Tracker.Core.Models;

namespace NYKOMART.Tracker.Core.Rules;

/// <summary>
/// Rules for the built-in auto-updater. The app reads a small JSON file
/// (latest.json) from the public update folder, compares versions, and only
/// ever installs a signed installer whose SHA-256 matches the JSON.
/// </summary>
public static class UpdateRules
{
    /// <summary>True when <paramref name="available"/> is newer than <paramref name="current"/>.</summary>
    public static bool IsNewerVersion(Version current, Version available)
    {
        return available.CompareTo(current) > 0;
    }

    /// <summary>
    /// The update is offered only when the newer version is min-required,
    /// or when there is no minimum set. Older builds below the minimum
    /// must update before they can keep tracking.
    /// </summary>
    public static bool IsUpdateRequired(Version current, Version latest, Version? minRequired, bool mandatory)
    {
        if (!IsNewerVersion(current, latest)) return false;
        if (minRequired is not null) return current.CompareTo(minRequired) < 0;
        return mandatory;
    }

    public static bool IsUpdateRequired(Version current, UpdateManifest manifest) =>
        IsUpdateRequired(current, manifest.Latest, manifest.MinRequired, manifest.Mandatory);

    /// <summary>Builds the same manifest fields from the JSON values.</summary>
    public static UpdateManifest Build(string? latestVersion, string? minRequiredVersion, string? downloadUrl,
        string? sha256, string? releaseNotes = null, bool mandatory = false) => new(
            latestVersion?.Trim() ?? string.Empty,
            string.IsNullOrWhiteSpace(minRequiredVersion) ? null : minRequiredVersion.Trim(),
            downloadUrl?.Trim() ?? string.Empty,
            sha256?.Trim() ?? string.Empty,
            releaseNotes,
            mandatory)
        {
            Latest = ParseVersion(latestVersion),
            MinRequired = string.IsNullOrWhiteSpace(minRequiredVersion) ? null : ParseVersion(minRequiredVersion),
        };

    /// <summary>
    /// Parses the version text the app reports (for example "1.0.1",
    /// "1.0.1.0") into a Version. Returns Version 0.0.0.0 for bad text.
    /// </summary>
    public static Version ParseVersion(string? text)
    {
        var cleaned = (text ?? string.Empty).Trim().TrimStart('v', 'V').Trim();
        if (Version.TryParse(cleaned, out var version)) return version;
        return new Version(0, 0, 0, 0);
    }

    /// <summary>True only for a 64-hex SHA-256 value.</summary>
    public static bool IsSha256Hex(string? text)
    {
        if (string.IsNullOrWhiteSpace(text) || text.Length != 64) return false;
        foreach (var c in text)
        {
            bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
            if (!ok) return false;
        }
        return true;
    }
}
