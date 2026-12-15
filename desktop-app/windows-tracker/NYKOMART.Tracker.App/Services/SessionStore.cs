using System;
using System.IO;
using System.Text.Json;
using NYKOMART.Tracker.Core.Models;
using NYKOMART.Tracker.Sync.Security;

namespace NYKOMART.Tracker.App.Services;

/// <summary>Stores the device credential encrypted with Windows DPAPI.</summary>
public sealed class SessionStore
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);
    private readonly string _path;

    public SessionStore()
    {
        var dir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "NYKOMART", "Tracker");
        Directory.CreateDirectory(dir);
        _path = Path.Combine(dir, "session.dat");
    }

    public StoredSession? Load()
    {
        try
        {
            if (!File.Exists(_path)) return null;
            var protectedText = File.ReadAllText(_path);
            var json = DpapiProtector.UnprotectString(protectedText);
            return JsonSerializer.Deserialize<StoredSession>(json, Options);
        }
        catch
        {
            return null;
        }
    }

    public void Save(StoredSession session)
    {
        var json = JsonSerializer.Serialize(session, Options);
        File.WriteAllText(_path, DpapiProtector.ProtectString(json));
    }

    public void Clear()
    {
        try
        {
            if (File.Exists(_path)) File.Delete(_path);
        }
        catch
        {
            // Ignore cleanup errors.
        }
    }
}
