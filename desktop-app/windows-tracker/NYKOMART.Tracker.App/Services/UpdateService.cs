using System;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using NYKOMART.Tracker.Core.Models;
using NYKOMART.Tracker.Core.Rules;

namespace NYKOMART.Tracker.App.Services;

/// <summary>
/// Built-in auto-updater. Flow:
/// 1. Read latest.json (same public folder as the installer).
/// 2. Compare with the running version.
/// 3. Download the installer to a temp file.
/// 4. Check its SHA-256 against the JSON. On mismatch: delete, do not run.
/// 5. Run the installer silently and close the app (the installer stops the
///    old process and Jam replaces files, then offers to relaunch).
/// The check runs a few seconds after start and again every 6 hours.
/// Nothing is installed without the matching hash.
/// </summary>
public sealed class UpdateService
{
    public const string DefaultManifestUrl =
        "https://coowiuszsjxtnfismmfw.supabase.co/storage/v1/object/public/desktop-tracker/latest.json";

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromMinutes(10) };

    private CancellationTokenSource? _loopCts;
    private Task? _loop;
    private bool _updateStarted;

    /// <summary>Current running version. Assembly version is set in the csproj.</summary>
    public static Version CurrentVersion =>
        typeof(UpdateService).Assembly.GetName().Version ?? new Version(1, 0, 0, 0);

    public static string CurrentVersionText => CurrentVersion.ToString();

    /// <summary>Raised with a user message when an update is downloading or installed-pending.</summary>
    public event Action<string>? StatusChanged;

    /// <summary>Raised when a newer version is available. userActionRequired is true for mandatory updates.</summary>
    public event Action<UpdateManifest, bool>? UpdateAvailable;

    public void Start()
    {
        _loopCts ??= new CancellationTokenSource();
        _loop ??= Task.Run(() => RunLoopAsync(_loopCts.Token));
    }

    public void Stop()
    {
        try { _loopCts?.Cancel(); } catch { /* ignore */ }
    }

    private async Task RunLoopAsync(CancellationToken ct)
    {
        // First check soon after start; then every 6 hours.
        try { await Task.Delay(TimeSpan.FromSeconds(8), ct); } catch (OperationCanceledException) { return; }
        while (!ct.IsCancellationRequested)
        {
            try
            {
                var manifest = await FetchManifestAsync(ct);
                if (manifest is not null && UpdateRules.IsUpdateRequired(CurrentVersion, manifest))
                {
                    Raise(manifest, userActionRequired: true);
                    return; // mandatory: UI decides, loop stops so we do not spam
                }
                if (manifest is not null && UpdateRules.IsNewerVersion(CurrentVersion, manifest.Latest))
                {
                    // Optional update: tell the UI once, then keep the loop quiet.
                    Raise(manifest, userActionRequired: false);
                }
            }
            catch (OperationCanceledException) { return; }
            catch { /* offline or bad json: try again next cycle */ }
            try { await Task.Delay(TimeSpan.FromHours(6), ct); } catch (OperationCanceledException) { return; }
        }
    }

    private void Raise(UpdateManifest manifest, bool userActionRequired)
    {
        try { UpdateAvailable?.Invoke(manifest, userActionRequired); } catch { /* UI only */ }
    }

    public async Task<UpdateManifest?> FetchManifestAsync(CancellationToken ct = default, string? manifestUrl = null)
    {
        var url = manifestUrl ?? DefaultManifestUrl;
        using var response = await Http.GetAsync(url, ct);
        if (!response.IsSuccessStatusCode) return null;
        var json = await response.Content.ReadAsStringAsync(ct);
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;

        string? Get(string name) =>
            root.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        bool GetBool(string name) =>
            root.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.True;

        var manifest = UpdateRules.Build(
            Get("latestVersion"),
            Get("minRequiredVersion"),
            Get("downloadUrl"),
            Get("sha256"),
            Get("releaseNotes"),
            GetBool("mandatory"));

        if (string.IsNullOrWhiteSpace(manifest.DownloadUrl)) return null;
        if (!UpdateRules.IsSha256Hex(manifest.Sha256)) return null;
        return manifest;
    }

    /// <summary>Downloads the installer, verifies SHA-256, then runs it. Returns true only when verification passed and the installer was started.</summary>
    public async Task<bool> DownloadAndInstallAsync(UpdateManifest manifest, Action<string>? progress = null, CancellationToken ct = default)
    {
        if (_updateStarted) return false;
        _updateStarted = true;

        string tempPath = Path.Combine(Path.GetTempPath(), $"NYKOMART-Work-Tracker-Setup-{manifest.LatestVersion}.exe");
        try
        {
            progress?.Invoke($"Downloading update {manifest.LatestVersion}…");
            using var response = await Http.GetAsync(manifest.DownloadUrl, HttpCompletionOption.ResponseHeadersRead, ct);
            response.EnsureSuccessStatusCode();
            var total = response.Content.Headers.ContentLength ?? 0;
            await using (var file = File.Create(tempPath))
            await using (var input = await response.Content.ReadAsStreamAsync(ct))
            {
                var buffer = new byte[81920];
                long done = 0;
                int read;
                while ((read = await input.ReadAsync(buffer, ct)) > 0)
                {
                    await file.WriteAsync(buffer.AsMemory(0, read), ct);
                    done += read;
                    if (total > 0 && done % (5 * 1024 * 1024) < buffer.Length)
                        progress?.Invoke($"Downloading update… {(int)(done * 100 / total)}%");
                    ct.ThrowIfCancellationRequested();
                }
            }

            progress?.Invoke("Checking the downloaded file…");
            using var sha = SHA256.Create();
            await using var verify = File.OpenRead(tempPath);
            var hashBytes = await sha.ComputeHashAsync(verify, ct);
            var actual = Convert.ToHexString(hashBytes).ToLowerInvariant();
            var expected = manifest.Sha256.Trim().ToLowerInvariant();
            if (!string.Equals(actual, expected, StringComparison.Ordinal))
            {
                progress?.Invoke("Downloaded file did not match. Update stopped, nothing was installed.");
                try { File.Delete(tempPath); } catch { /* ignore */ }
                _updateStarted = false;
                return false;
            }

            progress?.Invoke("Update verified. Installing now — the app will close and reopen.");
            TrackerAppLifetime.RequestExitForUpdate();
            var startInfo = new ProcessStartInfo(tempPath)
            {
                UseShellExecute = true,
                Arguments = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART",
            };
            Process.Start(startInfo);
            return true;
        }
        catch (OperationCanceledException)
        {
            try { File.Delete(tempPath); } catch { /* ignore */ }
            _updateStarted = false;
            throw;
        }
    }

    private void OnStatus(string message) => StatusChanged?.Invoke(message);
}

/// <summary>Small bridge so the updater can close the app without a circular reference.</summary>
public static class TrackerAppLifetime
{
    public static Action? ExitRequested;
    public static void RequestExitForUpdate()
    {
        try { ExitRequested?.Invoke(); } catch { /* ignore */ }
    }
}
