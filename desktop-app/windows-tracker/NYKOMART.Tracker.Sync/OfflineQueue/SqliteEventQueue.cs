using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using NYKOMART.Tracker.Core.Interfaces;
using NYKOMART.Tracker.Core.Models;
using NYKOMART.Tracker.Sync.Security;

namespace NYKOMART.Tracker.Sync.OfflineQueue;

/// <summary>
/// Durable offline queue. Every event/interval gets a UUID and is stored in
/// SQLite (payload encrypted with DPAPI). Items are removed only after the
/// server acknowledges their UUID, so retries are safe and idempotent.
/// </summary>
public sealed class SqliteEventQueue : IOfflineQueue
{
    private const string EventKind = "event";
    private const string IntervalKind = "interval";
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private readonly string _dbPath;

    public SqliteEventQueue(string? dbPath = null)
    {
        var folder = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "NYKOMART", "Tracker");
        _dbPath = dbPath ?? Path.Combine(folder, "queue.db");
    }

    public void Initialize()
    {
        var dir = Path.GetDirectoryName(_dbPath);
        if (!string.IsNullOrWhiteSpace(dir)) Directory.CreateDirectory(dir);
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS queue_items (
                kind TEXT NOT NULL,
                item_uuid TEXT NOT NULL,
                payload BLOB NOT NULL,
                created_at TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (kind, item_uuid)
            );
            CREATE INDEX IF NOT EXISTS idx_queue_kind_created ON queue_items(kind, created_at);
            """;
        cmd.ExecuteNonQuery();
    }

    public void EnqueueEvent(DesktopEvent evt) =>
        Enqueue(EventKind, evt.EventUuid, JsonSerializer.Serialize(evt, JsonOptions));

    public void EnqueueInterval(WorkInterval interval) =>
        Enqueue(IntervalKind, interval.IntervalUuid, JsonSerializer.Serialize(interval, JsonOptions));

    public int PendingEventCount => Count(EventKind);
    public int PendingIntervalCount => Count(IntervalKind);

    public (List<DesktopEvent> Events, List<WorkInterval> Intervals) DequeueBatch(int maxEvents, int maxIntervals)
    {
        var events = new List<DesktopEvent>();
        foreach (var item in Dequeue(EventKind, maxEvents))
        {
            try
            {
                var evt = JsonSerializer.Deserialize<DesktopEvent>(item.Json, JsonOptions);
                if (evt is not null) events.Add(evt);
            }
            catch
            {
                // Corrupt local row: remove it so it cannot block the queue.
                MarkSynced(EventKind, new[] { item.Uuid });
            }
        }
        var intervals = new List<WorkInterval>();
        foreach (var item in Dequeue(IntervalKind, maxIntervals))
        {
            try
            {
                var iv = JsonSerializer.Deserialize<WorkInterval>(item.Json, JsonOptions);
                if (iv is not null) intervals.Add(iv);
            }
            catch
            {
                MarkSynced(IntervalKind, new[] { item.Uuid });
            }
        }
        return (events, intervals);
    }

    public void MarkSynced(IEnumerable<string> eventUuids, IEnumerable<string> intervalUuids)
    {
        Delete(EventKind, eventUuids);
        Delete(IntervalKind, intervalUuids);
    }

    public void MarkAttemptFailed(IEnumerable<string> eventUuids, IEnumerable<string> intervalUuids)
    {
        IncrementAttempts(EventKind, eventUuids);
        IncrementAttempts(IntervalKind, intervalUuids);
    }

    private void Enqueue(string kind, string uuid, string json)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT OR IGNORE INTO queue_items(kind, item_uuid, payload, created_at, attempts)
            VALUES ($kind, $uuid, $payload, $created, 0)
            """;
        cmd.Parameters.AddWithValue("$kind", kind);
        cmd.Parameters.AddWithValue("$uuid", uuid);
        cmd.Parameters.AddWithValue("$payload", DpapiProtector.ProtectBytes(Encoding.UTF8.GetBytes(json)));
        cmd.Parameters.AddWithValue("$created", DateTimeOffset.UtcNow.ToString("O"));
        cmd.ExecuteNonQuery();
    }

    private int Count(string kind)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT COUNT(*) FROM queue_items WHERE kind = $kind";
        cmd.Parameters.AddWithValue("$kind", kind);
        return Convert.ToInt32(cmd.ExecuteScalar());
    }

    private List<QueueItem> Dequeue(string kind, int limit)
    {
        var list = new List<QueueItem>();
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT item_uuid, payload, attempts FROM queue_items
             WHERE kind = $kind ORDER BY created_at ASC LIMIT $limit
            """;
        cmd.Parameters.AddWithValue("$kind", kind);
        cmd.Parameters.AddWithValue("$limit", Math.Max(1, limit));
        var unreadable = new List<string>();
        using (var reader = cmd.ExecuteReader())
        {
            while (reader.Read())
            {
                var uuid = reader.GetString(0);
                var blob = (byte[])reader["payload"];
                var attempts = reader.GetInt32(2);
                try
                {
                    var json = Encoding.UTF8.GetString(DpapiProtector.UnprotectBytes(blob));
                    list.Add(new QueueItem(uuid, json, attempts));
                }
                catch
                {
                    // Undecryptable row (different Windows user/profile) is unusable.
                    unreadable.Add(uuid);
                }
            }
        }
        // Delete after the reader is closed (SQLite allows one active command).
        foreach (var uuid in unreadable) Delete(kind, new[] { uuid });
        return list;
    }

    private void Delete(string kind, IEnumerable<string> uuids)
    {
        var ids = uuids.Where(u => !string.IsNullOrWhiteSpace(u)).Distinct().ToList();
        if (ids.Count == 0) return;
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (var uuid in ids)
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "DELETE FROM queue_items WHERE kind = $kind AND item_uuid = $uuid";
            cmd.Parameters.AddWithValue("$kind", kind);
            cmd.Parameters.AddWithValue("$uuid", uuid);
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }

    private void IncrementAttempts(string kind, IEnumerable<string> uuids)
    {
        var ids = uuids.Where(u => !string.IsNullOrWhiteSpace(u)).Distinct().ToList();
        if (ids.Count == 0) return;
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (var uuid in ids)
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "UPDATE queue_items SET attempts = attempts + 1 WHERE kind = $kind AND item_uuid = $uuid";
            cmd.Parameters.AddWithValue("$kind", kind);
            cmd.Parameters.AddWithValue("$uuid", uuid);
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }

    private SqliteConnection Open()
    {
        var conn = new SqliteConnection($"Data Source={_dbPath}");
        conn.Open();
        return conn;
    }

    private sealed record QueueItem(string Uuid, string Json, int Attempts);
}
