using System.Collections.Concurrent;
using System.IO;
using NYKOMART.Tracker.Core.Interfaces;
using NYKOMART.Tracker.Core.Models;
using NYKOMART.Tracker.Core.Rules;

namespace NYKOMART.Tracker.Windows.FolderWatcher;

/// <summary>
/// Watches ONLY administrator-approved folders. Sends metadata events (file
/// name, extension, event type) — never file contents. Windows can drop
/// FileSystemWatcher notifications (buffer overflow / sleep), so the watcher
/// keeps a snapshot per folder and rescans after an error or resume.
/// </summary>
public sealed class FolderWatcherService : IFolderWatcherService
{
    private readonly List<FileSystemWatcher> _watchers = new();
    private readonly ConcurrentDictionary<string, DateTimeOffset> _recent = new();
    private readonly Dictionary<string, Dictionary<string, DateTime>> _snapshots = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, string> _snapshotFolders = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, string> _folderDisplayNames = new(StringComparer.OrdinalIgnoreCase);
    private readonly object _gate = new();
    private bool _started;

    public event Action<DesktopEvent>? ActivityDetected;

    public void Start(IEnumerable<ApprovedFolder> folders)
    {
        lock (_gate)
        {
            StopInternal();
            _snapshots.Clear();
            _snapshotFolders.Clear();
            _folderDisplayNames.Clear();
            _recent.Clear();

            foreach (var folder in folders)
            {
                var path = PathPolicy.Normalize(folder.Path);
                if (!PathPolicy.IsSafeApprovedFolder(path)) continue;
                if (!Directory.Exists(path)) continue;

                _snapshots[folder.Id] = Snapshot(path);
                _snapshotFolders[folder.Id] = path;
                if (!string.IsNullOrWhiteSpace(folder.DisplayName))
                    _folderDisplayNames[folder.Id] = folder.DisplayName;

                var watcher = new FileSystemWatcher(path)
                {
                    IncludeSubdirectories = true,
                    NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName |
                                   NotifyFilters.LastWrite | NotifyFilters.Size,
                    InternalBufferSize = 64 * 1024,
                };
                var folderId = folder.Id;
                watcher.Created += (_, e) => HandleChange(folderId, path, e.FullPath, "file_created");
                watcher.Changed += (_, e) => HandleChange(folderId, path, e.FullPath, "file_modified");
                watcher.Deleted += (_, e) => HandleChange(folderId, path, e.FullPath, "file_deleted");
                watcher.Renamed += (_, e) =>
                {
                    var name = Path.GetFileName(e.FullPath);
                    var ext = ExtensionOf(name);
                    if (Directory.Exists(e.FullPath)) return;
                    var meta = BuildFileMetadata(folderId, path, e.FullPath, null);
                    meta ??= new Dictionary<string, object?>();
                    meta["renamed_from"] = Path.GetFileName(e.OldFullPath);
                    // The old name may also carry the SKU (for example a renamed listing photo).
                    var oldSku = SkuRules.ExtractJoined(Path.GetFileName(e.OldFullPath));
                    if (!string.IsNullOrWhiteSpace(oldSku))
                    {
                        var current = meta.TryGetValue("sku", out var existing) ? existing as string : null;
                        meta["sku"] = string.IsNullOrWhiteSpace(current) ? oldSku : current + "," + oldSku;
                    }
                    Emit(new DesktopEvent(
                        Guid.NewGuid().ToString(),
                        "file_renamed",
                        DateTimeOffset.UtcNow,
                        folderId,
                        name,
                        ext,
                        Metadata: meta));
                };
                watcher.Error += (_, _) => Rescan(folderId, path);
                watcher.EnableRaisingEvents = true;
                _watchers.Add(watcher);
            }
            _started = true;
        }
    }

    /// <summary>Called by the coordinator after sleep/resume to recover missed changes.</summary>
    public void RescanAll()
    {
        List<DesktopEvent> events = new();
        lock (_gate)
        {
            if (!_started) return;
            foreach (var (folderId, path) in _snapshotFolders)
                events.AddRange(RescanInternal(folderId, path));
        }
        // Emit outside the lock so the coordinator's lock order is never nested.
        foreach (var evt in events) Emit(evt);
    }

    public void Stop()
    {
        lock (_gate) StopInternal();
    }

    private void StopInternal()
    {
        foreach (var w in _watchers)
        {
            try
            {
                w.EnableRaisingEvents = false;
                w.Dispose();
            }
            catch
            {
                // Best effort cleanup.
            }
        }
        _watchers.Clear();
        _started = false;
    }

    public void Dispose() => Stop();

