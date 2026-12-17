using NYKOMART.Tracker.Core.Models;

namespace NYKOMART.Tracker.Core.Interfaces;

public interface IDesktopApiClient
{
    string BaseUrl { get; set; }
    string? DeviceToken { get; set; }
    Task<RegisterResponse> RegisterAsync(string baseUrl, RegisterRequest request, CancellationToken ct = default);
    Task<TrackerConfig> GetConfigAsync(CancellationToken ct = default);
    Task RecordConsentAsync(string consentVersion, CancellationToken ct = default);
    Task<HeartbeatResponse> HeartbeatAsync(string appVersion, string trackingState, int pendingEventCount, CancellationToken ct = default);
    Task PauseAsync(string state, CancellationToken ct = default);
    Task<SyncResponse> SyncAsync(SyncRequest request, CancellationToken ct = default);
    Task RevokeAsync(string? deviceId = null, CancellationToken ct = default);
    Task<TodayActivityResponse> GetTodayActivityAsync(CancellationToken ct = default);
    Task<FolderRequestResult> RequestFolderAsync(string path, CancellationToken ct = default);
    Task<InstalledApplicationsSyncResponse> SyncInstalledApplicationsAsync(List<InstalledApplication> applications, CancellationToken ct = default);
    Task<NotificationsResponse> GetNotificationsAsync(CancellationToken ct = default);
    Task SendNotificationActionAsync(string notificationId, string action, CancellationToken ct = default);
}

public interface IInstalledAppsCollector
{
    IReadOnlyList<InstalledApplication> Collect();
}

public interface IOfflineQueue
{
    void Initialize();
    void EnqueueEvent(DesktopEvent evt);
    void EnqueueInterval(WorkInterval interval);
    int PendingEventCount { get; }
    int PendingIntervalCount { get; }
    (List<DesktopEvent> Events, List<WorkInterval> Intervals) DequeueBatch(int maxEvents, int maxIntervals);
    void MarkSynced(IEnumerable<string> eventUuids, IEnumerable<string> intervalUuids);
    void MarkAttemptFailed(IEnumerable<string> eventUuids, IEnumerable<string> intervalUuids);
}

public interface IFolderWatcherService : IDisposable
{
    event Action<DesktopEvent>? ActivityDetected;
    void Start(IEnumerable<ApprovedFolder> folders);
    void Stop();
    void RescanAll();
}

public interface IForegroundAppDetector
{
    ForegroundAppInfo? GetForegroundApp();
}

public sealed record ForegroundAppInfo(string ApplicationName, string ExecutableName, string? WebsiteDomain = null);

public interface IIdleDetector
{
    TimeSpan GetIdleTime();
}

public interface IStartupManager
{
    bool IsEnabled();
    void Enable(string executablePath);
    void Disable();
}