    private void HandleChange(string folderId, string folderPath, string fullPath, string eventType)
    {
        // The server validates the path again; here we only enforce the local
        // approved folder + safe-folder policy.
        if (!PathPolicy.IsInsideApprovedFolder(fullPath, folderPath)) return;
        if (!PathPolicy.IsSafeApprovedFolder(folderPath)) return;
        if (Directory.Exists(fullPath)) return;

        var name = Path.GetFileName(fullPath);
        if (string.IsNullOrWhiteSpace(name)) return;
        var debounceKey = $"{folderId}|{eventType}|{fullPath}";
        var now = DateTimeOffset.UtcNow;
        if (_recent.TryGetValue(debounceKey, out var last) && now - last < TimeSpan.FromSeconds(2)) return;
        _recent[debounceKey] = now;

        var ext = ExtensionOf(name);
        long? size = null;
        try
        {
            if (File.Exists(fullPath)) size = new FileInfo(fullPath).Length;
        }
        catch
        {
            // File may have disappeared; size stays null.
        }
        Emit(new DesktopEvent(
            Guid.NewGuid().ToString(),
            eventType,
            now,
            folderId,
            name,
            ext,
            Metadata: BuildFileMetadata(folderId, folderPath, fullPath, size)));
    }

    /// <summary>
    /// Builds permitted metadata for a file event: size plus SKU code(s) read
    /// from the approved folder display name, relative sub-folder names and the
    /// file name. The full path itself is never sent.
    /// </summary>
    private Dictionary<string, object?>? BuildFileMetadata(
        string folderId, string folderPath, string fullPath, long? sizeBytes)
    {
        var metadata = new Dictionary<string, object?>();
        if (sizeBytes.HasValue) metadata["size_bytes"] = sizeBytes.Value;
        var folderName = _folderDisplayNames.TryGetValue(folderId, out var display) ? display : null;
        string? relativeDir = null;
        try
        {
            var relative = Path.GetRelativePath(folderPath, fullPath);
            var dir = Path.GetDirectoryName(relative);
            if (!string.IsNullOrWhiteSpace(dir) && dir != ".") relativeDir = dir;
        }
        catch
        {
            // Keep folder-name/file-name SKU only when the relative path fails.
        }
        var fileName = Path.GetFileName(fullPath);
        var sku = SkuRules.ExtractJoined(folderName, relativeDir, fileName);
        if (!string.IsNullOrWhiteSpace(sku)) metadata["sku"] = sku;
        return metadata.Count > 0 ? metadata : null;
    }

    private void Rescan(string folderId, string folderPath)
    {
        List<DesktopEvent> events;
        lock (_gate)
        {
            if (!_started) return;
            events = RescanInternal(folderId, folderPath);
        }
        foreach (var evt in events) Emit(evt);
    }

    private List<DesktopEvent> RescanInternal(string folderId, string folderPath)
    {
        var events = new List<DesktopEvent>();
        if (!Directory.Exists(folderPath)) return events;
        var fresh = Snapshot(folderPath);
        var old = _snapshots.TryGetValue(folderId, out var existing)
            ? existing
            : new Dictionary<string, DateTime>(StringComparer.OrdinalIgnoreCase);

        // New or modified files.
        foreach (var (file, lastWrite) in fresh)
        {
            var name = Path.GetFileName(file);
            var ext = ExtensionOf(name);
            if (!old.TryGetValue(file, out var oldWrite))
            {
                events.Add(new DesktopEvent(Guid.NewGuid().ToString(), "file_created", DateTimeOffset.UtcNow,
                    folderId, name, ext, Metadata: BuildFileMetadata(folderId, folderPath, file, null)));
            }
            else if (oldWrite != lastWrite)
            {
                events.Add(new DesktopEvent(Guid.NewGuid().ToString(), "file_modified", DateTimeOffset.UtcNow,
                    folderId, name, ext, Metadata: BuildFileMetadata(folderId, folderPath, file, null)));
            }
        }
        // Deleted files.
        foreach (var file in old.Keys)
        {
            if (fresh.ContainsKey(file)) continue;
            var name = Path.GetFileName(file);
            events.Add(new DesktopEvent(Guid.NewGuid().ToString(), "file_deleted", DateTimeOffset.UtcNow,
                folderId, name, ExtensionOf(name), Metadata: BuildFileMetadata(folderId, folderPath, file, null)));
        }
        _snapshots[folderId] = fresh;
        _snapshotFolders[folderId] = folderPath;
        return events;
    }

    private static Dictionary<string, DateTime> Snapshot(string folder)
    {
        var map = new Dictionary<string, DateTime>(StringComparer.OrdinalIgnoreCase);
        try
        {
            foreach (var file in Directory.EnumerateFiles(folder, "*", SearchOption.AllDirectories))
            {
                try
                {
                    map[file] = File.GetLastWriteTimeUtc(file);
                }
                catch
                {
                    // Skip files that vanish during enumeration.
                }
            }
        }
        catch
        {
            // Access denied / folder removed — keep whatever was readable.
        }
        return map;
    }

    private static string? ExtensionOf(string fileName)
    {
        var ext = Path.GetExtension(fileName);
        if (string.IsNullOrWhiteSpace(ext)) return null;
        ext = ext.TrimStart('.').ToLowerInvariant();
        if (ext.Length == 0 || ext.Length > 16) return null;
        return ext.All(char.IsLetterOrDigit) ? ext : null;
    }

    private void Emit(DesktopEvent evt) => ActivityDetected?.Invoke(evt);
}
